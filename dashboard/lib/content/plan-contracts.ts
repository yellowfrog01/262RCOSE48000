import { z } from "zod";
import type {
  ContentPlanningResult,
  ProductPolicy,
  SearchIntent,
  TargetQuestionCategory,
} from "./planning";
import type { ContentType } from "./contracts";
import { extractForbiddenTerms } from "./qa";

/**
 * ContentPlanV2 — 계획(제목 후보·목차 섹션 계약)과 본문 생성을 분리하는 계약.
 * 설계: docs/content_generation_v2_plan_20260726.md §6~§8.
 *
 * LLM 은 제목 문장과 목차만 쓰고, 축·타겟 질문·유형·제품 정책 같은 서버
 * 결정은 서버가 조립한다. 검증은 결정론 — 같은 초안은 같은 판정을 받는다.
 * 이번 증분에서 계획은 자동 실행·원장 기록이며(운영자 승인 UI 이전 단계),
 * 검증 실패 시 본문 생성은 v3 경로(질문·정책 주입)로 강등된다.
 */

export const CONTENT_PLAN_VERSION = "content-plan-v2";

export const PRODUCT_ROLES = [
  "none",
  "context",
  "proof",
  "solution",
  "balanced_comparison",
  "cta",
] as const;
export type PlanProductRole = (typeof PRODUCT_ROLES)[number];

const PRODUCT_HEAVY_ROLES: readonly PlanProductRole[] = [
  "proof",
  "solution",
  "balanced_comparison",
  "cta",
];

export const PlanSectionDraftSchema = z
  .object({
    id: z.string().trim().min(1).max(40),
    level: z.union([z.literal(2), z.literal(3)]),
    parent_id: z.string().trim().max(40).optional(),
    heading: z.string().trim().min(2).max(120),
    user_question: z.string().trim().max(300).default(""),
    answer_first: z.string().trim().max(500).default(""),
    must_cover: z.array(z.string().trim().min(1).max(200)).max(10).default([]),
    target_question_ids: z
      .array(z.string().trim().min(1).max(120))
      .max(10)
      .default([]),
    product_role: z.enum(PRODUCT_ROLES).default("none"),
    format: z.enum(["prose", "bullets", "table", "steps", "faq"]).default("prose"),
    /** 레벨 2 섹션만 의미 있다. 레벨 2 합계는 100(±1)이어야 한다. */
    budget_percent: z.number().int().min(0).max(100).default(0),
    /** 이 섹션에 이미지 자리(인포그래픽·사진)가 필요한가 — 토스식 (v4). */
    has_image: z.boolean().default(false),
    /** has_image=true 일 때 이미지 제작 근거가 되는 구체적 캡션. */
    image_caption: z.string().trim().max(300).default(""),
  })
  .strict();

export const TitleCandidateDraftSchema = z
  .object({
    title: z.string().trim().min(4).max(120),
    reasons: z.array(z.string().trim().min(1).max(200)).max(5).default([]),
  })
  .strict();

/** 기획 LLM 호출이 반환해야 하는 초안 형태. */
export const ContentPlanDraftSchema = z
  .object({
    title_candidates: z.array(TitleCandidateDraftSchema).min(3).max(7),
    /** 본문 첫 문단에 놓일 공감형 훅 (토스식, v4). */
    hook: z.string().trim().min(10).max(400),
    /** "3줄 요약" 섹션에 그대로 들어갈 번호 문단 정확히 3개 (토스식, v4). */
    summary_points: z
      .array(z.string().trim().min(4).max(150))
      .length(3),
    /** 최상단 표지 이미지 캡션 — 본문 섹션과 별개, 항상 1개 (토스식, v5). */
    hero_image_caption: z.string().trim().min(10).max(300),
    outline: z.array(PlanSectionDraftSchema).min(2).max(24),
  })
  .strict();

export type PlanSectionDraft = z.infer<typeof PlanSectionDraftSchema>;
export type TitleCandidateDraft = z.infer<typeof TitleCandidateDraftSchema>;
export type ContentPlanDraft = z.infer<typeof ContentPlanDraftSchema>;

export interface PlanSection extends PlanSectionDraft {
  order: number;
}

export interface TitleCandidate extends TitleCandidateDraft {
  rejected: string[];
}

export interface ContentPlanV2 {
  version: typeof CONTENT_PLAN_VERSION;
  generated_at: string;
  target_axis: { id: string; label: string; kind: "universal" | "brand" };
  target_questions: Array<{
    id: string;
    text: string;
    category_code: string;
  }>;
  search_intent: SearchIntent;
  selected_type: ContentType;
  type_scores: Record<ContentType, number>;
  product_policy: ProductPolicy;
  title_candidates: TitleCandidate[];
  selected_title: string;
  /** 본문 첫 문단 훅 (토스식, v4) — 그대로 본문에 반영한다. */
  hook: string;
  /** "3줄 요약" 섹션 문단 3개 (토스식, v4). */
  summary_points: string[];
  /** 최상단 표지 이미지 캡션 (토스식, v5) — 이미지 생성 프롬프트의 근거. */
  hero_image_caption: string;
  outline: PlanSection[];
  evidence_gaps: ContentPlanningResult["evidenceGaps"];
  validation_warnings: string[];
}

export interface PlanValidationContext {
  questionIds: readonly string[];
  brandTerms: readonly string[];
  restrictions: readonly string[];
  policy: ProductPolicy;
  /** 대표 엔티티 범위 — 제목의 브랜드명 배치 규칙에 쓴다. */
  entityScope: SearchIntent["entityScope"];
}

export interface PlanValidationResult {
  errors: string[];
  warnings: string[];
  outline: PlanSection[];
  titles: TitleCandidate[];
  selectedTitle: string | null;
}

// 근거 시스템이 없는 동안 최상급·단정 수치는 제목에서 기각한다 (§6.1 패널티).
const UNVERIFIABLE_TITLE_PATTERN =
  /최고|최초|1\s*위|유일|넘버\s*원|no\.?\s*1|100\s*%|완벽|최신/iu;

function normalize(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("ko-KR");
}

function validateTitles(
  candidates: readonly TitleCandidateDraft[],
  context: PlanValidationContext,
): { titles: TitleCandidate[]; selected: string | null } {
  const forbidden = extractForbiddenTerms(context.restrictions).map(normalize);
  const brandTerms = context.brandTerms
    .map((term) => normalize(term.trim()))
    .filter((term) => term.length >= 2);
  const titles: TitleCandidate[] = candidates.map((candidate) => {
    const rejected: string[] = [];
    const normalized = normalize(candidate.title);
    if (UNVERIFIABLE_TITLE_PATTERN.test(candidate.title)) {
      rejected.push("근거 없는 최상급·'최신'·단정 수치");
    }
    const violatedTerm = forbidden.find((term) => normalized.includes(term));
    if (violatedTerm) {
      rejected.push(`금지 표현 '${violatedTerm}' 포함`);
    }
    if (
      context.entityScope === "category" &&
      brandTerms.some((term) => normalized.includes(term))
    ) {
      // 중립 질문의 제목에서 자사를 정답처럼 선점하지 않는다 (§6.1).
      rejected.push("중립 질문 제목에 자사명 선점");
    }
    return { ...candidate, rejected };
  });
  // LLM 이 선호 순으로 정렬해 반환한다 — 하드 위반이 없는 첫 후보가 가제.
  const selected = titles.find((title) => title.rejected.length === 0);
  return { titles, selected: selected?.title ?? null };
}

/**
 * 결정론적 목차·제목 검증 (§7 하드 조건).
 * errors 가 비어 있지 않으면 초안은 계획으로 승격될 수 없다(재시도 대상).
 */
export function validateContentPlanDraft(
  draft: ContentPlanDraft,
  context: PlanValidationContext,
): PlanValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const ids = new Set<string>();
  for (const section of draft.outline) {
    if (ids.has(section.id)) errors.push(`섹션 id 중복: ${section.id}`);
    ids.add(section.id);
  }
  const h2Ids = new Set(
    draft.outline
      .filter((section) => section.level === 2)
      .map((section) => section.id),
  );
  if (h2Ids.size === 0) errors.push("H2 섹션이 없습니다");

  const knownQuestionIds = new Set(context.questionIds);
  const coveredQuestionIds = new Set<string>();
  const outline: PlanSection[] = draft.outline.map((section, index) => {
    if (section.level === 3) {
      if (!section.parent_id || !h2Ids.has(section.parent_id)) {
        errors.push(`H3 '${section.heading}' 의 parent_id 가 H2 를 가리키지 않습니다`);
      }
    } else if (section.parent_id) {
      errors.push(`H2 '${section.heading}' 에 parent_id 가 있습니다`);
    }
    const validQuestionIds = section.target_question_ids.filter((id) => {
      if (knownQuestionIds.has(id)) {
        coveredQuestionIds.add(id);
        return true;
      }
      warnings.push(`섹션 '${section.heading}' 의 알 수 없는 질문 id 제거: ${id}`);
      return false;
    });
    let productRole = section.product_role;
    if (
      context.policy.maxPercent === 0 &&
      PRODUCT_HEAVY_ROLES.includes(productRole)
    ) {
      warnings.push(
        `근거 없이 제품 역할 '${productRole}' 을 요구한 섹션 '${section.heading}' 을 'none' 으로 강등`,
      );
      productRole = "none";
    }
    return {
      ...section,
      target_question_ids: validQuestionIds,
      product_role: productRole,
      budget_percent: section.level === 2 ? section.budget_percent : 0,
      order: index + 1,
    };
  });

  for (const id of context.questionIds) {
    if (!coveredQuestionIds.has(id)) {
      errors.push(`타겟 질문 ${id} 이(가) 어느 섹션에도 연결되지 않았습니다`);
    }
  }

  const budgetSum = outline
    .filter((section) => section.level === 2)
    .reduce((sum, section) => sum + section.budget_percent, 0);
  if (budgetSum < 99 || budgetSum > 101) {
    if (budgetSum >= 90 && budgetSum <= 110 && budgetSum > 0) {
      // 소폭 오차는 결정론 재배분 — 큰 오차만 재시도 대상으로 돌린다.
      let remaining = 100;
      const h2Sections = outline.filter((section) => section.level === 2);
      h2Sections.forEach((section, index) => {
        const scaled =
          index === h2Sections.length - 1
            ? remaining
            : Math.round((section.budget_percent / budgetSum) * 100);
        section.budget_percent = scaled;
        remaining -= scaled;
      });
      warnings.push(`섹션 분량 합 ${budgetSum}% 를 100% 로 재배분`);
    } else {
      errors.push(`H2 분량 합이 ${budgetSum}% 입니다 (100±1 필요)`);
    }
  }

  const h2Count = h2Ids.size;
  if (h2Count < 3 || h2Count > 7) {
    warnings.push(`H2 ${h2Count}개 — 권장 범위(3~7)를 벗어남`);
  }

  // 토스식 필수 요소 (v4): FAQ 섹션 1개 이상, 이미지 자리 1개 이상.
  const hasFaqSection = draft.outline.some((section) => section.format === "faq");
  if (!hasFaqSection) {
    errors.push("format='faq' 섹션이 없습니다 — 결론 직전에 FAQ 섹션을 포함하세요");
  }
  const hasImageCue = draft.outline.some((section) => section.has_image);
  if (!hasImageCue) {
    warnings.push("has_image=true 인 섹션이 없습니다 — 인포그래픽·사진이 필요한 지점을 최소 1곳 표시하세요");
  }

  const { titles, selected } = validateTitles(draft.title_candidates, context);
  if (!selected) {
    errors.push("하드 위반이 없는 제목 후보가 없습니다");
  }

  return { errors, warnings, outline, titles, selectedTitle: selected };
}

/** 검증 통과한 초안 + 서버 결정을 ContentPlanV2 로 조립한다. */
export function assembleContentPlan(args: {
  validation: PlanValidationResult;
  strategy: ContentPlanningResult;
  targetAxis: ContentPlanV2["target_axis"];
  targetQuestions: ContentPlanV2["target_questions"];
  hook: string;
  summaryPoints: readonly string[];
  heroImageCaption: string;
  generatedAt: string;
  extraWarnings?: readonly string[];
}): ContentPlanV2 {
  if (args.validation.errors.length > 0 || !args.validation.selectedTitle) {
    throw new Error("cannot assemble a plan from a failing validation");
  }
  return {
    version: CONTENT_PLAN_VERSION,
    generated_at: args.generatedAt,
    target_axis: args.targetAxis,
    target_questions: args.targetQuestions,
    search_intent: args.strategy.searchIntent,
    selected_type: args.strategy.selectedType,
    type_scores: args.strategy.typeScores,
    product_policy: args.strategy.productPolicy,
    title_candidates: args.validation.titles,
    selected_title: args.validation.selectedTitle,
    hook: args.hook,
    summary_points: [...args.summaryPoints],
    hero_image_caption: args.heroImageCaption,
    outline: args.validation.outline,
    evidence_gaps: args.strategy.evidenceGaps,
    validation_warnings: [
      ...args.validation.warnings,
      ...(args.extraWarnings ?? []),
    ],
  };
}

/** entityScope → 대표 질문 유형 라벨 (제목 규칙·프롬프트 문구에 사용). */
export function entityScopeCategory(
  scope: SearchIntent["entityScope"],
): TargetQuestionCategory {
  switch (scope) {
    case "head_to_head":
      return "H2H";
    case "competitor":
      return "COMP_ONLY";
    case "brand":
      return "BRAND_ONLY";
    default:
      return "NEUTRAL";
  }
}
