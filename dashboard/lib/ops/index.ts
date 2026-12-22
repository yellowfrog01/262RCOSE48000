/**
 * 운영 상태판 데이터 조립 (서버 전용).
 *
 * 정본은 Supabase 세 테이블(brand_onboarding·brand_ops·ops_events/ops_requests).
 * 화면은 계산하지 않는다 — 일꾼(ops/tick.py)이 next_action 을 써 두면 그대로 보여준다.
 * 0022 마이그레이션이 없으면 available=false 로 조용히 강등된다.
 */
import { getServiceClient, supabaseEnabled } from "../supabase";
import { ONBOARDING_STATUS_LABELS, type OnboardingStatus } from "../onboarding/contracts";
import { HUMAN_ACTIONS } from "./contracts";
import type { OpsBoardRow, OpsEventRow, OpsRequestKind, OpsRowOps } from "./contracts";

export interface OpsBoard {
  available: boolean;
  reason: string | null;
  rows: OpsBoardRow[];
  /** 일꾼의 마지막 tick 시각 (ops_events kind=tick) */
  lastTickAt: string | null;
}

const EVENTS_PER_BRAND = 6;

function isMissingTable(error: unknown): boolean {
  const e = error as { code?: string; message?: string };
  const msg = String(e?.message ?? "").toLowerCase();
  return (
    e?.code === "42P01" ||
    e?.code === "PGRST204" ||
    e?.code === "PGRST205" ||
    msg.includes("does not exist") ||
    msg.includes("schema cache")
  );
}

function num(v: unknown, fallback: number): number {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : fallback;
}

function toOps(row: Record<string, unknown> | undefined): OpsRowOps | null {
  if (!row) return null;
  return {
    cycle_enabled: Boolean(row.cycle_enabled),
    audit_interval_days: num(row.audit_interval_days, 30),
    max_calls: num(row.max_calls, 200),
    max_cost_usd: num(row.max_cost_usd, 30),
    next_audit_at: (row.next_audit_at as string | null) ?? null,
    last_published_run_id: (row.last_published_run_id as string | null) ?? null,
    last_published_at: (row.last_published_at as string | null) ?? null,
    last_audit_cost_usd:
      row.last_audit_cost_usd == null ? null : num(row.last_audit_cost_usd, 0),
    report_due_run_id: (row.report_due_run_id as string | null) ?? null,
    blocked_reason: (row.blocked_reason as string | null) ?? null,
    consecutive_failures: num(row.consecutive_failures, 0),
    next_action: (row.next_action as string | null) ?? null,
    next_action_note: (row.next_action_note as string | null) ?? null,
    next_action_at: (row.next_action_at as string | null) ?? null,
    last_tick_at: (row.last_tick_at as string | null) ?? null,
  };
}

export async function loadOpsBoard(): Promise<OpsBoard> {
  if (!supabaseEnabled()) {
    return { available: false, reason: "Supabase 미설정", rows: [], lastTickAt: null };
  }
  const db = getServiceClient();

  const [onboarding, brands, ops, events, requests] = await Promise.all([
    db
      .from("brand_onboarding")
      .select("brand_slug, display_name, status, updated_at")
      .order("brand_slug"),
    db.from("brands").select("slug, name, status, latest_published_run_id").order("slug"),
    db.from("brand_ops").select("*"),
    db
      .from("ops_events")
      .select("brand_slug, level, kind, message, created_at")
      .order("created_at", { ascending: false })
      .limit(400),
    db
      .from("ops_requests")
      .select("brand_slug, kind, status, created_at")
      .in("status", ["pending", "running"])
      .order("created_at"),
  ]);

  for (const result of [ops, events, requests]) {
    if (result.error) {
      if (isMissingTable(result.error)) {
        return {
          available: false,
          reason: "0022_brand_ops 마이그레이션이 아직 적용되지 않았습니다.",
          rows: [],
          lastTickAt: null,
        };
      }
      throw result.error;
    }
  }
  if (onboarding.error && !isMissingTable(onboarding.error)) throw onboarding.error;
  if (brands.error) throw brands.error;

  const onboardingBySlug = new Map<string, Record<string, unknown>>();
  for (const row of (onboarding.data ?? []) as Record<string, unknown>[]) {
    onboardingBySlug.set(String(row.brand_slug), row);
  }
  const brandBySlug = new Map<string, Record<string, unknown>>();
  for (const row of (brands.data ?? []) as Record<string, unknown>[]) {
    brandBySlug.set(String(row.slug), row);
  }
  const opsBySlug = new Map<string, Record<string, unknown>>();
  for (const row of (ops.data ?? []) as Record<string, unknown>[]) {
    opsBySlug.set(String(row.brand_slug), row);
  }
  const eventsBySlug = new Map<string, OpsEventRow[]>();
  let lastTickAt: string | null = null;
  for (const row of (events.data ?? []) as Record<string, unknown>[]) {
    if (row.kind === "tick" && !row.brand_slug) {
      if (!lastTickAt) lastTickAt = String(row.created_at);
      continue;
    }
    const slug = String(row.brand_slug ?? "");
    if (!slug) continue;
    const list = eventsBySlug.get(slug) ?? [];
    if (list.length < EVENTS_PER_BRAND) {
      list.push({
        level: row.level as OpsEventRow["level"],
        kind: String(row.kind),
        message: String(row.message),
        created_at: String(row.created_at),
      });
      eventsBySlug.set(slug, list);
    }
  }
  const pendingBySlug = new Map<string, OpsRequestKind>();
  for (const row of (requests.data ?? []) as Record<string, unknown>[]) {
    const slug = String(row.brand_slug);
    if (row.kind === "info_change_request") continue; // 병원 보드가 따로 보여 주고 닫는다
    if (!pendingBySlug.has(slug)) pendingBySlug.set(slug, row.kind as OpsRequestKind);
  }

  const slugs = new Set<string>([
    ...onboardingBySlug.keys(),
    ...[...brandBySlug.entries()]
      .filter(([, b]) => String(b.status ?? "active") === "active")
      .map(([slug]) => slug),
  ]);

  const rows: OpsBoardRow[] = [];
  for (const slug of [...slugs].sort()) {
    const ob = onboardingBySlug.get(slug);
    const brand = brandBySlug.get(slug);
    const publishedRunId = (brand?.latest_published_run_id as string | null) ?? null;
    const status = ob
      ? String(ob.status ?? "created")
      : publishedRunId
        ? "live"
        : "unknown";
    rows.push({
      slug,
      name: String(ob?.display_name ?? brand?.name ?? slug),
      status,
      statusLabel:
        ONBOARDING_STATUS_LABELS[status as OnboardingStatus] ??
        (status === "unknown" ? "상태 없음" : status),
      statusSince: (ob?.updated_at as string | null) ?? null,
      publishedRunId,
      ops: toOps(opsBySlug.get(slug)),
      pendingRequest: pendingBySlug.get(slug) ?? null,
      events: eventsBySlug.get(slug) ?? [],
    });
  }

  // 사람이 할 일 → 막힘 → 나머지 순으로 위에 오게
  rows.sort((a, b) => {
    const rank = (r: OpsBoardRow) =>
      r.ops?.blocked_reason ? 0 : r.ops?.next_action && isHuman(r.ops.next_action) ? 1 : 2;
    return rank(a) - rank(b) || a.name.localeCompare(b.name, "ko");
  });

  return { available: true, reason: null, rows, lastTickAt };
}

function isHuman(code: string): boolean {
  return HUMAN_ACTIONS.has(code);
}
