/**
 * 홈페이지 수정 목록의 저장·조회·라우트 처리(서버 전용). 순수 규칙은 site-fixes.ts.
 * 저장하는 것은 병원이 누른 완료/미완료뿐이다. 자동 닫힘·다시 열림은 읽을 때 계산한다(쓰지 않는다).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import type { BrandCapability } from "../access";
import type { Session } from "../auth";
import { isValidSlug } from "../paths";
import { authorizeBrand } from "../route-access";
import { loadBrandConfig } from "../report/data";
import { getServiceClient, supabaseEnabled } from "../supabase";
import { loadBlogAuditReport, loadMapAuditReport, loadSiteAuditStatus, loadTechAuditReport } from "../site-audit";
import { computeSiteFixes, mapStatusLine, openVerifiedCount, type SiteFix, type SiteFixRow } from "./site-fixes";

type Client = Pick<SupabaseClient, "from">;

export async function loadSiteFixRows(brand: string, client: Client): Promise<SiteFixRow[]> {
  const { data, error } = await client
    .from("site_fix_status")
    .select("issue_key,status,updated_at")
    .eq("brand_slug", brand);
  if (error) throw new Error(`site_fix_status read failed: ${error.message}`);
  return ((data as SiteFixRow[] | null) ?? []).map((row) => ({
    issue_key: row.issue_key,
    status: row.status,
    updated_at: String(row.updated_at),
  }));
}

/** 있으면 갱신, 없으면 삽입. 동시 삽입으로 키가 겹치면 한 번 더 갱신한다. */
export async function saveSiteFixStatus(
  brand: string,
  issueKey: string,
  status: "open" | "done",
  now: Date,
  client: Client,
): Promise<void> {
  const patch = { status, updated_at: now.toISOString() };
  const update = async () => {
    const { data, error } = await client
      .from("site_fix_status")
      .update(patch)
      .eq("brand_slug", brand)
      .eq("issue_key", issueKey)
      .select("issue_key");
    if (error) throw new Error(`site_fix_status update failed: ${error.message}`);
    return ((data as unknown[] | null) ?? []).length > 0;
  };
  if (await update()) return;
  const { error } = await client
    .from("site_fix_status")
    .insert({ brand_slug: brand, issue_key: issueKey, ...patch })
    .select("issue_key");
  if (!error) return;
  if (error.code === "23505" && (await update())) return;
  throw new Error(`site_fix_status insert failed: ${error.message}`);
}

export interface SiteFixView {
  fixes: SiteFix[];
  audit: { state: "ok" | "unknown" | "needs_check"; checkedAt: string | null };
  clinicName: string;
  siteUrl: string;
  /** 지도 점검 상태 한 줄. 확인한 플랫폼이 하나도 없으면 null(보이지 않는다) */
  mapStatus: string | null;
  /** 완료 표시를 저장소에서 읽고 쓸 수 있는가 */
  persistenceAvailable: boolean;
}

export async function loadSiteFixView(brand: string, client?: Client): Promise<SiteFixView> {
  const [tech, blog, status, config, map] = await Promise.all([
    loadTechAuditReport(brand),
    loadBlogAuditReport(brand),
    loadSiteAuditStatus(brand),
    loadBrandConfig(brand),
    loadMapAuditReport(brand).catch(() => null), // 지도 보고서가 없거나 깨져도 나머지 목록은 그대로
  ]);
  let rows: SiteFixRow[] = [];
  let persistenceAvailable = false;
  try {
    const c = client ?? (supabaseEnabled() ? getServiceClient() : null);
    if (c) {
      rows = await loadSiteFixRows(brand, c);
      persistenceAvailable = true;
    }
  } catch (error) {
    console.error("[site-fixes] status rows unavailable", error);
  }
  const state = status?.state ?? "unknown";
  const checkedAt = status?.checked_at ?? null;
  return {
    fixes: computeSiteFixes(tech, blog, rows, { ok: state === "ok", checkedAt, kind: status?.kind ?? null }, map),
    audit: { state, checkedAt },
    clinicName: config?.brand_name || brand,
    siteUrl: tech?.siteUrl || config?.brand_url || "",
    mapStatus: mapStatusLine(map),
    persistenceAvailable,
  };
}

/** 홈 할 일용: 진단이 정상일 때만 숫자를 준다. 확인 못 했으면 null(홈이 카드를 숨긴다). */
export async function loadSiteFixesOpenCount(brand: string): Promise<number | null> {
  const view = await loadSiteFixView(brand);
  return view.audit.state === "ok" ? openVerifiedCount(view.fixes) : null;
}

// ---------------------------------------------------------------- 라우트

export type SiteFixAuthorization = { ok: true; session: Session } | { ok: false; status: number };

export interface SiteFixDeps {
  authorize: (brand: string, capability: BrandCapability) => Promise<SiteFixAuthorization>;
  client: () => Client;
  /** 지금 목록에 있는 항목 키 — 목록에 없는 키로는 행을 만들지 않는다 */
  currentKeys: (brand: string) => Promise<string[]>;
  now: () => Date;
}

const json = (body: unknown, status = 200) => NextResponse.json(body, { status });

export const liveSiteFixDeps: SiteFixDeps = {
  authorize: async (brand, capability) => {
    const result = await authorizeBrand(brand, capability);
    return result.ok ? { ok: true, session: result.session } : { ok: false, status: result.response.status };
  },
  client: () => getServiceClient(),
  currentKeys: async (brand) => (await loadSiteFixView(brand)).fixes.map((fix) => fix.issueKey),
  now: () => new Date(),
};

/** POST body: { issueKey: string, status: "open" | "done" } */
export async function handleSiteFixUpdate(
  req: Request,
  params: { brand: string },
  deps: SiteFixDeps,
): Promise<NextResponse> {
  if (!isValidSlug(params.brand)) return json({ error: "invalid_request" }, 400);
  const auth = await deps.authorize(params.brand, "site-fixes:update");
  if (!auth.ok) return new NextResponse(auth.status === 401 ? "unauthorized" : "forbidden", { status: auth.status });

  let body: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = await req.json();
    body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    body = null;
  }
  if (
    !body ||
    typeof body.issueKey !== "string" ||
    body.issueKey.length === 0 ||
    body.issueKey.length > 200 ||
    (body.status !== "open" && body.status !== "done")
  ) {
    return json({ error: "invalid_request" }, 400);
  }

  try {
    const keys = await deps.currentKeys(params.brand);
    if (!keys.includes(body.issueKey)) return json({ error: "fix_not_found" }, 404);
    await saveSiteFixStatus(params.brand, body.issueKey, body.status, deps.now(), deps.client());
    return json({ ok: true, issueKey: body.issueKey, status: body.status });
  } catch (error) {
    console.error("[site-fixes] update failed", error);
    return json({ error: "site_fix_request_failed" }, 500);
  }
}
