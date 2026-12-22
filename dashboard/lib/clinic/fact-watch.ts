/**
 * AI 오답 감시 — 운영자 화면 저장소(서버 전용).
 *
 * 읽기: ai_fact_checks 최신 회차 1건 + ai_fact_dismissals + brand_onboarding(version·operator_facts).
 * 쓰기: brand_onboarding.operator_facts(낙관 잠금 version) 와 ai_fact_dismissals. 대조·재대조는 하지 않는다
 * (기준이 바뀌면 파이썬 tick 이 reference_hash 를 보고 저장된 claims 로 다시 대조한다).
 *
 * 0027 이 적용되지 않은 DB(표·열 없음)는 not_ready 로 답한다. 다른 화면의 로더는 이 모듈을 쓰지 않는다.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { isValidSlug } from "../paths";
import { getServiceClient, supabaseEnabled } from "../supabase";
import {
  FINDING_KEY_RE,
  FactDismissalSchema,
  type FactDismissal,
  type OperatorFactsInput,
} from "./fact-watch-contracts";
import { mergeOperatorFacts, parseCheckRow, type OperatorFacts, type ParsedCheckRow } from "./fact-watch-view";

export interface FactWatchOnboarding {
  version: number;
  display_name: string;
  status: string;
  operator_facts: OperatorFacts;
}

export type FactWatchData =
  | { availability: "not_ready" }
  | { availability: "unavailable" }
  | {
      availability: "ready";
      onboarding: FactWatchOnboarding | null;
      check: ParsedCheckRow | null;
      dismissals: FactDismissal[];
    };

type DbError = { code?: string; message?: string } | null;

const MISSING_CODES = new Set(["42P01", "42703", "PGRST204", "PGRST205"]);

/** 0027 미적용(표·열 없음) 오류인가. 다른 오류(연결·권한)는 '저장소 오류'로 따로 다룬다. */
export function isFactWatchMissing(error: DbError): boolean {
  if (!error) return false;
  const message = String(error.message ?? "").toLowerCase();
  if (error.code && MISSING_CODES.has(error.code)) return true;
  return (
    /ai_fact_checks|ai_fact_dismissals|operator_facts/.test(message) &&
    (message.includes("does not exist") || message.includes("schema cache") || message.includes("not found"))
  );
}

export class FactWatchNotReadyError extends Error {
  readonly code = "fact_watch_not_ready";
  constructor(cause?: unknown) {
    super("fact watch storage is not migrated (0027)", { cause });
    this.name = "FactWatchNotReadyError";
  }
}

export class FactWatchStorageError extends Error {
  readonly code = "fact_watch_storage_unavailable";
  constructor(cause?: unknown) {
    super("fact watch storage is unavailable", { cause });
    this.name = "FactWatchStorageError";
  }
}

export class FactWatchConflictError extends Error {
  readonly code = "fact_watch_version_conflict";
  constructor() {
    super("onboarding changed since it was loaded");
    this.name = "FactWatchConflictError";
  }
}

export class FactWatchOnboardingMissingError extends Error {
  readonly code = "onboarding_not_found";
  constructor() {
    super("no onboarding row for this brand");
    this.name = "FactWatchOnboardingMissingError";
  }
}

function fail(error: DbError): never {
  if (isFactWatchMissing(error)) throw new FactWatchNotReadyError(error);
  throw new FactWatchStorageError(error);
}

function client(db?: SupabaseClient): SupabaseClient {
  if (db) return db;
  if (!supabaseEnabled()) throw new FactWatchStorageError();
  return getServiceClient();
}

function factsOf(value: unknown): OperatorFacts {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: OperatorFacts = {};
  for (const [key, lines] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(lines)) out[key] = lines.filter((line): line is string => typeof line === "string");
  }
  return out;
}

function onboardingOf(row: Record<string, unknown>): FactWatchOnboarding {
  return {
    version: Number(row.version ?? 1),
    display_name: String(row.display_name ?? ""),
    status: String(row.status ?? ""),
    operator_facts: factsOf(row.operator_facts),
  };
}

const ONBOARDING_COLUMNS = "version, display_name, status, operator_facts";

/** 병원의 최신 회차(run_id 가 가장 큰 행) 1건 + 숨김 목록 + 온보딩 기준. 화면이 죽지 않게 오류는 상태로 돌려준다. */
export async function loadFactWatch(brand: string, db?: SupabaseClient): Promise<FactWatchData> {
  if (!isValidSlug(brand)) return { availability: "unavailable" };
  let sb: SupabaseClient;
  try {
    sb = client(db);
  } catch {
    return { availability: "unavailable" };
  }
  try {
    const [checks, dismissals, onboarding] = await Promise.all([
      sb.from("ai_fact_checks").select("*").eq("brand_slug", brand).order("run_id", { ascending: false }).limit(1),
      sb.from("ai_fact_dismissals").select("finding_key, note, dismissed_at, dismissed_by").eq("brand_slug", brand),
      sb.from("brand_onboarding").select(ONBOARDING_COLUMNS).eq("brand_slug", brand).maybeSingle(),
    ]);
    for (const result of [checks, dismissals, onboarding]) if (result.error) fail(result.error);
    const rows = (checks.data ?? []) as unknown[];
    const parsedDismissals = ((dismissals.data ?? []) as unknown[])
      .map((d) => FactDismissalSchema.safeParse(d))
      .filter((d) => d.success)
      .map((d) => d.data);
    return {
      availability: "ready",
      onboarding: onboarding.data ? onboardingOf(onboarding.data as Record<string, unknown>) : null,
      check: rows.length ? parseCheckRow(rows[0]) : null,
      dismissals: parsedDismissals,
    };
  } catch (error) {
    if (error instanceof FactWatchNotReadyError) return { availability: "not_ready" };
    console.error("[fact-watch] load failed", error);
    return { availability: "unavailable" };
  }
}

/** operator_facts 저장. 요청에 있는 key 만 바꾸고 나머지는 둔다. version 이 같을 때만 쓴다(상태는 바꾸지 않는다). */
/** 키 순서와 무관한 비교용 문자열. */
function factsKey(facts: OperatorFacts): string {
  return JSON.stringify(Object.keys(facts).sort().map((key) => [key, facts[key]]));
}

/**
 * 운영자 기준(operator_facts)만 고친다. brand_onboarding.version 은 올리지 않는다 — operator_facts 는 고객 흐름과
 * 무관하고, version 을 올리면 고객이 열어 둔 온보딩 폼의 제출이 낙관 잠금 충돌로 실패한다(DB 에 version 증가를
 * 강제하는 트리거·제약은 없다: 0021 은 version >= 1 검사와 updated_at 트리거뿐).
 * 동시 저장은 expectedFacts(화면이 읽은 값)와 지금 값을 비교해 다르면 FactWatchConflictError(아무것도 바꾸지 않음).
 * 읽기와 쓰기 사이의 아주 짧은 틈은 막지 않는다(운영자 한 명이 쓰는 화면 — 마지막 저장이 이긴다).
 */
export async function saveOperatorFacts(
  brand: string,
  expectedFacts: OperatorFacts,
  input: OperatorFactsInput,
  db?: SupabaseClient,
): Promise<FactWatchOnboarding> {
  const sb = client(db);
  const current = await sb.from("brand_onboarding").select(ONBOARDING_COLUMNS).eq("brand_slug", brand).maybeSingle();
  if (current.error) fail(current.error);
  if (!current.data) throw new FactWatchOnboardingMissingError();
  const row = current.data as Record<string, unknown>;
  const now = factsOf(row.operator_facts);
  if (factsKey(now) !== factsKey(factsOf(expectedFacts))) throw new FactWatchConflictError();
  const next = mergeOperatorFacts(now, input);
  const updated = await sb
    .from("brand_onboarding")
    .update({ operator_facts: next })
    .eq("brand_slug", brand)
    .select(ONBOARDING_COLUMNS)
    .maybeSingle();
  if (updated.error) fail(updated.error);
  if (!updated.data) throw new FactWatchOnboardingMissingError();
  return onboardingOf(updated.data as Record<string, unknown>);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 숨김(같은 key 면 메모·시각을 고친다). 숨김은 finding_key 단위라 다음 회차에 같은 값이 나와도 숨긴 채다. */
export async function dismissFinding(
  brand: string,
  findingKey: string,
  note: string | null,
  actor: string | null,
  db?: SupabaseClient,
): Promise<FactDismissal> {
  if (!FINDING_KEY_RE.test(findingKey)) throw new Error("invalid finding_key");
  const sb = client(db);
  const write = (by: string | null) =>
    sb
      .from("ai_fact_dismissals")
      .upsert(
        {
          brand_slug: brand,
          finding_key: findingKey,
          note: note && note.trim() ? note.trim() : null,
          dismissed_by: by,
          dismissed_at: new Date().toISOString(),
        },
        { onConflict: "brand_slug,finding_key" },
      )
      .select("finding_key, note, dismissed_at, dismissed_by")
      .single();
  let { data, error } = await write(actor && UUID_RE.test(actor) ? actor : null);
  // 세션의 계정이 accounts 에 없으면(외래 키) 누가 숨겼는지만 비우고 숨김은 남긴다.
  if (error && (error as DbError)?.code === "23503") ({ data, error } = await write(null));
  if (error) fail(error);
  return FactDismissalSchema.parse(data);
}

export async function restoreFinding(brand: string, findingKey: string, db?: SupabaseClient): Promise<void> {
  if (!FINDING_KEY_RE.test(findingKey)) throw new Error("invalid finding_key");
  const sb = client(db);
  const { error } = await sb.from("ai_fact_dismissals").delete().eq("brand_slug", brand).eq("finding_key", findingKey);
  if (error) fail(error);
}
