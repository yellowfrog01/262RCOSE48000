import { isValidSlug } from "../paths";
import { getServiceClient, supabaseEnabled } from "../supabase";
import {
  CustomerAnswersSchema,
  MeasurementDesignSchema,
  ResearchPayloadSchema,
  type OnboardingStatus,
  type OnboardingView,
} from "./contracts";

export * from "./contracts";

/**
 * 온보딩 상태 저장소 (brand_onboarding, 0021).
 *
 * 방어 원칙(팩트북 패턴): 테이블 미적용/미설정 환경에서는 모든 조회가 null 을
 * 반환하고 호출부는 전부 no-op — 기존 live 브랜드는 온보딩 행이 없으므로
 * 어떤 화면 분기에도 걸리지 않는다.
 */

const ONBOARDING_COLUMNS =
  "brand_slug, display_name, status, business_type, research, research_started_at, " +
  "research_error, customer_answers, submitted_at, measurement_design, confirmed_at, " +
  "prompts_review_started_at, prompts_approval_mode, prompts_approved_at, prompts_locked_at, version, updated_at";

type SupabaseError = { code?: string; message?: string };

function isMissingOnboardingTable(error: unknown): boolean {
  const candidate = error as SupabaseError;
  const message = String(candidate?.message ?? "").toLowerCase();
  return (
    candidate?.code === "42P01" ||
    candidate?.code === "PGRST204" ||
    candidate?.code === "PGRST205" ||
    (message.includes("brand_onboarding") &&
      (message.includes("does not exist") || message.includes("schema cache")))
  );
}

export class OnboardingStorageUnavailableError extends Error {
  readonly code = "onboarding_storage_unavailable";

  constructor(cause?: unknown) {
    super("onboarding storage is unavailable", { cause });
    this.name = "OnboardingStorageUnavailableError";
  }
}

export class OnboardingTransitionConflictError extends Error {
  readonly code = "onboarding_transition_conflict";

  constructor() {
    super("onboarding state changed since it was loaded");
    this.name = "OnboardingTransitionConflictError";
  }
}

function isEmptyRecord(value: unknown): boolean {
  return (
    value == null ||
    (typeof value === "object" && !Array.isArray(value) && Object.keys(value as object).length === 0)
  );
}

function toView(row: Record<string, unknown>): OnboardingView {
  const research = isEmptyRecord(row.research)
    ? null
    : ResearchPayloadSchema.safeParse(row.research);
  const answers = isEmptyRecord(row.customer_answers)
    ? null
    : CustomerAnswersSchema.safeParse(row.customer_answers);
  const design = isEmptyRecord(row.measurement_design)
    ? null
    : MeasurementDesignSchema.safeParse(row.measurement_design);
  return {
    brand_slug: String(row.brand_slug),
    display_name: String(row.display_name ?? row.brand_slug),
    status: String(row.status ?? "created") as OnboardingStatus,
    business_type: (row.business_type as OnboardingView["business_type"]) ?? null,
    research: research && research.success ? research.data : null,
    research_started_at: row.research_started_at ? String(row.research_started_at) : null,
    research_error: row.research_error ? String(row.research_error) : null,
    customer_answers: answers && answers.success ? answers.data : null,
    submitted_at: row.submitted_at ? String(row.submitted_at) : null,
    measurement_design: design && design.success ? design.data : null,
    confirmed_at: row.confirmed_at ? String(row.confirmed_at) : null,
    prompts_review_started_at: row.prompts_review_started_at
      ? String(row.prompts_review_started_at)
      : null,
    prompts_approval_mode:
      (row.prompts_approval_mode as OnboardingView["prompts_approval_mode"]) ?? null,
    prompts_approved_at: row.prompts_approved_at ? String(row.prompts_approved_at) : null,
    prompts_locked_at: row.prompts_locked_at ? String(row.prompts_locked_at) : null,
    version: Number(row.version ?? 1),
    updated_at: row.updated_at ? String(row.updated_at) : null,
  };
}

export async function getOnboardingRow(brand: string): Promise<OnboardingView | null> {
  if (!isValidSlug(brand) || !supabaseEnabled()) return null;
  return readRow(brand);
}

async function readRow(brand: string): Promise<OnboardingView | null> {
  const { data, error } = await getServiceClient()
    .from("brand_onboarding")
    .select(ONBOARDING_COLUMNS)
    .eq("brand_slug", brand)
    .maybeSingle();
  if (error) {
    if (isMissingOnboardingTable(error)) return null;
    throw new OnboardingStorageUnavailableError(error);
  }
  return data ? toView(data as unknown as Record<string, unknown>) : null;
}

/**
 * 상태 전이 — 낙관 잠금 단일 함수. from 상태·버전이 일치할 때만 전이한다.
 * 온보딩의 모든 쓰기(API·CLI)는 이 함수만 거친다.
 */
export async function transitionOnboarding(
  brand: string,
  from: OnboardingStatus[],
  to: OnboardingStatus,
  expectedVersion: number,
  patch: Record<string, unknown> = {},
): Promise<OnboardingView> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
  if (!supabaseEnabled()) throw new OnboardingStorageUnavailableError();
  const { data, error } = await getServiceClient()
    .from("brand_onboarding")
    .update({ ...patch, status: to, version: expectedVersion + 1 })
    .eq("brand_slug", brand)
    .eq("version", expectedVersion)
    .in("status", from)
    .select(ONBOARDING_COLUMNS)
    .maybeSingle();
  if (error) {
    if (isMissingOnboardingTable(error)) throw new OnboardingStorageUnavailableError(error);
    throw new OnboardingStorageUnavailableError(error);
  }
  if (!data) throw new OnboardingTransitionConflictError();
  return toView(data as unknown as Record<string, unknown>);
}

/**
 * 온보딩 상태 조회 + 지연 스윕(페이지 로드 시 실행되는 자동 전이).
 *
 *  - 질문 확인(prompts_review → audit_ready)은 고객이 버튼을 눌러야만 일어난다. 시간으로 넘어가지 않는다.
 *  - audit_ready|auditing 인데 brands.latest_published_run_id 가 생겼으면 → live.
 *     (07 publish 완료가 곧 온보딩 졸업 — publish 쪽 코드는 온보딩을 모른다.)
 */
export async function getOnboardingState(brand: string): Promise<OnboardingView | null> {
  if (!isValidSlug(brand)) return null;
  if (!supabaseEnabled()) return null;
  let view: OnboardingView | null;
  try {
    view = await readRow(brand);
  } catch {
    // 저장소 장애가 페이지 렌더를 죽이면 안 된다 — 온보딩 게이팅만 무효화.
    return null;
  }
  if (!view) return null;

  try {
    if (view.status === "audit_ready" || view.status === "auditing") {
      const { data } = await getServiceClient()
        .from("brands")
        .select("latest_published_run_id")
        .eq("slug", brand)
        .maybeSingle();
      if (data?.latest_published_run_id) {
        return await transitionOnboarding(
          brand,
          ["audit_ready", "auditing"],
          "live",
          view.version,
        );
      }
    }
  } catch {
    // 스윕 충돌/실패는 비치명 — 다음 로드에서 재시도된다.
  }
  return view;
}
