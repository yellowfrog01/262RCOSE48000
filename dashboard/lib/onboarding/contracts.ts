import { z } from "zod";

/**
 * 대시보드 온보딩 — 상태 머신·리서치 산출물·고객 답변·측정 설계의 계약.
 *
 * 흐름: 가입 시 리서치 잡 → 고객 확인 화면(3섹션) → 제출 시 자동 측정 설계(lib/clinic/auto-design)
 * → 일꾼의 생성 CLI(팩트북·brand_config·02·질문 30개 선별)
 * → 프롬프트 검수(고객 명시 승인) → audit → gate(자동 공개 점검) → publish 시 live.
 * 점검에 걸리면 held — 운영자가 공개하거나 폐기할 때까지 멈춘다. 운영 중 병원도 held 로 갈 수 있다.
 *
 * research jsonb 는 intake/research.py 가 --json-schema 미러로 강제 생성하므로
 * 여기 zod 스키마가 정본이고, 파이썬 쪽 JSON Schema 는 이를 따라야 한다.
 */

export const ONBOARDING_STATUSES = [
  "created",
  "researching",
  "research_failed",
  "awaiting_customer",
  "submitted",
  "operator_confirming",
  "generating",
  "prompts_review",
  "audit_ready",
  "auditing",
  "gate",
  "held",
  "live",
] as const;

export type OnboardingStatus = (typeof ONBOARDING_STATUSES)[number];

export const BUSINESS_TYPES = [
  "product_brand", // 온라인 제품/커머스 (예시병원, 멜리서)
  "hyperlocal", // 지점·매장형 로컬 (가나다한의원 인천점, 법률사무소 한결)
  "regional_service", // 광역 출동/커버리지형 서비스업
  "unknown",
] as const;

export type BusinessType = (typeof BUSINESS_TYPES)[number];

export const BUSINESS_TYPE_LABELS: Record<BusinessType, string> = {
  product_brand: "제품 브랜드 (온라인 판매)",
  hyperlocal: "지역 매장/지점형",
  regional_service: "광역 서비스업",
  unknown: "미분류",
};

// ── 리서치 잡 산출물 ─────────────────────────────────────────────────

/**
 * 리서치 항목 상태 — 확인 화면 3단 중 웹 조사가 만드는 2단.
 * (세 번째 단인 "고객만 아는 것"은 고객 답변 resolution=answered 로 완성된다.)
 *  - confirmed: 독립 출처 2곳 이상 일치로 확인됨
 *  - not_found: 웹에서 확인 실패 — 고객에게 빈칸 질문으로 제시
 */
export const ResearchItemSchema = z
  .object({
    key: z.string().trim().min(1).max(64), // intake 8항목 key(url/platform/...) + 유형별 추가(coverage_area 등)
    label: z.string().trim().min(1).max(120),
    status: z.enum(["confirmed", "not_found"]),
    value: z.array(z.string().trim().min(1).max(1000)).max(30).default([]),
    sources: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
    note: z.string().trim().max(2000).default(""),
  })
  .strict();

export type ResearchItem = z.infer<typeof ResearchItemSchema>;

export const DifferentiatorCandidateSchema = z
  .object({
    label: z.string().trim().min(1).max(200),
    evidence: z.string().trim().max(2000).default(""), // 리뷰 인용 등 근거
    source: z.string().trim().max(500).default(""),
  })
  .strict();

export type DifferentiatorCandidate = z.infer<typeof DifferentiatorCandidateSchema>;

/** 조사에서 나온 경쟁 병원 후보 — 운영자가 경쟁사 등록 때 참고한다(고객 화면에는 쓰지 않음). */
export const CompetitorCandidateSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    url: z.string().trim().max(500).default(""),
  })
  .strict();

export type CompetitorCandidate = z.infer<typeof CompetitorCandidateSchema>;

export const ResearchPayloadSchema = z
  .object({
    business_type: z.enum(BUSINESS_TYPES),
    business_type_reason: z.string().trim().max(2000).default(""),
    items: z.array(ResearchItemSchema).max(30).default([]),
    differentiator_candidates: z
      .array(DifferentiatorCandidateSchema)
      .max(10)
      .default([]),
    notes: z.string().trim().max(5000).default(""),
    competitors: z.array(CompetitorCandidateSchema).max(10).default([]),
  })
  .strict();

export type ResearchPayload = z.infer<typeof ResearchPayloadSchema>;

// ── 고객 확인 화면 답변 ──────────────────────────────────────────────

/**
 * resolution:
 *  - confirmed: 조사 결과가 맞다고 확인
 *  - corrected: 조사 결과를 고객이 수정
 *  - answered: 웹에서 못 찾은 항목(not_found)에 고객이 직접 답함
 */
export const CustomerAnswerItemSchema = z
  .object({
    key: z.string().trim().min(1).max(64),
    resolution: z.enum(["confirmed", "corrected", "answered"]),
    value: z.array(z.string().trim().min(1).max(1000)).max(30).default([]),
    note: z.string().trim().max(2000).default(""),
  })
  .strict();

export type CustomerAnswerItem = z.infer<typeof CustomerAnswerItemSchema>;

export const CustomerAnswersSchema = z
  .object({
    items: z.array(CustomerAnswerItemSchema).max(30).default([]),
    strengths_text: z.string().trim().max(5000).default(""), // "고객들이 왜 당신을 찾나요"
    competition_text: z.string().trim().max(5000).default(""), // "경쟁상대로 의식하는 곳"
    differentiators_confirmed: z
      .array(z.string().trim().min(1).max(200))
      .max(10)
      .default([]),
  })
  .strict();

export type CustomerAnswers = z.infer<typeof CustomerAnswersSchema>;

// ── 측정을 시작하려면 꼭 있어야 하는 항목 ────────────────────────────

/** answerKey 는 고객 답변·조사 항목의 key. 빠지면 임의로 채우지 않고 고객에게 묻는다. */
export const REQUIRED_FIELDS = [
  { id: "region", answerKey: "region", label: "병원 지역 (시·구·동)", placeholder: "예) 서울 강남구" },
  { id: "specialty", answerKey: "specialty", label: "진료과목", placeholder: "예) 내과" },
  {
    id: "website",
    answerKey: "url",
    label: "홈페이지 또는 블로그 주소",
    placeholder: "예) https://example.com",
  },
  {
    id: "brand_name",
    answerKey: "aliases",
    label: "병원 고유 이름 (간판에 쓰는 이름)",
    placeholder: "예) 튼튼내과",
  },
] as const;

export type RequiredFieldId = (typeof REQUIRED_FIELDS)[number]["id"];

// ── 측정 설계 번역 ────────────────────────────────────────────

export const MeasurementDesignSchema = z
  .object({
    category: z.string().trim().max(120).default(""), // product_category (짧은 소비자 언어 — 문장 삽입되므로)
    competitors: z
      .array(
        z
          .object({
            name: z.string().trim().min(1).max(120),
            keywords: z.array(z.string().trim().min(1).max(120)).max(10).default([]),
          })
          .strict(),
      )
      .max(10)
      .default([]),
    location_tiers: z
      .array(
        z
          .object({
            name: z.string().trim().max(60).default(""), // type=none 이면 빈 이름 허용
            type: z.string().trim().max(30).default(""),
            weight: z.number().int().min(1).max(99).default(1),
          })
          .strict(),
      )
      .max(10)
      .default([]),
    value_axes: z
      .array(
        z
          .object({
            id: z
              .string()
              .trim()
              .regex(/^[a-z][a-z0-9_]{1,31}$/),
            label: z.string().trim().min(1).max(60),
            description: z.string().trim().max(2000).default(""),
            evidence: z.string().trim().max(2000).default(""),
            keywords: z.array(z.string().trim().min(1).max(60)).max(20).default([]),
            weight: z.number().int().min(1).max(3).default(2),
          })
          .strict(),
      )
      .max(5)
      .default([]),
    brand_keywords: z.array(z.string().trim().min(1).max(120)).max(50).default([]),
    notes: z.string().trim().max(5000).default(""),
  })
  .strict();

export type MeasurementDesign = z.infer<typeof MeasurementDesignSchema>;

// ── 상태 뷰 ──────────────────────────────────────────────────────────

export interface OnboardingView {
  brand_slug: string;
  display_name: string;
  status: OnboardingStatus;
  business_type: BusinessType | null;
  research: ResearchPayload | null; // 스키마 불일치·미완이면 null
  research_started_at: string | null;
  research_error: string | null;
  customer_answers: CustomerAnswers | null;
  submitted_at: string | null;
  measurement_design: MeasurementDesign | null;
  confirmed_at: string | null;
  prompts_review_started_at: string | null;
  /** 명시 승인만 쓴다. DB 제약이 허용하는 다른 값은 어떤 코드도 쓰지 않는다. */
  prompts_approval_mode: "explicit" | null;
  prompts_approved_at: string | null;
  /** 승인 시각. 값이 있으면 질문 수정 API 는 409. */
  prompts_locked_at: string | null;
  version: number;
  updated_at: string | null;
}

export const ONBOARDING_STATUS_LABELS: Record<OnboardingStatus, string> = {
  created: "생성됨",
  researching: "사전 조사 중",
  research_failed: "사전 조사 실패",
  awaiting_customer: "고객 확인 대기",
  submitted: "고객 제출 완료",
  operator_confirming: "운영자 검토 중",
  generating: "진단 준비 중",
  prompts_review: "질문 검수 중",
  audit_ready: "진단 실행 대기",
  auditing: "진단 실행 중",
  gate: "결과 확인 중",
  held: "결과 확인 중",
  live: "운영 중",
};

/**
 * 고객 확인 화면에 쓸 조사 결과. 자동 조사가 끝내 실패해 빈 조사로 열린 경우(research_error 있음,
 * status=awaiting_customer)에는 빈 조사를 돌려줘 질문만 있는 화면이 뜨게 한다. 아직 조사 중이면 null.
 */
export function researchForForm(
  state: Pick<OnboardingView, "research" | "research_error" | "status">,
): ResearchPayload | null {
  if (state.research) return state.research;
  if (state.status === "awaiting_customer" && state.research_error) {
    return ResearchPayloadSchema.parse({ business_type: "unknown" });
  }
  return null;
}

/** 고객 확인 화면 진입이 가능한 상태 (submitted 이후엔 읽기 전용 요약). */
export function onboardingCustomerEditable(status: OnboardingStatus): boolean {
  return status === "awaiting_customer" || status === "submitted";
}

/** 프롬프트 정의 열람이 의미 있는 상태. */
export function onboardingShowsPrompts(status: OnboardingStatus): boolean {
  return (
    status === "prompts_review" ||
    status === "audit_ready" ||
    status === "auditing" ||
    status === "gate" ||
    status === "held"
  );
}

/**
 * 첫 결과가 공개 점검 중이거나 보류됐을 때 고객에게 보여줄 문구. 둘을 구분하지 않고 보류 사유도 싣지 않는다.
 * 해당 없으면 null.
 */
export function onboardingCheckingMessage(status: OnboardingStatus): string | null {
  return status === "gate" || status === "held" ? "결과를 확인하고 있습니다" : null;
}
