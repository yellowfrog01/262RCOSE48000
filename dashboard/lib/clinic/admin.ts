/**
 * 운영자 병원 보드 데이터 (서버 전용, 서비스 클라이언트).
 *
 * 병원 수와 무관하게 테이블당 한 번씩만 읽는다. 읽기가 하나라도 실패하면 0 으로 채우지 않고 던진다 —
 * 화면은 "읽지 못했습니다"를 보여야 하고 조용히 0 원·0 건으로 보이면 안 된다.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { getServiceClient, supabaseEnabled } from "../supabase";
import { INFO_CHANGE_KIND } from "./info-change-contracts";
import { wipeUnprocessedUploads } from "./inquiry-upload";
import {
  ADMIN_SIGNUP_ALERT_THRESHOLD,
  OPEN_FAILURE_DAYS,
  heldStatusLabel,
  kstDayStart,
  kstMonthLabel,
  kstMonthStart,
  nextActionLabel,
  parseEngines,
  validateSupportLog,
  HOLD_ACTIONS,
  type ClinicBoard,
  type ClinicBoardRow,
  type HoldAction,
  type SupportLogInput,
} from "./admin-contracts";

export * from "./admin-contracts";

export interface AdminDataDeps {
  db?: SupabaseClient;
  now?: () => Date;
}

export class ClinicBoardError extends Error {
  constructor(public table: string, detail: string) {
    super(`${table} 읽기 실패: ${detail}`);
    this.name = "ClinicBoardError";
  }
}

const PAGE = 1000;

type Row = Record<string, unknown>;
type Builder = { range: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }> };

/** PostgREST 기본 1000행 상한을 넘어도 빠짐없이 읽는다. */
async function readAll(table: string, make: () => Builder): Promise<Row[]> {
  const out: Row[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await make().range(from, from + PAGE - 1);
    if (error) throw new ClinicBoardError(table, error.message);
    const rows = (data ?? []) as Row[];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

function dbOf(deps: AdminDataDeps): SupabaseClient {
  if (deps.db) return deps.db;
  if (!supabaseEnabled()) throw new ClinicBoardError("supabase", "Supabase 미설정");
  return getServiceClient();
}

function sumBy(rows: Row[], valueKey: string): Map<string, number> {
  const totals = new Map<string, number>();
  for (const r of rows) {
    const v = Number(r[valueKey]);
    if (!Number.isFinite(v)) continue;
    const slug = String(r.brand_slug ?? "");
    totals.set(slug, (totals.get(slug) ?? 0) + v);
  }
  return totals;
}

function countBy(rows: Row[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const slug = String(r.brand_slug ?? "");
    counts.set(slug, (counts.get(slug) ?? 0) + 1);
  }
  return counts;
}

export async function loadClinicBoard(deps: AdminDataDeps = {}): Promise<ClinicBoard> {
  const db = dbOf(deps);
  const now = (deps.now ?? (() => new Date()))();
  const monthStart = kstMonthStart(now).toISOString();
  const dayStart = kstDayStart(now).toISOString();
  const failSince = new Date(now.getTime() - OPEN_FAILURE_DAYS * 86_400_000).toISOString();

  const [onboarding, brands, ops, spend, support, failures, requests, heartbeat, accounts] = await Promise.all([
    readAll("brand_onboarding", () => db.from("brand_onboarding").select("brand_slug, display_name, status") as never),
    readAll("brands", () => db.from("brands").select("slug, name, status") as never),
    readAll("brand_ops", () => db.from("brand_ops").select("*") as never),
    readAll("spend_ledger", () =>
      db.from("spend_ledger").select("brand_slug, cost_usd").gte("created_at", monthStart) as never),
    readAll("support_log", () =>
      db.from("support_log").select("brand_slug, minutes").gte("created_at", monthStart) as never),
    readAll("ops_events", () =>
      db.from("ops_events").select("brand_slug").eq("level", "error").gte("created_at", failSince) as never),
    readAll("ops_requests", () =>
      db.from("ops_requests").select("id, brand_slug, kind, note, created_at").in("status", ["pending", "running"]) as never),
    readAll("worker_heartbeat", () => db.from("worker_heartbeat").select("worker_id, last_seen_at") as never),
    readAll("accounts", () => db.from("accounts").select("brand_slug, created_at").gte("created_at", dayStart) as never),
  ]);

  const onboardingBySlug = new Map(onboarding.map((r) => [String(r.brand_slug), r]));
  const brandBySlug = new Map(brands.map((r) => [String(r.slug), r]));
  const opsBySlug = new Map(ops.map((r) => [String(r.brand_slug), r]));
  const cost = sumBy(spend, "cost_usd");
  const minutes = sumBy(support, "minutes");
  const failed = countBy(failures);
  const signups = countBy(accounts.filter((r) => r.brand_slug));
  const pending = new Map<string, string>();
  const infoChanges = new Map<string, ClinicBoardRow["infoChangeRequests"]>();
  for (const r of requests) {
    const slug = String(r.brand_slug);
    if (r.kind === INFO_CHANGE_KIND) {
      infoChanges.set(slug, [
        ...(infoChanges.get(slug) ?? []),
        { id: String(r.id), note: String(r.note ?? ""), createdAt: String(r.created_at) },
      ]);
    } else if (!pending.has(slug)) {
      pending.set(slug, String(r.kind));
    }
  }

  const slugs = new Set<string>([
    ...onboardingBySlug.keys(),
    ...[...brandBySlug.entries()].filter(([, b]) => String(b.status ?? "active") === "active").map(([s]) => s),
  ]);

  const rows: ClinicBoardRow[] = [];
  for (const slug of slugs) {
    const ob = onboardingBySlug.get(slug);
    const brand = brandBySlug.get(slug);
    const o = opsBySlug.get(slug);
    const status = String(ob?.status ?? (brand ? "live" : "unknown"));
    const nextAction = (o?.next_action as string | null | undefined) ?? null;
    rows.push({
      slug,
      name: String(ob?.display_name ?? brand?.name ?? slug),
      status,
      statusLabel: heldStatusLabel(status),
      nextAction,
      nextActionLabel: nextActionLabel(nextAction),
      nextActionNote: (o?.next_action_note as string | null | undefined) ?? null,
      heldReason: (o?.held_reason as string | null | undefined) || null,
      contentHoldReason: (o?.content_hold_reason as string | null | undefined) || null,
      blockedReason: (o?.blocked_reason as string | null | undefined) || null,
      cycleEnabled: o ? Boolean(o.cycle_enabled) : null,
      inquiryEnabled: o?.inquiry_enabled === true,
      monthCostUsd: Math.round((cost.get(slug) ?? 0) * 10_000) / 10_000,
      monthSupportMinutes: minutes.get(slug) ?? 0,
      signupCountToday: signups.get(slug) ?? 0,
      openFailures7d: failed.get(slug) ?? 0,
      pendingRequest: pending.get(slug) ?? null,
      infoChangeRequests: infoChanges.get(slug) ?? [],
      engines: parseEngines(o?.engines),
    });
  }

  const rank = (r: ClinicBoardRow) => (r.blockedReason ? 0 : r.heldReason || r.status === "held" ? 1 : 2);
  rows.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, "ko"));

  const seen = heartbeat
    .map((r) => String(r.last_seen_at ?? ""))
    .filter((t) => Number.isFinite(Date.parse(t)))
    .sort((a, b) => Date.parse(b) - Date.parse(a));
  const signupsToday = accounts.filter((r) => r.brand_slug).length;

  return {
    rows,
    lastHeartbeatAt: seen[0] ?? null,
    signupsToday,
    signupsFlagged: signupsToday >= ADMIN_SIGNUP_ALERT_THRESHOLD,
    monthLabel: kstMonthLabel(now),
  };
}

export async function listClinicBoard(deps: AdminDataDeps = {}): Promise<ClinicBoardRow[]> {
  return (await loadClinicBoard(deps)).rows;
}

// ---------- 쓰기 ----------

export async function clinicExists(db: SupabaseClient, slug: string): Promise<boolean> {
  for (const [table, col] of [["brand_onboarding", "brand_slug"], ["brands", "slug"]] as const) {
    const { data, error } = await db.from(table).select(col).eq(col, slug).limit(1);
    if (error) throw new ClinicBoardError(table, error.message);
    if ((data ?? []).length > 0) return true;
  }
  return false;
}

export interface QueuedRequest {
  id: string;
  duplicate: boolean;
  /** 같은 종류가 대기 중인데 요청한 payload.action 이 다르면 true — 새로 만들지 않았다. */
  conflict?: boolean;
  pendingAction?: string;
}

export const HOLD_ACTION_LABELS: Record<string, string> = {
  recheck: "재점검",
  publish: "공개 해제",
  discard: "폐기",
  resume_failed: "실패 엔진만 재개",
  publish_partial: "성공 엔진으로 발행",
};

async function logEvent(db: SupabaseClient, row: Record<string, unknown>): Promise<void> {
  const { error } = await db.from("ops_events").insert(row);
  if (error) console.error(`[admin-board] ops_events 기록 실패 (${String(row.kind)}): ${error.message}`);
}

/**
 * ops_requests 한 행을 만든다. 같은 병원에 같은 종류의 미처리 요청이 있으면 새로 만들지 않고 그 요청을 돌려준다.
 * (release_hold 는 publish/discard/recheck 가 서로 배타라 종류만으로 막는다.)
 */
export async function queueRequest(
  db: SupabaseClient,
  input: { brand: string; kind: string; payload: Record<string, unknown>; actorId: string; note?: string },
): Promise<QueuedRequest> {
  const dup = await db
    .from("ops_requests")
    .select("id, payload")
    .eq("brand_slug", input.brand)
    .eq("kind", input.kind)
    .in("status", ["pending", "running"])
    .limit(1);
  if (dup.error) throw new ClinicBoardError("ops_requests", dup.error.message);
  const existing = (dup.data ?? [])[0] as { id: string; payload?: Record<string, unknown> } | undefined;
  if (existing) {
    const pendingAction = existing.payload?.action;
    const wanted = input.payload.action;
    if (input.kind === "release_hold" && typeof pendingAction === "string" && pendingAction !== wanted) {
      return { id: String(existing.id), duplicate: true, conflict: true, pendingAction };
    }
    return { id: String(existing.id), duplicate: true };
  }

  const inserted = await db
    .from("ops_requests")
    .insert({
      brand_slug: input.brand,
      kind: input.kind,
      payload: input.payload,
      note: input.note ?? null,
      requested_by: input.actorId,
      status: "pending",
    })
    .select("id")
    .single();
  if (inserted.error) throw new ClinicBoardError("ops_requests", inserted.error.message);
  const id = String((inserted.data as { id: string }).id);
  await logEvent(db, {
    brand_slug: input.brand,
    level: "action",
    kind: "request.created",
    message: `운영 보드 요청 등록: ${input.kind}`,
    payload: { request_id: id, kind: input.kind, payload: input.payload, by: input.actorId },
  });
  return { id, duplicate: false };
}

/** release_hold 요청 생성. 기본은 공개(publish). */
export async function releaseHold(
  brand: string,
  actorId: string,
  deps: AdminDataDeps & { action?: HoldAction } = {},
): Promise<QueuedRequest> {
  const action = deps.action ?? "publish";
  if (!(HOLD_ACTIONS as readonly string[]).includes(action)) throw new Error(`알 수 없는 action: ${action}`);
  return queueRequest(dbOf(deps), { brand, kind: "release_hold", payload: { action }, actorId });
}

/** 병원 정보 변경 요청을 처리했다고 닫는다. 이 병원의 열린 요청이 아니면 false. */
export async function resolveInfoChangeRequest(
  db: SupabaseClient,
  input: { brand: string; id: string; actorId: string; now: Date },
): Promise<boolean> {
  const { data, error } = await db
    .from("ops_requests")
    .update({ status: "done", finished_at: input.now.toISOString(), result: { resolved_by: input.actorId } })
    .eq("id", input.id)
    .eq("brand_slug", input.brand)
    .eq("kind", INFO_CHANGE_KIND)
    .eq("status", "pending")
    .select("id");
  if (error) throw new ClinicBoardError("ops_requests", error.message);
  return (data ?? []).length > 0;
}

export async function addSupportLog(input: SupportLogInput, deps: AdminDataDeps = {}): Promise<void> {
  const checked = validateSupportLog(input as unknown as Record<string, unknown>);
  if (!checked.ok) throw new Error(checked.error);
  const { error } = await dbOf(deps)
    .from("support_log")
    .insert({
      brand_slug: checked.value.brand,
      kind: checked.value.kind,
      minutes: checked.value.minutes,
      note: checked.value.note,
    });
  if (error) throw new ClinicBoardError("support_log", error.message);
}

/** 문의 데이터 켜기/끄기. 끄면 처리 전 글은 바로 지우고, 저장된 요약은 다음 tick 이 지운다(ops/tick.py). */
export async function setInquiryEnabled(
  brand: string,
  enabled: boolean,
  actorId: string,
  deps: AdminDataDeps = {},
): Promise<void> {
  const db = dbOf(deps);
  // 행이 없어도 있어도 한 번의 upsert — 읽고 나서 쓰는 사이 경쟁이 없다.
  const up = await db.from("brand_ops").upsert({ brand_slug: brand, inquiry_enabled: enabled }, { onConflict: "brand_slug" });
  if (up.error) throw new ClinicBoardError("brand_ops", up.error.message);
  if (!enabled) {
    const failure = await wipeUnprocessedUploads(db, brand, (deps.now ?? (() => new Date()))());
    if (failure) throw new ClinicBoardError("inquiry_uploads", failure);
  }
  await logEvent(db, {
    brand_slug: brand,
    level: "action",
    kind: "inquiry.toggled",
    message: enabled ? "문의 데이터 켬" : "문의 데이터 끔 — 처리 전 글은 삭제, 저장된 요약은 다음 점검에서 삭제",
    payload: { enabled, by: actorId },
  });
}
