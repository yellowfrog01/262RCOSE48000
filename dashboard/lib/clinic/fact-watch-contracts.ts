/**
 * AI 오답 감시 — 운영자 화면 계약(순수 모듈: zod 스키마·상수·라벨만. 클라이언트·서버·API 공용).
 *
 * 행의 모양(ai_fact_checks 의 claims·findings·reference_snapshot)은 파이썬 fact_watch/contracts.py 가 정본이다.
 * 여기 스키마는 그 모양을 읽기만 한다. 모르는 필드는 버리고(zod 기본), 맞고 틀림은 다시 판단하지 않는다.
 */
import { z } from "zod";

// ---------------------------------------------------------------- 라벨

/** fact_watch.contracts.FIELD_LABELS 와 같다. */
export const FACT_FIELD_LABELS: Record<string, string> = {
  address: "주소",
  phone: "전화",
  hours: "진료시간",
  closed_days: "휴진일",
  staff: "의료진",
  services: "진료 항목",
  price: "가격",
  status: "운영 상태",
  name: "상호",
};

/** kind(fact_watch.contracts.SEVERITY 의 키)를 운영자가 읽는 말로. 모르는 kind 는 원문 그대로 보인다. */
export const FACT_KIND_LABELS: Record<string, string> = {
  closed_or_moved: "폐업·이전·휴업이라고 안내",
  phone_wrong: "전화번호가 다름",
  address_wrong: "주소가 다름",
  open_on_closed_day: "쉬는 날 진료한다고 안내",
  opens_later: "실제보다 늦게 연다고 안내",
  closed_on_open_day: "진료하는 날 쉰다고 안내",
  closes_earlier: "실제보다 일찍 닫는다고 안내",
  staff_mismatch: "의료진 이름·직함이 다름",
  service_denied: "하는 진료를 안 한다고 안내",
  price_diff: "가격이 다름",
  floor_unit_diff: "층·호만 다름",
  unknown_staff: "기준에 없는 의료진 이름",
  opens_earlier: "실제보다 일찍 연다고 안내",
  closes_later: "실제보다 늦게 닫는다고 안내",
  partial: "일부만 비교할 수 있음",
};

export const FACT_SEVERITY_LABELS: Record<1 | 2 | 3, string> = {
  1: "바로 고칠 것",
  2: "고칠 것",
  3: "확인해 볼 것",
};

export const FACT_DISCARD_REASON_LABELS: Record<string, string> = {
  quote_not_found: "인용문이 답변 원문에 없음",
  not_about_us: "이 병원 이야기가 아님",
  other_clinic_between: "병원 이름과 인용문 사이에 다른 병원이 있음",
  echo_of_question: "질문에 있던 값을 따라 말함",
  not_assertive: "단정하지 않음(추측·가정·과거·전언 등)",
  value_not_in_quote: "값이 인용문에 없음(옮겨 적기 실수)",
};

export const FACT_NO_REF_NOTE_LABELS: Record<string, string> = {
  reference_missing: "병원 기준이 없음",
  reference_unparsed: "기준 원문을 해석하지 못함",
  claim_unparsed: "AI 답변의 값을 읽지 못함",
  not_comparable: "비교할 수 없는 주장",
};

export const FACT_REFERENCE_SOURCE_LABELS: Record<string, string> = {
  operator: "운영자",
  customer: "고객",
  research: "조사",
  onboarding: "온보딩(운영 중)",
};

export const FACT_REFERENCE_STATE_LABELS: Record<string, string> = {
  ok: "해석됨",
  missing: "없음",
  unparsed: "해석 못 함",
};

/** 행의 error 코드(1b 보고서) → 운영자 문구. 접두사로 고르는 것은 FactWatch 보기 모듈이 한다. */
export const FACT_CHECK_ERROR_LABELS: Record<string, string> = {
  no_reference: "병원 기준 정보 없음",
  unknown_pricing: "모델 가격표 없음",
  responses_unreadable: "AI 답변 파일을 읽지 못함",
  timeout: "시간 초과",
  extract_failed: "주장 추출 실패",
  partial_budget: "예산 한도",
  partial_max_calls: "호출 수 한도",
};

// ---------------------------------------------------------------- 운영자 기준 입력(operator_facts)

/** 운영자가 고칠 수 있는 기준 key(작업 1c 지시서). 0027 주석의 products·specialty 는 이 화면에서 받지 않는다. */
export const OPERATOR_FACT_KEYS = ["hours", "phone", "staff", "address", "prices", "branch"] as const;
export type OperatorFactKey = (typeof OPERATOR_FACT_KEYS)[number];
export const OPERATOR_FACT_MAX_LINES = 30;
export const OPERATOR_FACT_MAX_LINE_LENGTH = 500;

export interface OperatorFactSpec {
  key: OperatorFactKey;
  label: string;
  /** 이 key 가 만드는 기준 항목(reference_snapshot.fields 의 키). branch 는 reference.branch 이다. */
  fields: readonly string[];
  /** 파서가 읽는 형식을 보여 주는 예. 해석하지 못함일 때 '고치는 법'으로도 쓴다. */
  example: string;
}

export const OPERATOR_FACT_SPECS: readonly OperatorFactSpec[] = [
  {
    key: "hours",
    label: "진료시간·휴진일",
    fields: ["hours", "closed_days"],
    example: "평일 10:00~19:00\n토요일 10:00~14:00\n일요일·공휴일 휴진\n점심 13:00~14:00",
  },
  { key: "phone", label: "전화번호", fields: ["phone"], example: "02-123-4567" },
  { key: "staff", label: "의료진", fields: ["staff"], example: "홍길동 대표원장\n김철수 원장" },
  { key: "address", label: "주소", fields: ["address"], example: "서울 강남구 테헤란로 123 5층" },
  { key: "prices", label: "가격", fields: ["price"], example: "보톡스 100유닛 5만원" },
  { key: "branch", label: "지점명", fields: [], example: "강남점" },
];

const factLine = z.string().max(OPERATOR_FACT_MAX_LINE_LENGTH);
const factLines = z.array(factLine).max(OPERATOR_FACT_MAX_LINES);

/** 저장 요청의 facts — 허용 key 만, 값은 줄 목록. 빈 목록은 '운영자 값 없음'(고객·조사값으로 돌아감). */
export const OperatorFactsInputSchema = z
  .object({
    hours: factLines.optional(),
    phone: factLines.optional(),
    staff: factLines.optional(),
    address: factLines.optional(),
    prices: factLines.optional(),
    branch: factLines.optional(),
  })
  .strict();
export type OperatorFactsInput = z.infer<typeof OperatorFactsInputSchema>;

/**
 * 운영자 기준 저장 요청. brand_onboarding.version 은 쓰지 않는다(고객 온보딩 제출의 낙관 잠금을 깨지 않게).
 * 동시 저장 충돌은 expected_facts(화면이 마지막으로 읽은 operator_facts 전체)와 지금 값의 비교로 막는다.
 */
export const SaveOperatorFactsRequestSchema = z
  .object({
    expected_facts: z.record(z.array(z.string().max(OPERATOR_FACT_MAX_LINE_LENGTH * 4)).max(200)),
    facts: OperatorFactsInputSchema,
  })
  .strict();

export const FINDING_KEY_RE = /^[0-9a-f]{16}$/;
export const FACT_DISMISS_NOTE_MAX = 500;

export const DismissRequestSchema = z
  .object({
    finding_key: z.string().regex(FINDING_KEY_RE),
    note: z.string().max(FACT_DISMISS_NOTE_MAX).optional(),
  })
  .strict();

// ---------------------------------------------------------------- 저장된 행 읽기

const text = z.string();
const optText = z.string().nullable().optional();
const count = z.coerce.number().int().nonnegative();

export const FactSourceSchema = z.object({
  kind: text,
  engine: optText,
  prompt_id: optText,
  run_number: z.number().nullable().optional(),
  question: optText,
  quote: optText,
  platform: optText,
  url: optText,
  place_name: optText,
});
export type FactSource = z.infer<typeof FactSourceSchema>;

export const FactFindingSchema = z.object({
  finding_key: z.string().regex(FINDING_KEY_RE),
  field: text,
  verdict: z.enum(["match", "wrong", "needs_check", "no_reference"]),
  severity: z.number().int().min(1).max(3).nullable().optional(),
  kind: z.string().nullable().optional(),
  claimed: z.string().nullable().optional(),
  reference: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  claims: z.array(text).default([]),
  sources: z.array(FactSourceSchema).default([]),
  branch_mismatch: z.boolean().optional(),
  comparator_version: optText,
  note: optText,
});
export type FactFinding = z.infer<typeof FactFindingSchema>;

export const FactClaimSchema = z.object({
  claim_id: text,
  field: text,
  raw_value: z.string().nullable().optional(),
  quote: z.string().nullable().optional(),
  origin: z
    .object({
      kind: text,
      engine: optText,
      prompt_id: optText,
      question: optText,
      platform: optText,
      url: optText,
    })
    .optional(),
  discard_reason: z.string().nullable().optional(),
  branch_mismatch: z.boolean().optional(),
});
export type FactClaim = z.infer<typeof FactClaimSchema>;

export const FactReferenceFieldSchema = z.object({
  state: z.enum(["ok", "missing", "unparsed"]),
  source: z.string().nullable().optional(),
  raw: z.array(text).default([]),
});
export type FactReferenceField = z.infer<typeof FactReferenceFieldSchema>;

export const FactReferenceSchema = z.object({
  version: z.number().optional(),
  names: z.array(text).default([]),
  branch: z.string().nullable().optional(),
  fields: z.record(FactReferenceFieldSchema),
});
export type FactReference = z.infer<typeof FactReferenceSchema>;

export const FACT_CHECK_STATUSES = ["pending", "done", "failed", "skipped"] as const;
export type FactCheckStatus = (typeof FACT_CHECK_STATUSES)[number];

/** 행의 기본 열. claims·findings·reference_snapshot 은 따로 읽는다(깨진 칸만 '읽지 못함'). */
export const FactCheckCoreSchema = z.object({
  brand_slug: text,
  run_id: text,
  status: z.enum(FACT_CHECK_STATUSES),
  attempts: count.default(0),
  last_attempt_at: optText,
  checked_at: optText,
  error: optText,
  answers_total: count.default(0),
  answers_checked: count.default(0),
  cost_usd: z.coerce.number().nonnegative().default(0),
  model: optText,
  extractor_version: optText,
  reference_hash: optText,
});

export const FactDismissalSchema = z.object({
  finding_key: z.string().regex(FINDING_KEY_RE),
  note: z.string().nullable().optional(),
  dismissed_at: optText,
  dismissed_by: optText,
});
export type FactDismissal = z.infer<typeof FactDismissalSchema>;

/**
 * 기준을 고친 뒤 화면이 알리는 문구 — 재대조는 다음 tick 이 한다(화면은 대조하지 않는다).
 * tick 의 오답 감시는 운영 컴퓨터에서 스위치(CLINIC_FACT_WATCH=1)가 켜져 있을 때만 돌므로 조건을 밝힌다.
 */
export const FACT_WATCH_RECHECK_NOTICE =
  "오답 감시 정기 점검이 켜져 있으면 다음 점검 때 반영됩니다(최대 1시간). 꺼져 있으면 반영되지 않습니다.";
/**
 * 저장한 운영자 값이 마지막 점검 때 기준 원문과 다를 때의 표시. 해석 결과가 같으면 기준 해시가 같아
 * tick 이 다시 대조하지 않으므로 이 표시가 계속 남을 수 있다 — 고장이 아님을 사실대로 말한다.
 */
export const FACT_WATCH_PENDING_TEXT =
  "기준을 고친 뒤 아직 다시 점검하지 않았습니다. 해석 결과가 같으면 다시 점검하지 않습니다.";
export const FACT_WATCH_NOT_READY_TEXT = "아직 준비되지 않았습니다(마이그레이션 0027 적용 필요).";
