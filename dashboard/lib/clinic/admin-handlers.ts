// 운영자 병원 보드 API 의 실제 처리 — 라우트 파일은 이 함수를 부르기만 한다(시험 가능하게 분리).
import { NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { canAccessBrand } from "../access";
import { getSession, type Session } from "../auth";
import { getServiceClient, supabaseEnabled } from "../supabase";
import {
  CYCLE_ACTIONS,
  ENGINE_HOLD_ACTIONS,
  HOLD_ACTIONS,
  isSlug,
  validateEngines,
  validateSupportLog,
  type CycleAction,
  type HoldAction,
} from "./admin-contracts";
import { HOLD_ACTION_LABELS, clinicExists, queueRequest, resolveInfoChangeRequest, setInquiryEnabled } from "./admin";

export interface AdminDeps {
  getSession?: () => Promise<Session | null>;
  db?: SupabaseClient;
  now?: () => Date;
}

const CYCLE_KIND: Record<CycleAction, string> = {
  pause: "pause_cycle",
  resume: "resume_cycle",
  unblock: "unblock",
};

type Auth = { ok: true; session: Session; db: SupabaseClient } | { ok: false; response: NextResponse };

async function authorize(deps: AdminDeps, brand: string | null): Promise<Auth> {
  const session = await (deps.getSession ?? getSession)();
  if (!session) return { ok: false, response: new NextResponse("unauthorized", { status: 401 }) };
  // 운영자 전용. 브랜드 제한이 걸린 admin 은 허용된 병원에만 쓸 수 있다.
  if (!session.admin || (brand !== null && !canAccessBrand(session, brand))) {
    return { ok: false, response: new NextResponse("forbidden", { status: 403 }) };
  }
  if (brand === null && (session.brands?.length ?? 0) > 0) {
    return { ok: false, response: new NextResponse("forbidden", { status: 403 }) };
  }
  if (!deps.db && !supabaseEnabled()) {
    return { ok: false, response: NextResponse.json({ error: "supabase_unavailable" }, { status: 503 }) };
  }
  return { ok: true, session, db: deps.db ?? getServiceClient() };
}

async function readObject(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await req.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const bad = (message: string) => NextResponse.json({ error: message }, { status: 400 });
const failed = (e: unknown) =>
  NextResponse.json({ error: e instanceof Error ? e.message : "request_failed" }, { status: 503 });

async function guardedBrand(
  deps: AdminDeps,
  brand: string,
): Promise<{ ok: true; auth: Extract<Auth, { ok: true }> } | { ok: false; response: NextResponse }> {
  if (!isSlug(brand)) return { ok: false, response: bad("invalid brand") };
  const auth = await authorize(deps, brand);
  if (!auth.ok) return auth;
  try {
    if (!(await clinicExists(auth.db, brand))) {
      return { ok: false, response: NextResponse.json({ error: "unknown_clinic" }, { status: 404 }) };
    }
  } catch (e) {
    return { ok: false, response: failed(e) };
  }
  return { ok: true, auth };
}

async function queue(
  deps: AdminDeps,
  brand: string,
  kind: string,
  payload: Record<string, unknown>,
): Promise<NextResponse> {
  const guard = await guardedBrand(deps, brand);
  if (!guard.ok) return guard.response;
  try {
    const out = await queueRequest(guard.auth.db, {
      brand,
      kind,
      payload,
      actorId: guard.auth.session.sub,
    });
    if (out.conflict) {
      const pending = HOLD_ACTION_LABELS[out.pendingAction ?? ""] ?? out.pendingAction;
      return NextResponse.json(
        {
          error: `이미 "${pending}" 요청이 처리 대기 중입니다. 화면을 새로고침해 결과를 확인한 뒤 다시 시도하세요.`,
          pendingAction: out.pendingAction,
          id: out.id,
        },
        { status: 409 },
      );
    }
    return NextResponse.json({ ok: true, id: out.id, duplicate: out.duplicate });
  } catch (e) {
    return failed(e);
  }
}

/**
 * POST …/clinics/[brand]/hold  {action: recheck|publish|discard|resume_failed|publish_partial}
 *
 * resume_failed·publish_partial 은 엔진 실패 보류의 선택지다. 측정을 다시 잇는 일이라 일꾼 tick 이 처리하는
 * run_audit 요청(payload.mode)으로 넣는다. 보류가 엔진 실패가 아니면 일꾼이 거절한다(not_engine_hold).
 */
export async function handleClinicHold(req: Request, brand: string, deps: AdminDeps = {}): Promise<NextResponse> {
  // 인증을 먼저 — 본문 검증 오류로 권한 여부가 새지 않게 한다.
  const auth = await authorize(deps, isSlug(brand) ? brand : null);
  if (!auth.ok) return auth.response;
  const body = await readObject(req);
  const action = body?.action;
  if (typeof action === "string" && (ENGINE_HOLD_ACTIONS as readonly string[]).includes(action)) {
    return queue(deps, brand, "run_audit", { mode: action });
  }
  if (typeof action !== "string" || !(HOLD_ACTIONS as readonly string[]).includes(action)) {
    return bad("action 은 recheck·publish·discard·resume_failed·publish_partial 중 하나여야 합니다");
  }
  return queue(deps, brand, "release_hold", { action: action as HoldAction });
}

/**
 * POST …/clinics/[brand]/engines  {engines: string[]} — 측정 엔진 목록 변경(set_limits 요청).
 * 엔진을 줄여도 실패로 멈춘 측정이 있으면 일꾼은 새로 재지 않고 그 측정을 잇는다(성공분 재과금 없음).
 */
export async function handleClinicEngines(req: Request, brand: string, deps: AdminDeps = {}): Promise<NextResponse> {
  const auth = await authorize(deps, isSlug(brand) ? brand : null);
  if (!auth.ok) return auth.response;
  const body = await readObject(req);
  const checked = validateEngines(body?.engines);
  if (!checked.ok) return bad(checked.error);
  return queue(deps, brand, "set_limits", { engines: checked.value.join(",") });
}

/** POST …/clinics/[brand]/cycle  {action: pause|resume|unblock} */
export async function handleClinicCycle(req: Request, brand: string, deps: AdminDeps = {}): Promise<NextResponse> {
  const auth = await authorize(deps, isSlug(brand) ? brand : null);
  if (!auth.ok) return auth.response;
  const body = await readObject(req);
  const action = body?.action;
  if (typeof action !== "string" || !(CYCLE_ACTIONS as readonly string[]).includes(action)) {
    return bad("action 은 pause·resume·unblock 중 하나여야 합니다");
  }
  return queue(deps, brand, CYCLE_KIND[action as CycleAction], {});
}

/** POST …/clinics/[brand]/inquiry  {enabled: boolean} */
export async function handleClinicInquiry(req: Request, brand: string, deps: AdminDeps = {}): Promise<NextResponse> {
  const auth = await authorize(deps, isSlug(brand) ? brand : null);
  if (!auth.ok) return auth.response;
  const body = await readObject(req);
  if (typeof body?.enabled !== "boolean") return bad("enabled 는 true/false 여야 합니다");
  const guard = await guardedBrand(deps, brand);
  if (!guard.ok) return guard.response;
  try {
    await setInquiryEnabled(brand, body.enabled, guard.auth.session.sub, { db: guard.auth.db });
    return NextResponse.json({ ok: true, enabled: body.enabled });
  } catch (e) {
    return failed(e);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** POST …/clinics/[brand]/info-change  {id} — 병원 정보 변경 요청을 처리했다고 닫는다. */
export async function handleClinicInfoChangeResolve(req: Request, brand: string, deps: AdminDeps = {}): Promise<NextResponse> {
  const auth = await authorize(deps, isSlug(brand) ? brand : null);
  if (!auth.ok) return auth.response;
  const body = await readObject(req);
  if (typeof body?.id !== "string" || !UUID.test(body.id)) return bad("id 가 올바르지 않습니다");
  const guard = await guardedBrand(deps, brand);
  if (!guard.ok) return guard.response;
  try {
    const closed = await resolveInfoChangeRequest(guard.auth.db, {
      brand,
      id: body.id,
      actorId: guard.auth.session.sub,
      now: (deps.now ?? (() => new Date()))(),
    });
    return closed
      ? NextResponse.json({ ok: true })
      : NextResponse.json({ error: "열린 변경 요청을 찾지 못했습니다" }, { status: 404 });
  } catch (e) {
    return failed(e);
  }
}

/** POST /api/admin/support-log  {brand, kind, minutes, note?} */
export async function handleSupportLog(req: Request, deps: AdminDeps = {}): Promise<NextResponse> {
  const body = await readObject(req);
  const brand = typeof body?.brand === "string" && isSlug(body.brand) ? body.brand : null;
  const auth = await authorize(deps, brand);
  if (!auth.ok) return auth.response;
  if (!body) return bad("잘못된 요청입니다");
  const checked = validateSupportLog(body);
  if (!checked.ok) return bad(checked.error);
  try {
    if (!(await clinicExists(auth.db, checked.value.brand))) {
      return NextResponse.json({ error: "unknown_clinic" }, { status: 404 });
    }
    const { error } = await auth.db.from("support_log").insert({
      brand_slug: checked.value.brand,
      kind: checked.value.kind,
      minutes: checked.value.minutes,
      note: checked.value.note,
    });
    if (error) throw new Error(error.message);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return failed(e);
  }
}
