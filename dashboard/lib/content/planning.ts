import type { ContentType } from "./contracts";

export type TargetAxisKind = "universal" | "brand";
export type TargetQuestionCategory =
  | "NEUTRAL"
  | "BRAND_ONLY"
  | "COMP_ONLY"
  | "H2H";

export type SearchTaskIntent =
  | "learn"
  | "compare"
  | "choose"
  | "act"
  | "troubleshoot";

export interface SearchIntent {
  task: SearchTaskIntent;
  funnel:
    | "awareness"
    | "consideration"
    | "decision"
    | "post_purchase";
  entityScope: "category" | "brand" | "competitor" | "head_to_head";
  experienceRequirement: "none" | "helpful" | "required";
}

export interface ContentPlanningInput {
  targetAxis: {
    id: string;
    label: string;
    kind: TargetAxisKind;
  };
  targetQuestions: readonly {
    id: string;
    text: string;
    categoryCode: TargetQuestionCategory;
    clusterId?: string;
    targetCompetitor?: string;
  }[];
  evidence: {
    approvedCaseCount: number;
    relevantFactCount: number;
    factbookConfirmed: boolean;
  };
}

export type ProductFirstMention =
  | "after_neutral_answer"
  | "in_opening_answer"
  | "after_comparison_criteria"
  | "in_opening_comparison";

export interface ProductPolicy {
  targetPercent: number;
  recommendedMinPercent: number;
  maxPercent: number;
  firstMention: ProductFirstMention;
  ctaTarget: number;
  ctaMax: number;
  measurement: string;
}

export type OutlineArchetype =
  | "direct_answer_guide"
  | "criteria_led_comparison"
  | "independent_question_faq"
  | "evidence_led_case"
  | "repeatable_care_routine";

export type EvidenceGapCode =
  | "factbook_unconfirmed"
  | "no_relevant_facts"
  | "insufficient_relevant_facts"
  | "approved_case_missing"
  | "target_competitor_missing"
  | "mixed_entity_scope";

export interface EvidenceGap {
  code: EvidenceGapCode;
  severity: "warn" | "block";
  message: string;
}

export type GenerationReadiness =
  | "ready"
  | "research_required"
  | "blocked";

export interface ContentPlanningResult {
  searchIntent: SearchIntent;
  selectedType: ContentType;
  typeScores: Record<ContentType, number>;
  typeReasons: Record<ContentType, readonly string[]>;
  productPolicy: ProductPolicy;
  outlineArchetype: OutlineArchetype;
  generationReadiness: GenerationReadiness;
  evidenceGaps: readonly EvidenceGap[];
}

const CONTENT_TYPES: readonly ContentType[] = [
  "guide",
  "comparison",
  "faq",
  "case",
  "care",
];

const OUTLINE_BY_TYPE: Record<ContentType, OutlineArchetype> = {
  guide: "direct_answer_guide",
  comparison: "criteria_led_comparison",
  faq: "independent_question_faq",
  case: "evidence_led_case",
  care: "repeatable_care_routine",
};

type ProductPolicyCategory = "neutral" | "brand" | "comp" | "h2h";

interface ProductPolicyBase extends ProductPolicy {
  category: ProductPolicyCategory;
}

const PRODUCT_SHARE_MEASUREMENT =
  "자사 제품 고유 주장·사용법·근거가 주목적인 content unit의 글자 수 ÷ 전체 실질 content unit의 글자 수 × 100 (CTA·출처·저자 소개 제외)";

const PRODUCT_POLICY_BASES: Record<
  ProductPolicyCategory,
  ProductPolicyBase
> = {
  neutral: {
    category: "neutral",
    targetPercent: 10,
    recommendedMinPercent: 0,
    maxPercent: 15,
    firstMention: "after_neutral_answer",
    ctaTarget: 0,
    ctaMax: 1,
    measurement: PRODUCT_SHARE_MEASUREMENT,
  },
  brand: {
    category: "brand",
    targetPercent: 38,
    recommendedMinPercent: 25,
    maxPercent: 50,
    firstMention: "in_opening_answer",
    ctaTarget: 1,
    ctaMax: 2,
    measurement: PRODUCT_SHARE_MEASUREMENT,
  },
  comp: {
    category: "comp",
    targetPercent: 22,
    recommendedMinPercent: 15,
    maxPercent: 30,
    firstMention: "after_comparison_criteria",
    ctaTarget: 1,
    ctaMax: 1,
    measurement: PRODUCT_SHARE_MEASUREMENT,
  },
  h2h: {
    category: "h2h",
    targetPercent: 35,
    recommendedMinPercent: 30,
    maxPercent: 45,
    firstMention: "in_opening_comparison",
    ctaTarget: 1,
    ctaMax: 1,
    measurement: PRODUCT_SHARE_MEASUREMENT,
  },
};

const EXPLICIT_COMPARISON_PATTERN =
  /(^|[\s(/])(?:vs\.?|versus)(?=$|[\s)/?])|비교|차이(?:점)?|장단점|대비|(?:중|중에서)\s*(?:어느|어떤|무엇|뭐)|어느\s*(?:쪽|제품|것).{0,12}(?:낫|좋|적합)|(?:와|과|이랑|랑)\s+.{1,24}\s+(?:중|중에서)/iu;

const CARE_PATTERN =
  /관리\s*(?:법|방법)|세척|청소|소독|보관|주기|교체|유지\s*보수|사용\s*루틴/iu;

const USE_METHOD_PATTERN =
  /사용(?:하는)?\s*(?:법|방법)|어떻게\s*사용/iu;
const GENERIC_MANAGEMENT_PATTERN = /관리/iu;
const RECURRING_USE_PATTERN =
  /매일|매번|반복|꾸준히|정기|일주일|주당|사용\s*후|사용\s*전|루틴|주기/iu;

const SINGLE_PERMISSION_PATTERN = /되나요\s*[?？]?\s*$/u;

// "후기"나 "사례"라는 명사만으로 사례형을 고르지 않는다. 승인된 사례와
// 과정·변화·성과처럼 실제로 서술할 사건을 함께 요구해야 한다.
const STRONG_CASE_PATTERN =
  /(?:실제\s*(?:고객|사용자|프로젝트|도입).*(?:과정|결과|변화|성과|실패|배운\s*점))|(?:도입|사용)\s*(?:전후|과정|결과).*(?:변화|성과|결과|수치)|성과\s*(?:데이터|수치)|실패\s*(?:경험|원인)|의사결정\s*(?:과정|배경)|사용\s*경험.*(?:결과|변화)/iu;

const CASE_WORD_PATTERN = /후기|사례|경험|도입\s*전후|성과|실패/iu;
const BUY_PATTERN =
  /구매|구입|가격|비용|견적|가입|신청|상담|추천|선택\s*기준|어떤\s*(?:제품|서비스).*(?:고를|살)|살까/iu;

function normalizeText(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("ko-KR")
    .replace(/[.!?,;:()[\]{}'"“”‘’·/\\_-]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function countIndependentQuestionClusters(
  questions: ContentPlanningInput["targetQuestions"],
): number {
  const parent = questions.map((_, index) => index);
  const find = (index: number): number => {
    let cursor = index;
    let root = cursor;
    while (parent[root] !== root) root = parent[root];
    while (parent[cursor] !== cursor) {
      const next = parent[cursor];
      parent[cursor] = root;
      cursor = next;
    }
    return root;
  };
  const union = (left: number, right: number): void => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent[rightRoot] = leftRoot;
  };

  for (let left = 0; left < questions.length; left++) {
    for (let right = left + 1; right < questions.length; right++) {
      const sameText =
        normalizeText(questions[left].text) ===
        normalizeText(questions[right].text);
      const leftCluster = questions[left].clusterId?.trim();
      const rightCluster = questions[right].clusterId?.trim();
      const sameCluster =
        Boolean(leftCluster) && leftCluster === rightCluster;
      if (sameText || sameCluster) union(left, right);
    }
  }

  return new Set(parent.map((_, index) => find(index))).size;
}

function assertNonNegativeInteger(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative integer`);
  }
}

function assertPlanningInput(input: ContentPlanningInput): void {
  if (!input.targetAxis.id.trim() || !input.targetAxis.label.trim()) {
    throw new TypeError("targetAxis id and label are required");
  }
  if (
    input.targetAxis.kind !== "universal" &&
    input.targetAxis.kind !== "brand"
  ) {
    throw new TypeError("invalid targetAxis kind");
  }
  if (input.targetQuestions.length === 0) {
    throw new TypeError("at least one targetQuestion is required");
  }
  if (input.targetQuestions.length > 10) {
    throw new RangeError("targetQuestions cannot exceed 10");
  }
  const questionIds = new Set<string>();
  for (const question of input.targetQuestions) {
    if (!question.id.trim() || !question.text.trim()) {
      throw new TypeError("targetQuestion id and text are required");
    }
    if (questionIds.has(question.id)) {
      throw new TypeError(`duplicate targetQuestion id: ${question.id}`);
    }
    questionIds.add(question.id);
    if (
      question.categoryCode !== "NEUTRAL" &&
      question.categoryCode !== "BRAND_ONLY" &&
      question.categoryCode !== "COMP_ONLY" &&
      question.categoryCode !== "H2H"
    ) {
      throw new TypeError("invalid targetQuestion categoryCode");
    }
  }
  assertNonNegativeInteger(
    input.evidence.approvedCaseCount,
    "approvedCaseCount",
  );
  assertNonNegativeInteger(
    input.evidence.relevantFactCount,
    "relevantFactCount",
  );
  if (typeof input.evidence.factbookConfirmed !== "boolean") {
    throw new TypeError("factbookConfirmed must be boolean");
  }
}

function productPolicyCategory(
  categories: ReadonlySet<TargetQuestionCategory>,
): ProductPolicyCategory {
  if (categories.has("H2H")) return "h2h";
  if (categories.has("COMP_ONLY")) return "comp";
  if (categories.has("BRAND_ONLY")) return "brand";
  return "neutral";
}

function buildProductPolicy(
  category: ProductPolicyCategory,
  evidence: ContentPlanningInput["evidence"],
): ProductPolicy {
  const base = PRODUCT_POLICY_BASES[category];

  // 확인된 팩트북과 관련 근거가 없으면 제품 고유 문단을 만들지 않는다.
  // 이 경우 readiness가 별도로 보류/차단 상태를 설명한다.
  if (!evidence.factbookConfirmed || evidence.relevantFactCount === 0) {
    return {
      targetPercent: 0,
      recommendedMinPercent: 0,
      maxPercent: 0,
      firstMention: base.firstMention,
      ctaTarget: 0,
      ctaMax: 0,
      measurement: base.measurement,
    };
  }

  let confidenceFraction = 1;

  if (evidence.relevantFactCount < 3) {
    confidenceFraction *= 0.7;
  }

  const baseSpan = base.maxPercent - base.recommendedMinPercent;
  const maxPercent =
    confidenceFraction === 1
      ? base.maxPercent
      : base.recommendedMinPercent +
        Math.floor(baseSpan * confidenceFraction);

  return {
    targetPercent: Math.min(base.targetPercent, maxPercent),
    recommendedMinPercent:
      confidenceFraction === 1 ? base.recommendedMinPercent : 0,
    maxPercent,
    firstMention: base.firstMention,
    ctaTarget: base.ctaTarget,
    ctaMax: base.ctaMax,
    measurement: base.measurement,
  };
}

function determineSearchIntent(args: {
  comparisonGate: boolean;
  careCue: boolean;
  singlePermissionQuestion: boolean;
  strongCaseRequest: boolean;
  hasCaseWords: boolean;
  allText: string;
  categories: ReadonlySet<TargetQuestionCategory>;
}): SearchIntent {
  const buyCue = BUY_PATTERN.test(args.allText);
  const entityScope: SearchIntent["entityScope"] = args.categories.has("H2H")
    ? "head_to_head"
    : args.categories.has("COMP_ONLY")
      ? "competitor"
      : args.categories.has("BRAND_ONLY")
        ? "brand"
        : args.comparisonGate
          ? "head_to_head"
          : "category";
  const experienceRequirement: SearchIntent["experienceRequirement"] =
    args.strongCaseRequest
      ? "required"
      : args.hasCaseWords
        ? "helpful"
        : "none";

  if (args.comparisonGate) {
    return {
      task: buyCue ? "choose" : "compare",
      funnel: buyCue ? "decision" : "consideration",
      entityScope,
      experienceRequirement,
    };
  }
  if (args.careCue && !args.singlePermissionQuestion) {
    return {
      task: "act",
      funnel: "post_purchase",
      entityScope,
      experienceRequirement,
    };
  }
  if (args.singlePermissionQuestion) {
    return {
      task: "troubleshoot",
      funnel:
        entityScope === "category" ? "consideration" : "post_purchase",
      entityScope,
      experienceRequirement,
    };
  }
  return {
    task: buyCue ? "choose" : "learn",
    funnel: buyCue
      ? "decision"
      : entityScope === "category"
        ? "awareness"
        : "consideration",
    entityScope,
    experienceRequirement,
  };
}

function emptyReasons(): Record<ContentType, string[]> {
  return {
    guide: [],
    comparison: [],
    faq: [],
    case: [],
    care: [],
  };
}

function emptyScores(): Record<ContentType, number> {
  return {
    guide: 0,
    comparison: 0,
    faq: 0,
    case: 0,
    care: 0,
  };
}

/**
 * Pure, deterministic content-format and product-share planning.
 *
 * The axis selects the angle and can affect intent, but it deliberately does
 * not select the product-share range. Product share is derived from target
 * question categories so a brand-strength axis cannot turn a neutral answer
 * into an advertorial.
 */
export function planContentStrategy(
  input: ContentPlanningInput,
): ContentPlanningResult {
  assertPlanningInput(input);

  const normalizedQuestions = [
    ...new Set(
      input.targetQuestions.map((question) => normalizeText(question.text)),
    ),
  ].sort((left, right) => left.localeCompare(right, "ko-KR"));
  const independentQuestionCount = countIndependentQuestionClusters(
    input.targetQuestions,
  );
  const allText = normalizedQuestions.join(" ");
  const categories = new Set(
    input.targetQuestions.map((question) => question.categoryCode),
  );
  const categoryComparison =
    categories.has("H2H") || categories.has("COMP_ONLY");
  const namedCompetitor = input.targetQuestions.some((question) =>
    Boolean(question.targetCompetitor?.trim()),
  );
  const textComparison = EXPLICIT_COMPARISON_PATTERN.test(allText);
  const comparisonGate = categoryComparison || textComparison;
  const singlePermissionQuestion =
    independentQuestionCount === 1 &&
    input.targetQuestions.some((question) =>
      SINGLE_PERMISSION_PATTERN.test(question.text),
    );
  const careCueCount = normalizedQuestions.filter(
    (question) =>
      CARE_PATTERN.test(question) ||
      ((USE_METHOD_PATTERN.test(question) ||
        GENERIC_MANAGEMENT_PATTERN.test(question)) &&
        RECURRING_USE_PATTERN.test(question)),
  ).length;
  const careCue = careCueCount > 0;
  const strongCaseRequest = normalizedQuestions.some((question) =>
    STRONG_CASE_PATTERN.test(question),
  );
  const hasCaseWords = CASE_WORD_PATTERN.test(allText);
  const scores = emptyScores();
  const reasons = emptyReasons();

  scores.guide = 45;
  reasons.guide.push(
    `"${input.targetAxis.label}" 축의 질문에 결론부터 답하는 기본 형식`,
  );
  if (independentQuestionCount === 1) {
    scores.guide += 20;
    reasons.guide.push("독립 질문이 1개여서 단일 답변형 가이드에 적합");
  }
  if (singlePermissionQuestion && !comparisonGate) {
    scores.guide = 100;
    reasons.guide.push(
      "단일 '되나요?' 허용·가능 여부 질문은 가이드로 고정",
    );
  }

  if (comparisonGate) {
    scores.comparison = 100;
    if (categoryComparison) {
      reasons.comparison.push("H2H/COMP_ONLY 카테고리 비교 하드게이트");
    }
    if (namedCompetitor) {
      reasons.comparison.push("비교 대상 경쟁사가 명시됨");
    }
    if (textComparison) {
      reasons.comparison.push("질문 본문에 명시적 비교 의도가 있음");
    }
  } else {
    reasons.comparison.push("비교 카테고리·대상·표현이 없어 비교형 제외");
  }

  if (independentQuestionCount >= 3 && !comparisonGate) {
    scores.faq = 78 + Math.min(independentQuestionCount - 3, 4) * 2;
    reasons.faq.push(
      `중복을 제거한 독립 질문 ${independentQuestionCount}개로 FAQ 최소 조건 충족`,
    );
  } else if (independentQuestionCount < 3) {
    reasons.faq.push(
      `독립 질문 ${independentQuestionCount}개로 FAQ 최소 조건(3개) 미충족`,
    );
  } else {
    reasons.faq.push("비교 하드게이트가 FAQ보다 우선");
  }

  if (input.evidence.approvedCaseCount === 0) {
    reasons.case.push("승인된 사례 근거가 없어 사례형 제외");
  } else if (strongCaseRequest) {
    scores.case = 97;
    reasons.case.push(
      `승인 사례 ${input.evidence.approvedCaseCount}건과 과정·결과 중심 사례 의도가 함께 있음`,
    );
  } else {
    scores.case = 20;
    reasons.case.push(
      "승인 사례는 있지만 과정·결과 요청이 없어 사례형을 우선하지 않음",
    );
    if (hasCaseWords) {
      reasons.case.push("'후기/사례' 단어만으로 사례형을 선택하지 않음");
    }
  }

  if (careCue && !comparisonGate && !singlePermissionQuestion) {
    scores.care = 92 + Math.min(careCueCount - 1, 4);
    reasons.care.push(
      `관리·세척·보관·주기·교체·반복 사용 질문 ${careCueCount}개 감지`,
    );
  } else if (singlePermissionQuestion && careCue) {
    reasons.care.push("관리 단어가 있어도 단일 '되나요?' 질문은 가이드 우선");
  } else if (comparisonGate && careCue) {
    reasons.care.push("반복 행동 표현이 있어도 비교 하드게이트가 우선");
  } else {
    reasons.care.push("반복 관리 행동 의도가 없어 관리형 제외");
  }

  let selectedType: ContentType;
  if (comparisonGate) {
    selectedType = "comparison";
  } else if (singlePermissionQuestion) {
    selectedType = "guide";
  } else {
    // Stable order is the tie-breaker; no model, clock, random value, or input
    // ordering participates in the result.
    selectedType = CONTENT_TYPES.reduce((best, candidate) =>
      scores[candidate] > scores[best] ? candidate : best,
    );
  }

  const searchIntent = determineSearchIntent({
    comparisonGate,
    careCue,
    singlePermissionQuestion,
    strongCaseRequest,
    hasCaseWords,
    allText,
    categories,
  });

  const policyCategory = productPolicyCategory(categories);

  const evidenceGaps: EvidenceGap[] = [];
  if (categories.size > 1) {
    evidenceGaps.push({
      code: "mixed_entity_scope",
      severity: "block",
      message:
        "서로 다른 진단 질문 유형이 섞여 있어 엔티티 범위별 콘텐츠 plan으로 나눠야 합니다.",
    });
  }
  const requiresBrandEvidence =
    input.targetAxis.kind === "brand" ||
    categories.has("BRAND_ONLY") ||
    categories.has("COMP_ONLY") ||
    categories.has("H2H");
  if (!input.evidence.factbookConfirmed) {
    evidenceGaps.push({
      code: "factbook_unconfirmed",
      severity: requiresBrandEvidence ? "block" : "warn",
      message:
        "팩트북이 확정되지 않아 자사 제품 고유 내용과 CTA를 생성하지 않습니다.",
    });
  }
  if (input.evidence.relevantFactCount === 0) {
    evidenceGaps.push({
      code: "no_relevant_facts",
      severity: requiresBrandEvidence ? "block" : "warn",
      message:
        "관련 승인 사실이 없어 자사 제품 고유 내용과 CTA를 생성하지 않습니다.",
    });
  } else if (input.evidence.relevantFactCount < 3) {
    evidenceGaps.push({
      code: "insufficient_relevant_facts",
      severity: "warn",
      message: `관련 승인 사실이 ${input.evidence.relevantFactCount}건뿐이어서 자사 제품 비중 상한을 축소했습니다.`,
    });
  }
  if (
    (strongCaseRequest || hasCaseWords) &&
    input.evidence.approvedCaseCount === 0
  ) {
    evidenceGaps.push({
      code: "approved_case_missing",
      severity: strongCaseRequest ? "block" : "warn",
      message:
        strongCaseRequest
          ? "필수 승인 사례가 없어 본문 생성을 차단합니다."
          : "후기·사례 관련 근거가 부족해 실제 사례형으로 확장하려면 리서치가 필요합니다.",
    });
  }
  const comparisonQuestionMissingTarget = input.targetQuestions.some(
    (question) =>
      (question.categoryCode === "H2H" ||
        question.categoryCode === "COMP_ONLY") &&
      !question.targetCompetitor?.trim(),
  );
  if (comparisonQuestionMissingTarget) {
    evidenceGaps.push({
      code: "target_competitor_missing",
      severity: "block",
      message:
        "비교 카테고리지만 targetCompetitor가 없어 비교 대상을 보강해야 합니다.",
    });
  }

  const generationReadiness: GenerationReadiness = evidenceGaps.some(
    (gap) => gap.severity === "block",
  )
    ? "blocked"
    : evidenceGaps.length > 0
      ? "research_required"
      : "ready";

  return {
    searchIntent,
    selectedType,
    typeScores: scores,
    typeReasons: reasons,
    productPolicy: buildProductPolicy(policyCategory, input.evidence),
    outlineArchetype: OUTLINE_BY_TYPE[selectedType],
    generationReadiness,
    evidenceGaps,
  };
}
