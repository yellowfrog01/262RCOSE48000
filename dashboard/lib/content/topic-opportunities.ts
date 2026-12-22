import type { CitationSummary } from "../citations";
import type { ContentOpportunityData } from "./opportunities";
import type { ContentItem } from "./contracts";
import type { ByPrompt } from "@/types";

export type TopicOpportunityRoute = "경쟁 회수" | "공식 근거" | "롱테일 확장";
export type TopicOpportunityConfidence = "높음" | "보통" | "낮음";

export interface TopicOpportunityScore {
  gap: number;
  demand: number;
  evidenceReadiness: number;
  businessValue: number;
  differentiation: number;
  contentGap: number;
  freshness: number;
  penalty: number;
  total: number;
}

export interface TopicTargetPrompt {
  prompt_id: string;
  intent_id: string;
}

/**
 * 추천 한 건이 근거로 삼는 측정치 — 분모(total)가 있는 것만 만든다.
 * 월간 주제 선정(lib/clinic/content-slate)이 한 줄 근거 문장에 쓴다.
 */
export interface TopicMeasure {
  kind:
    | "mention"
    | "recommend"
    | "h2h"
    | "comp_surface"
    | "brand_positive"
    | "insufficient"
    | "citation"
    | "fanout"
    | "visibility";
  /** kind 별 분자 — mention=언급, h2h=우세, comp_surface=등장, citation=자사 인용 */
  hits: number;
  /** 분모(관측 횟수). 0 이하이면 측정치로 쓰지 않는다. */
  total: number;
  /** visibility 전용 — 0~100 가시성 */
  percent?: number;
}

export interface TopicRecommendation {
  stableId: string;
  title: string;
  primaryQuestion: string;
  intent: string;
  goal: string;
  format: string;
  targetTopic: string;
  sections: string[];
  distributeTo: string[];
  route: TopicOpportunityRoute;
  score: TopicOpportunityScore;
  confidence: TopicOpportunityConfidence;
  whyNow: string[];
  evidence: string[];
  mustUseEvidence: string[];
  riskFlags: string[];
  successMetric: string;
  sourceKinds: string[];
  /** 이 추천이 공략하는 audit 프롬프트 — 생성 시 귀속 링크로 저장된다. */
  targetPrompts: TopicTargetPrompt[];
  /** 이 추천이 공략하는 가치 축 id — 질문 유래 추천에만 채워진다. */
  targetAxis: string;
  /** 분모가 있는 측정치 — 없으면 월간 주제로 선정할 수 없다. */
  measure?: TopicMeasure;
}

export interface TopicKnowledge {
  category: string;
  canonicalDefinition: string;
  products: Array<{ name: string; category: string }>;
  certifications: string[];
  awards: string[];
  metrics: Array<{ key: string; value: string }>;
  guardRules: Array<{ trigger: string; rule: string; severity: "block" | "warn" }>;
  approvedSourceCount: number;
  /** 고객이 확인한 팩트북 사실(확정본만). */
  confirmedFacts?: string[];
}

export const EMPTY_TOPIC_KNOWLEDGE: TopicKnowledge = {
  category: "",
  canonicalDefinition: "",
  products: [],
  certifications: [],
  awards: [],
  metrics: [],
  guardRules: [],
  approvedSourceCount: 0,
};

export interface BuildTopicRecommendationsInput {
  brandName: string;
  brandCategory?: string;
  byPrompt: ByPrompt[];
  citationSummary?: CitationSummary | null;
  opportunityData?: ContentOpportunityData | null;
  existingContent?: Array<
    Pick<ContentItem, "title" | "topic" | "status" | "updated_at">
  >;
  knowledge?: TopicKnowledge;
  maxResults?: number;
  /** 가치 축 id → 라벨. 있으면 축 열세 근거 문장에 라벨을 쓴다. */
  valueAxisLabels?: Record<string, string>;
  /**
   * false 면 '브랜드 vs 경쟁사:' 접두 제목을 만들지 않는다(질문 그대로 제목).
   * 기본 true — 기존 호출부 동작을 바꾸지 않는다.
   */
  allowComparisonTitles?: boolean;
}

type RouteKey = "recovery" | "authority" | "expansion";

interface Candidate {
  key: string;
  route: RouteKey;
  title: string;
  primaryQuestion: string;
  targetTopic: string;
  intent: string;
  format: string;
  sections: string[];
  distributeTo: string[];
  gap: number;
  demand: number;
  differentiation: number;
  businessWeight: number | null;
  observations: number;
  confidenceHint?: string;
  evidence: string[];
  whyNow: string[];
  successMetric: string;
  sourceKinds: string[];
  dataWarnings: string[];
  targetPrompts: TopicTargetPrompt[];
  targetAxis?: string;
  measure?: TopicMeasure;
}

const ROUTE_LABEL: Record<RouteKey, TopicOpportunityRoute> = {
  recovery: "경쟁 회수",
  authority: "공식 근거",
  expansion: "롱테일 확장",
};

const SUBCATEGORY_LABELS: Record<string, string> = {
  CAT: "카테고리 일반",
  ATTR: "속성·기능 비교",
  TRUST: "신뢰성·실패 회피",
  TREND: "트렌드·대중성",
  PRC: "가격·가성비",
  USE: "사용 상황",
  DEC: "구매 결정",
  SYM: "증상·상황",
  ALT: "대안 비교",
  UNSPEC: "핵심 구매 질문",
};

const STOP_WORDS = new Set([
  "추천",
  "비교",
  "가이드",
  "브랜드",
  "제품",
  "콘텐츠",
  "대한",
  "위한",
  "어떤",
  "무엇",
  "어떻게",
  "있나요",
  "할까요",
  "좋은",
]);

function clamp(value: number, min = 0, max = 100): number {
  return Math.min(max, Math.max(min, value));
}

function round(value: number): number {
  return Math.round(clamp(value));
}

function unique(values: Iterable<string>, limit = Number.POSITIVE_INFINITY): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const clean = value.trim();
    const key = clean.toLocaleLowerCase("ko-KR");
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    result.push(clean);
    if (result.length >= limit) break;
  }
  return result;
}

function normalizedText(value: string): string {
  return value
    .toLocaleLowerCase("ko-KR")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokens(value: string, brandName = ""): Set<string> {
  const brandTokens = new Set(normalizedText(brandName).split(" ").filter(Boolean));
  return new Set(
    normalizedText(value)
      .split(" ")
      .filter((token) => token.length >= 2 && !STOP_WORDS.has(token) && !brandTokens.has(token)),
  );
}

function similarity(left: string, right: string, brandName = ""): number {
  const a = tokens(left, brandName);
  const b = tokens(right, brandName);
  if (a.size === 0 || b.size === 0) {
    return normalizedText(left) === normalizedText(right) ? 1 : 0;
  }
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection++;
  return intersection / (a.size + b.size - intersection);
}

function containmentSimilarity(left: string, right: string, brandName = ""): number {
  const a = tokens(left, brandName);
  const b = tokens(right, brandName);
  if (a.size === 0 || b.size === 0) {
    return normalizedText(left) === normalizedText(right) ? 1 : 0;
  }
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection++;
  return intersection / Math.min(a.size, b.size);
}

function stableHash(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function cleanQuestion(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[?？]+\s*$/, "")
    .slice(0, 150);
}

function titleFromQuestion(
  question: string,
  brandName: string,
  competitor = "",
): string {
  const clean = cleanQuestion(question);
  if (!clean) return `${brandName} 선택 가이드`;
  if (competitor) {
    const competitorLabel =
      competitor.length > 18
        ? competitor.split(/\s+/)[0] || competitor.slice(0, 18)
        : competitor;
    const prefix = clean.includes(brandName) && clean.includes(competitor)
      ? ""
      : `${brandName} vs ${competitorLabel}: `;
    return `${prefix}${clean}`.slice(0, 200);
  }
  return `${clean}${/가이드|비교|체크리스트|정리$/.test(clean) ? "" : " 가이드"}`.slice(
    0,
    200,
  );
}

function defaultSections(route: RouteKey): string[] {
  if (route === "recovery") {
    return [
      "질문에 대한 한 줄 결론",
      "자사와 경쟁사의 핵심 기준 비교표",
      "자사가 더 맞는 상황과 맞지 않는 상황",
      "구매 전 확인할 FAQ",
    ];
  }
  if (route === "expansion") {
    return [
      "질문의 조건과 검색 의도 정리",
      "상황별 선택 기준",
      "실패하기 쉬운 조건과 예외",
      "연관 질문에 대한 짧은 답변",
    ];
  }
  return [
    "핵심 개념과 공식 정의",
    "검증 가능한 제품·수치·인증 근거",
    "선택 기준과 비교표",
    "자주 묻는 질문",
  ];
}

function inferFormat(question: string, categoryCode = ""): string {
  const text = normalizedText(question);
  if (
    categoryCode === "H2H" ||
    categoryCode === "COMP_ONLY" ||
    /비교|대안|차이|대체/.test(text)
  ) {
    return "비교 가이드";
  }
  if (/질문|faq|자주 묻|가능|되나요|인가요/.test(text)) return "FAQ";
  if (/후기|사례|경험/.test(text)) return "사례/후기";
  return "가이드";
}

function demandFrom(sample: number, sourceVolume: number | null, longtail = false): number {
  let score = 25 + Math.min(45, Math.max(0, sample) * 6);
  if (sourceVolume !== null && sourceVolume > 0) {
    score = Math.max(score, 30 + Math.log10(sourceVolume + 1) * 25);
  }
  if (longtail) score += 5;
  return round(score);
}

function promptGap(row: ByPrompt): number {
  const effective = Math.max(
    0,
    row.runs - row.clarification_count - row.off_topic_count,
  );
  if (effective <= 0) return 0;
  const category = row.category_code.toUpperCase();
  if (category === "H2H") {
    const denominator = row.wins + row.losses + row.draws;
    if (denominator <= 0) return 0;
    return round(
      100 -
        ((row.wins + row.draws * 0.5) / denominator) * 100,
    );
  }
  if (category === "COMP_ONLY") {
    const denominator =
      row.surfaced_count + row.co_mentioned_count + row.not_surfaced_count;
    if (denominator <= 0) return 0;
    return round(
      100 -
        ((row.surfaced_count + row.co_mentioned_count) / denominator) * 100,
    );
  }
  if (category === "BRAND_ONLY") {
    const denominator = row.positive_count + row.neutral_count + row.negative_count;
    if (denominator <= 0) return round(100 - row.mention_rate);
    return round(
      100 -
        ((row.positive_count + row.neutral_count * 0.5) / denominator) * 100,
    );
  }
  return round(100 - Math.max(row.mention_rate, row.recommendation_rate));
}

function confidenceFrom(candidate: Candidate): TopicOpportunityConfidence {
  const hint = (candidate.confidenceHint ?? "").toLowerCase();
  if (hint === "high" || hint === "충분") return "높음";
  if (hint === "medium") return "보통";
  if (hint === "low" || hint === "insufficient" || hint === "표본 부족") {
    return "낮음";
  }
  if (candidate.observations >= 8) return "높음";
  if (candidate.observations >= 3) return "보통";
  return "낮음";
}

function businessScore(weight: number | null): number {
  if (weight === 3) return 100;
  if (weight === 2) return 70;
  if (weight === 1) return 35;
  return 50;
}

function knowledgeSignals(
  text: string,
  knowledge: TopicKnowledge,
): {
  score: number;
  mustUse: string[];
  riskFlags: string[];
} {
  const normalized = normalizedText(text);
  const matchedProducts = knowledge.products.filter((product) => {
    const names = [product.name, product.category].map(normalizedText).filter(Boolean);
    return names.some((name) => name.length >= 2 && normalized.includes(name));
  });
  const asksForTrust = /인증|안전|신뢰|품질|효과|치료|의료|특허|검증/.test(normalized);
  const matchedFacts = asksForTrust
    ? [...knowledge.certifications, ...knowledge.awards].slice(0, 3)
    : [];
  const matchedMetrics = knowledge.metrics.filter((metric) =>
    tokens(metric.key).size > 0 &&
    Array.from(tokens(metric.key)).some((token) => normalized.includes(token)),
  );
  const mustUse = unique(
    [
      ...matchedProducts.map((product) => `제품: ${product.name}`),
      ...matchedFacts.map((fact) => `공식 근거: ${fact}`),
      ...(knowledge.confirmedFacts ?? []).slice(0, 3).map((fact) => `확인된 사실: ${fact}`),
      ...matchedMetrics.map((metric) => `검증 수치: ${metric.key} ${metric.value}`),
      knowledge.canonicalDefinition
        ? `브랜드 공식 정의: ${knowledge.canonicalDefinition}`
        : "",
    ],
    5,
  );

  let score = 20;
  if (knowledge.category || knowledge.canonicalDefinition) score += 20;
  if (knowledge.products.length > 0) score += 10;
  if (matchedProducts.length > 0) score += 20;
  score += Math.min(
    20,
    (matchedFacts.length + matchedMetrics.length + knowledge.approvedSourceCount +
      Math.min(3, knowledge.confirmedFacts?.length ?? 0)) * 5,
  );

  const riskFlags = knowledge.guardRules
    .filter((guard) => {
      const trigger = normalizedText(guard.trigger);
      return trigger.length >= 2 && normalized.includes(trigger);
    })
    .map((guard) => `${guard.severity === "block" ? "필수 검토" : "주의"}: ${guard.rule}`);
  if (
    riskFlags.length === 0 &&
    knowledge.guardRules.length > 0 &&
    /치료|완치|효능|의료기기|요실금/.test(normalized)
  ) {
    riskFlags.push("필수 검토: 의료·효능 표현은 KB의 허가 범위와 금지 규칙을 확인해야 합니다.");
  }

  return { score: round(score), mustUse, riskFlags };
}

function duplicateSignal(
  candidate: Candidate,
  existing: BuildTopicRecommendationsInput["existingContent"],
  brandName: string,
): { similarity: number; label: string; status: string; updatedAt: string } {
  let best = { similarity: 0, label: "", status: "", updatedAt: "" };
  for (const item of existing ?? []) {
    if (item.status === "cancelled") continue;
    const compared = Math.max(
      similarity(candidate.title, item.title, brandName),
      containmentSimilarity(candidate.title, item.title, brandName),
      similarity(candidate.primaryQuestion, item.topic, brandName),
      containmentSimilarity(candidate.primaryQuestion, item.topic, brandName),
    );
    if (compared > best.similarity) {
      best = {
        similarity: compared,
        label: item.title,
        status: item.status,
        updatedAt: item.updated_at,
      };
    }
  }
  return best;
}

function scoreCandidate(
  candidate: Candidate,
  input: BuildTopicRecommendationsInput,
): TopicRecommendation {
  const knowledge = {
    ...(input.knowledge ?? EMPTY_TOPIC_KNOWLEDGE),
    category:
      input.knowledge?.category || input.brandCategory || "",
  };
  const knowledgeResult = knowledgeSignals(
    `${candidate.title} ${candidate.primaryQuestion} ${candidate.targetTopic}`,
    knowledge,
  );
  const duplicate = duplicateSignal(candidate, input.existingContent, input.brandName);
  const confidence = confidenceFrom(candidate);
  const contentGap = round((1 - duplicate.similarity) * 100);
  const freshness =
    duplicate.similarity >= 0.55
      ? 25
      : duplicate.similarity >= 0.35
        ? 55
        : 85;
  let penalty = 0;
  if (duplicate.similarity >= 0.75) penalty += 38;
  else if (duplicate.similarity >= 0.5) penalty += 20;
  else if (duplicate.similarity >= 0.35) penalty += 8;
  if (confidence === "낮음") penalty += 6;
  if (candidate.dataWarnings.length > 0) penalty += 8;
  if (knowledgeResult.riskFlags.some((flag) => flag.startsWith("필수 검토"))) {
    penalty += 8;
  }

  const businessValue = businessScore(candidate.businessWeight);
  const weighted =
    candidate.gap * 0.25 +
    candidate.demand * 0.2 +
    knowledgeResult.score * 0.2 +
    businessValue * 0.15 +
    candidate.differentiation * 0.1 +
    contentGap * 0.05 +
    freshness * 0.05;
  const total = round(weighted - penalty);
  const score: TopicOpportunityScore = {
    gap: round(candidate.gap),
    demand: round(candidate.demand),
    evidenceReadiness: knowledgeResult.score,
    businessValue,
    differentiation: round(candidate.differentiation),
    contentGap,
    freshness,
    penalty,
    total,
  };

  const duplicateReason =
    duplicate.similarity >= 0.35
      ? `기존 '${duplicate.label}'과 주제 유사도 ${Math.round(duplicate.similarity * 100)}%`
      : "";
  const evidence = unique(
    [
      ...candidate.evidence,
      candidate.businessWeight
        ? `설정된 사업 중요도 ${candidate.businessWeight}/3`
        : "사업 중요도 미설정 — 중립값 적용",
      duplicateReason,
      ...candidate.dataWarnings,
    ],
    7,
  );
  const whyNow = unique(
    [
      ...candidate.whyNow,
      score.gap >= 70 ? "현재 AI 답변에서 자사 노출 격차가 큽니다." : "",
      score.evidenceReadiness >= 65
        ? "브랜드 KB에 콘텐츠를 뒷받침할 공식 근거가 준비되어 있습니다."
        : "발행 전에 브랜드 KB 근거를 보강해야 합니다.",
      duplicateReason,
    ],
    4,
  );
  const sections = unique(
    candidate.sections.length > 0 ? candidate.sections : defaultSections(candidate.route),
    6,
  );
  const mustUse = knowledgeResult.mustUse;
  const riskFlags = knowledgeResult.riskFlags;
  const goal = [
    candidate.intent,
    "",
    "[추천 근거]",
    ...whyNow.map((line) => `- ${line}`),
    "",
    "[관측 증거]",
    ...evidence.map((line) => `- ${line}`),
    "",
    "[반드시 포함할 근거]",
    ...(mustUse.length > 0
      ? mustUse.map((line) => `- ${line}`)
      : ["- 검증 가능한 자사 공식 제품·수치·출처를 먼저 확인"]),
    "",
    "[추천 목차]",
    ...sections.map((line) => `- ${line}`),
    "",
    `[성공 지표] ${candidate.successMetric}`,
    ...(riskFlags.length > 0
      ? ["", "[검토 주의]", ...riskFlags.map((line) => `- ${line}`)]
      : []),
  ]
    .join("\n")
    .slice(0, 2_000);

  return {
    stableId: `topic-v1-${stableHash(`${candidate.key}|${candidate.title}`)}`,
    title: candidate.title,
    primaryQuestion: candidate.primaryQuestion,
    intent: candidate.intent,
    goal,
    format: candidate.format,
    targetTopic: candidate.targetTopic,
    sections,
    distributeTo: unique(candidate.distributeTo, 5),
    route: ROUTE_LABEL[candidate.route],
    score,
    confidence,
    whyNow,
    evidence,
    mustUseEvidence: mustUse,
    riskFlags,
    successMetric: candidate.successMetric,
    sourceKinds: unique(candidate.sourceKinds),
    targetPrompts: candidate.targetPrompts.slice(0, 5),
    targetAxis: candidate.targetAxis ?? "",
    ...(candidate.measure && candidate.measure.total > 0
      ? { measure: candidate.measure }
      : {}),
  };
}

/**
 * intent_id 또는 prompt_id로 표기된 식별자(analysisIntentId 계열)를 실제
 * prompt_id 목록으로 되돌린다. 귀속 링크는 prompt_results 조회 축인
 * prompt_id 로만 저장되기 때문.
 */
function resolveTargetPrompts(
  ids: readonly string[],
  promptsByIntent: ReadonlyMap<string, ByPrompt[]>,
  byPromptId: ReadonlyMap<string, ByPrompt>,
  limit = 3,
): TopicTargetPrompt[] {
  const out: TopicTargetPrompt[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const direct = byPromptId.get(id);
    const rows = promptsByIntent.get(id) ?? (direct ? [direct] : []);
    for (const row of rows) {
      if (seen.has(row.prompt_id)) continue;
      seen.add(row.prompt_id);
      out.push({ prompt_id: row.prompt_id, intent_id: row.intent_id || "" });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

function promptCandidates(
  rows: ByPrompt[],
  brandName: string,
  allowComparisonTitles = true,
): Candidate[] {
  return rows.flatMap((row) => {
    const question = cleanQuestion(row.prompt_text);
    const gap = promptGap(row);
    const effective = Math.max(
      0,
      row.runs - row.clarification_count - row.off_topic_count,
    );
    if (!question || effective <= 0 || gap < 30) return [];
    const category = row.category_code.toUpperCase();
    const route: RouteKey =
      category === "H2H" || category === "COMP_ONLY" ? "recovery" : "authority";
    const topicLabel =
      SUBCATEGORY_LABELS[row.subcategory.toUpperCase()] ||
      row.subcategory ||
      "핵심 구매 질문";
    const target = row.target_competitor.trim();
    const resultLabel =
      category === "H2H"
        ? `승 ${row.wins} · 패 ${row.losses} · 무 ${row.draws}`
        : category === "COMP_ONLY"
          ? `대안 미노출 ${row.not_surfaced_count}/${effective}회`
          : `언급 ${row.mention_rate.toFixed(0)}% · 추천 ${row.recommendation_rate.toFixed(0)}%`;
    return [
      {
        key: `prompt:${row.intent_id || row.prompt_id}`,
        route,
        title: titleFromQuestion(
          question,
          brandName,
          allowComparisonTitles ? target : "",
        ),
        primaryQuestion: question,
        targetTopic: topicLabel,
        intent: `AI가 실제로 받은 '${question}' 질문에서 자사가 선택 근거와 함께 등장하도록 만듭니다.`,
        format: inferFormat(question, category),
        sections: defaultSections(route),
        distributeTo: ["자사 매거진/블로그", "관련 PDP FAQ"],
        gap,
        demand: demandFrom(effective, row.source_volume, row.is_longtail),
        differentiation:
          target || category === "H2H" || category === "COMP_ONLY" ? 90 : 60,
        businessWeight: null,
        observations: effective,
        evidence: [
          `실제 질문: ${question}`,
          `${category} 유효 응답 ${effective}건 · ${resultLabel}`,
          row.intent_source ? `질문 출처 ${row.intent_source}` : "",
        ],
        whyNow: [
          category === "H2H" || category === "COMP_ONLY"
            ? `${target || "경쟁사"}가 포함된 구매 질문에서 자사 선택 근거가 약합니다.`
            : `'${topicLabel}' 질문군의 자사 언급·추천 여지가 큽니다.`,
        ],
        successMetric:
          category === "H2H"
            ? "다음 감사에서 해당 직접 비교 질문의 승률 상승"
            : category === "COMP_ONLY"
              ? "다음 감사에서 해당 경쟁사 대안 질문의 자사 소환 발생"
              : "다음 감사에서 해당 질문군의 자사 언급률·추천률 상승",
        sourceKinds: ["AI 질문 성과"],
        dataWarnings: [],
        targetPrompts: [
          { prompt_id: row.prompt_id, intent_id: row.intent_id || "" },
        ],
        targetAxis: (row.value_axis ?? "").trim(),
        measure: promptMeasure(row, effective),
      },
    ];
  });
}

function promptMeasure(row: ByPrompt, effective: number): TopicMeasure | undefined {
  const category = row.category_code.toUpperCase();
  // H2H·COMP_ONLY·BRAND_ONLY 는 자기 유형의 지표가 격차의 이유다. '정보 부족'은
  // 일반(NEUTRAL) 질문이거나, 유형 지표의 분모가 없을 때만 대신 쓴다.
  if (category === "H2H") {
    const total = row.wins + row.losses + row.draws;
    if (total > 0) return { kind: "h2h", hits: row.wins, total };
  } else if (category === "COMP_ONLY") {
    const total =
      row.surfaced_count + row.co_mentioned_count + row.not_surfaced_count;
    if (total > 0) {
      return {
        kind: "comp_surface",
        hits: row.surfaced_count + row.co_mentioned_count,
        total,
      };
    }
  } else if (category === "BRAND_ONLY") {
    const total = row.positive_count + row.neutral_count + row.negative_count;
    if (total > 0) return { kind: "brand_positive", hits: row.positive_count, total };
  }
  const insufficient = row.insufficient_info_count;
  if (effective > 0 && insufficient / effective >= 0.3) {
    return { kind: "insufficient", hits: Math.min(insufficient, effective), total: effective };
  }
  if (category === "H2H" || category === "COMP_ONLY" || category === "BRAND_ONLY") {
    return undefined;
  }
  return effective > 0
    ? { kind: "mention", hits: Math.min(row.mention_count, effective), total: effective }
    : undefined;
}

function citationCandidates(
  summary: CitationSummary | null | undefined,
  brandName: string,
): Candidate[] {
  if (!summary) return [];
  const topicByLabel = new Map(summary.topics.map((topic) => [topic.label, topic]));
  return summary.actionPlan.contentBriefs.map((brief, index) => {
    const topic = topicByLabel.get(brief.targetTopic);
    const promptExamples = summary.actionPlan.usageExamples
      .map((example) => example.promptText)
      .filter(Boolean);
    const primaryQuestion =
      promptExamples[index] || `${brief.targetTopic}에서 무엇을 확인해야 하나요`;
    const title = /일반 정보|질문 대응/.test(brief.title)
      ? titleFromQuestion(primaryQuestion, brandName)
      : brief.title;
    const patternEvidence = [
      `인용 주제 '${brief.targetTopic}' ${topic?.count ?? 0}건`,
      `현재 자사 인용 점유 ${summary.ownedShare.toFixed(0)}% · 경쟁사 공식 출처 ${summary.competitorShare.toFixed(0)}%`,
      topic?.topDomains.length
        ? `반복 인용 도메인 ${topic.topDomains
            .slice(0, 3)
            .map((row) => `${row.domain} ${row.count}건`)
            .join(", ")}`
        : "",
      promptExamples[index] ? `관측 질문: ${promptExamples[index]}` : "",
    ];
    return {
      key: `citation:${brief.targetTopic}`,
      route: "authority",
      title,
      primaryQuestion,
      targetTopic: brief.targetTopic,
      intent: brief.intent,
      format: brief.format,
      sections: brief.sections,
      distributeTo: brief.distributeTo,
      gap: round(100 - summary.ownedShare * 0.7 + summary.competitorShare * 0.3),
      demand: round(30 + Math.min(70, (topic?.pct ?? 0) * 2)),
      differentiation: summary.competitorShare > 0 ? 75 : 55,
      businessWeight: null,
      observations: topic?.count ?? 0,
      confidenceHint: (topic?.count ?? 0) >= 8 ? "medium" : undefined,
      evidence: patternEvidence,
      whyNow: [
        `'${brief.targetTopic}'이 실제 AI 인용에서 반복되는 주제입니다.`,
        `${brief.sourcePattern} 형식이 현재 인용 패턴과 맞습니다.`,
      ],
      successMetric: `다음 감사에서 '${brief.targetTopic}' 질문의 자사 인용 발생 또는 인용 점유 상승`,
      // measure 없음: 인용 요약(brief)은 주제 단위 건수·점유율만 있고 '우리 병원이
      // 몇 회 중 몇 회'인지 분모가 없다. 분모 없는 수치는 근거로 쓰지 않으므로
      // 월간 주제로 선정되지 않는다.
      sourceKinds: ["인용 패턴"],
      dataWarnings: [],
      targetPrompts: [],
    };
  });
}

function opportunityCandidates(
  data: ContentOpportunityData | null | undefined,
  byPrompt: ByPrompt[],
  brandName: string,
  allowComparisonTitles = true,
): Candidate[] {
  if (!data) return [];
  const byIntent = new Map<string, ByPrompt>();
  const bySubcategory = new Map<string, ByPrompt>();
  const promptsByIntent = new Map<string, ByPrompt[]>();
  const byPromptId = new Map<string, ByPrompt>();
  for (const row of byPrompt) {
    if (row.intent_id) {
      byIntent.set(row.intent_id, row);
      const group = promptsByIntent.get(row.intent_id) ?? [];
      group.push(row);
      promptsByIntent.set(row.intent_id, group);
    }
    if (row.prompt_id) byPromptId.set(row.prompt_id, row);
    if (row.subcategory && !bySubcategory.has(row.subcategory.toUpperCase())) {
      bySubcategory.set(row.subcategory.toUpperCase(), row);
    }
  }

  const candidates: Candidate[] = [];
  for (const artifact of data.opportunityArtifacts) {
    if (!["critical_gap", "opportunity", "reinforce"].includes(artifact.gap_band)) {
      continue;
    }
    const representative = bySubcategory.get(artifact.subcategory.toUpperCase());
    const question =
      cleanQuestion(representative?.prompt_text ?? "") ||
      `${artifact.subcategory_label || artifact.subcategory}에서 어떤 기준으로 선택해야 하나요`;
    candidates.push({
      key: `opportunity:${artifact.subcategory}`,
      route: "authority",
      title: titleFromQuestion(question, brandName),
      primaryQuestion: question,
      targetTopic:
        artifact.subcategory_label ||
        SUBCATEGORY_LABELS[artifact.subcategory.toUpperCase()] ||
        artifact.subcategory,
      intent: artifact.action_hint || "성과 격차가 큰 질문군의 공식 선택 근거를 만듭니다.",
      format: inferFormat(question, representative?.category_code),
      sections: defaultSections("authority"),
      distributeTo: ["자사 매거진/블로그", "관련 PDP FAQ"],
      gap: round(100 - artifact.visibility),
      demand: demandFrom(
        Math.max(artifact.effective_n, artifact.valid_calls),
        representative?.source_volume ?? null,
        representative?.is_longtail ?? false,
      ),
      differentiation: artifact.gap_band === "critical_gap" ? 80 : 65,
      businessWeight: artifact.business_weight,
      observations: artifact.valid_calls,
      confidenceHint: artifact.confidence,
      evidence: [
        `${artifact.subcategory_label || artifact.subcategory} 가시성 ${artifact.visibility.toFixed(0)}%`,
        `유효 호출 ${artifact.valid_calls}건 · 독립 질문 ${artifact.effective_n}개`,
        artifact.priority !== "미확정" ? `파이프라인 우선순위 ${artifact.priority}` : "",
      ],
      whyNow: [
        artifact.opportunity_band
          ? `파이프라인이 이 질문군을 '${artifact.opportunity_band}'로 판정했습니다.`
          : "",
      ],
      successMetric: "다음 감사에서 해당 질문군 가시성 상승 및 격차 등급 개선",
      sourceKinds: ["기회 산출물"],
      dataWarnings: artifact.data_quality_warning
        ? [artifact.data_quality_warning]
        : [],
      targetPrompts: representative
        ? [
            {
              prompt_id: representative.prompt_id,
              intent_id: representative.intent_id || "",
            },
          ]
        : [],
      measure:
        artifact.valid_calls > 0
          ? {
              kind: "visibility",
              hits: Math.round((artifact.visibility / 100) * artifact.valid_calls),
              total: artifact.valid_calls,
              percent: Math.round(artifact.visibility),
            }
          : undefined,
    });
  }

  for (const row of data.coverage) {
    const owned = row.cells.find((cell) => cell.entityKind === "owned");
    const competitors = row.cells.filter((cell) => cell.entityKind === "competitor");
    const competitor = competitors.sort((a, b) => b.numerator - a.numerator)[0];
    if (!owned || owned.numerator > 0 || !competitor || competitor.numerator <= 0) continue;
    const representative = byIntent.get(row.analysisIntentId);
    const question =
      cleanQuestion(representative?.prompt_text ?? "") ||
      `${row.subcategory} 질문에서 자사와 ${competitor.entityLabel}의 차이는 무엇인가요`;
    candidates.push({
      key: `coverage:${row.analysisIntentId}:${row.sourceTypeKey}`,
      route: "recovery",
      title: titleFromQuestion(
        question,
        brandName,
        allowComparisonTitles ? competitor.entityLabel : "",
      ),
      primaryQuestion: question,
      targetTopic:
        SUBCATEGORY_LABELS[row.subcategory.toUpperCase()] ||
        row.subcategory ||
        row.analysisIntentId,
      intent: `${competitor.entityLabel} 인용은 있지만 자사 인용은 없는 질문에 공식 비교 근거를 제공합니다.`,
      format: "비교 가이드",
      sections: defaultSections("recovery"),
      distributeTo: ["자사 비교/대안 허브", "관련 PDP FAQ"],
      gap: round(70 + (competitor.numerator / Math.max(1, row.observedCalls)) * 30),
      demand: demandFrom(row.observedCalls, representative?.source_volume ?? null),
      differentiation: 95,
      businessWeight: null,
      observations: row.observedCalls,
      confidenceHint: row.sampleLabel,
      evidence: [
        `${row.sourceTypeLabel} 인용 기준 자사 ${owned.numerator}/${owned.denominator}회`,
        `${competitor.entityLabel} ${competitor.numerator}/${competitor.denominator}회`,
        `관측 호출 ${row.observedCalls}건${row.excludedCalls ? ` · 미관측 제외 ${row.excludedCalls}건` : ""}`,
      ],
      whyNow: [
        `${competitor.entityLabel}가 근거를 차지한 질문에서 자사 인용이 0건입니다.`,
      ],
      successMetric: `다음 감사에서 해당 질문의 자사 인용 발생 및 ${competitor.entityLabel} 단독 인용 감소`,
      sourceKinds: ["경쟁사 인용 격차"],
      dataWarnings:
        row.legacyUnknownRows > 0
          ? [`legacy_unknown 인용 ${row.legacyUnknownRows}건은 근거에서 제외됨`]
          : [],
      targetPrompts: resolveTargetPrompts(
        [row.analysisIntentId],
        promptsByIntent,
        byPromptId,
      ),
      measure: { kind: "citation", hits: owned.numerator, total: competitor.numerator },
    });
  }

  const fanout = new Map<
    string,
    {
      query: string;
      count: number;
      observations: number;
      engines: string[];
      confidence: string;
      intentIds: string[];
    }
  >();
  for (const row of data.fanoutPromptArtifacts) {
    const key = normalizedText(row.fanout_query);
    if (!key) continue;
    fanout.set(key, {
      query: row.fanout_query,
      count: row.count,
      observations: row.count,
      engines: [],
      confidence: "",
      intentIds: [],
    });
  }
  for (const row of data.emptyKeywords) {
    const key = normalizedText(row.normalizedQuery);
    const current = fanout.get(key);
    fanout.set(key, {
      query: row.displayQuery,
      count: Math.max(current?.count ?? 0, row.occurrenceCalls),
      observations: row.citationObservableCalls,
      engines: row.engines,
      confidence: row.sampleLabel,
      intentIds: row.analysisIntentIds,
    });
  }
  for (const [key, row] of fanout) {
    const question = cleanQuestion(row.query);
    if (!question) continue;
    candidates.push({
      key: `fanout:${key}`,
      route: "expansion",
      title: titleFromQuestion(question, brandName),
      primaryQuestion: question,
      targetTopic: question,
      intent: `AI가 원 질문을 확장해 실제로 탐색한 '${question}'에 자사 공식 답변을 만듭니다.`,
      format: inferFormat(question),
      sections: defaultSections("expansion"),
      distributeTo: ["자사 매거진/블로그", "FAQ 허브"],
      gap: 100,
      demand: demandFrom(Math.max(row.count, row.observations), null, true),
      differentiation: 70,
      businessWeight: null,
      observations: row.observations,
      confidenceHint: row.confidence,
      evidence: [
        `실제 팬아웃 질문 '${question}' ${row.count}회`,
        row.observations
          ? `인용 관측 가능 호출 ${row.observations}건에서 자사 인용 0건`
          : "",
        row.engines.length ? `관측 엔진 ${row.engines.join(", ")}` : "",
      ],
      whyNow: ["AI가 연관 탐색까지 했지만 자사 근거로 연결되지 않은 롱테일입니다."],
      successMetric: "다음 감사에서 해당 팬아웃 질문의 자사 인용 발생",
      sourceKinds: ["팬아웃 질문", "자사 인용 공백"],
      dataWarnings: [],
      targetPrompts: resolveTargetPrompts(
        row.intentIds,
        promptsByIntent,
        byPromptId,
      ),
      measure:
        row.observations > 0
          ? { kind: "fanout", hits: 0, total: row.observations }
          : undefined,
    });
  }
  return candidates;
}

function applyRelatedBusinessWeights(
  candidates: Candidate[],
  data: ContentOpportunityData | null | undefined,
): Candidate[] {
  if (!data) return candidates;
  const weights = data.opportunityArtifacts
    .filter((row) => row.business_weight !== null)
    .map((row) => ({
      label: `${row.subcategory} ${row.subcategory_label}`,
      weight: row.business_weight,
    }));
  return candidates.map((candidate) => {
    if (candidate.businessWeight !== null) return candidate;
    const related = weights.find(
      (row) =>
        similarity(
          `${candidate.targetTopic} ${candidate.primaryQuestion}`,
          row.label,
        ) >= 0.25,
    );
    return related ? { ...candidate, businessWeight: related.weight } : candidate;
  });
}

function selectPortfolio(
  recommendations: TopicRecommendation[],
  maxResults: number,
  brandName: string,
): TopicRecommendation[] {
  const sorted = [...recommendations].sort(
    (a, b) =>
      b.score.total - a.score.total ||
      b.score.gap - a.score.gap ||
      a.stableId.localeCompare(b.stableId),
  );
  const selected: TopicRecommendation[] = [];
  const routeOrder: TopicOpportunityRoute[] = [
    "경쟁 회수",
    "공식 근거",
    "롱테일 확장",
  ];

  const canSelect = (candidate: TopicRecommendation) =>
    candidate.score.total >= 35 &&
    selected.every(
      (picked) =>
        similarity(
          `${candidate.title} ${candidate.primaryQuestion}`,
          `${picked.title} ${picked.primaryQuestion}`,
          brandName,
        ) < 0.72,
    );

  for (const route of routeOrder) {
    const candidate = sorted.find(
      (item) =>
        item.route === route &&
        !selected.includes(item) &&
        item.score.total >= 45 &&
        canSelect(item),
    );
    if (candidate) selected.push(candidate);
    if (selected.length >= maxResults) return selected;
  }

  while (selected.length < maxResults) {
    const candidate = sorted
      .filter((item) => !selected.includes(item) && canSelect(item))
      .map((item) => {
        const similarityPenalty = Math.max(
          0,
          ...selected.map((picked) =>
            similarity(
              `${item.title} ${item.primaryQuestion}`,
              `${picked.title} ${picked.primaryQuestion}`,
              brandName,
            ),
          ),
        );
        return { item, adjusted: item.score.total - similarityPenalty * 25 };
      })
      .sort(
        (a, b) =>
          b.adjusted - a.adjusted ||
          b.item.score.total - a.item.score.total,
      )[0]?.item;
    if (!candidate) break;
    selected.push(candidate);
  }
  return selected;
}

/**
 * Explainable, deterministic topic prioritization.
 *
 * The published audit remains immutable. This function only combines its
 * question/citation/opportunity signals with mutable publication history and
 * the current KB to produce content-workspace recommendations.
 */
export function buildTopicRecommendations(
  input: BuildTopicRecommendationsInput,
): TopicRecommendation[] {
  const candidates = applyRelatedBusinessWeights(
    [
      ...promptCandidates(
        input.byPrompt,
        input.brandName,
        input.allowComparisonTitles ?? true,
      ),
      ...citationCandidates(input.citationSummary, input.brandName),
      ...opportunityCandidates(
        input.opportunityData,
        input.byPrompt,
        input.brandName,
        input.allowComparisonTitles ?? true,
      ),
    ],
    input.opportunityData,
  );
  const scored = candidates.map((candidate) => scoreCandidate(candidate, input));

  // 가치 축 열세 근거 — NEUTRAL 추천률이 낮은 축을 공략하는 추천에 이유를 붙인다.
  // 점수 계산은 건드리지 않는다(결정론 유지) — 설명(whyNow)만 강화.
  const axisTallies = new Map<string, { count: number; denom: number }>();
  for (const row of input.byPrompt) {
    const axisId = (row.value_axis ?? "").trim();
    if (!axisId || row.category_code.toUpperCase() !== "NEUTRAL") continue;
    const tally = axisTallies.get(axisId) ?? { count: 0, denom: 0 };
    tally.count += row.recommendation_count;
    tally.denom += row.runs;
    axisTallies.set(axisId, tally);
  }
  for (const recommendation of scored) {
    const tally = recommendation.targetAxis
      ? axisTallies.get(recommendation.targetAxis)
      : undefined;
    if (!tally || tally.denom < 8) continue;
    if (tally.count / tally.denom < 0.1) {
      const label =
        input.valueAxisLabels?.[recommendation.targetAxis] ??
        recommendation.targetAxis;
      recommendation.whyNow.unshift(
        `'${label}' 가치 축이 AI 답변에서 열세입니다 (중립 추천 ${tally.count}/${tally.denom}회).`,
      );
    }
  }

  return selectPortfolio(
    scored,
    Math.max(1, Math.min(40, input.maxResults ?? 3)),
    input.brandName,
  );
}

export function topicKnowledgeFromContentContext(context: string): TopicKnowledge {
  try {
    const parsed = JSON.parse(context) as {
      brand?: {
        category?: unknown;
        canonical_definition?: { statement?: unknown };
      };
      products?: Array<{ name?: unknown; category?: unknown }>;
      certifications?: Array<{ name?: unknown }>;
      awards?: Array<{ name?: unknown }>;
      metrics?: Array<{ key?: unknown; value?: unknown }>;
      guard_rules?: Array<{
        trigger?: unknown;
        rule?: unknown;
        severity?: unknown;
      }>;
      approved_sources?: unknown[];
      factbook?: {
        status?: unknown;
        products?: unknown[];
        certifications?: unknown[];
        claims?: unknown[];
      };
    };
    // 고객이 확인한 팩트북도 근거다. 온보딩만 거친 병원은 KB 표가 비어 있어 이것이 유일한 사실 출처다.
    // 질문 말투와 상관없이 쓴다(제품·인증과 달리 질문에 키워드가 있어야 하는 사실이 아니다).
    const factbook = parsed.factbook?.status === "confirmed" ? parsed.factbook : null;
    const factbookFacts = [
      ...(factbook?.certifications ?? []),
      ...(factbook?.claims ?? []),
      ...(factbook?.products ?? []),
    ].filter((fact): fact is string => typeof fact === "string");
    return {
      category: String(parsed.brand?.category ?? "").trim(),
      canonicalDefinition: String(
        parsed.brand?.canonical_definition?.statement ?? "",
      ).trim(),
      products: (parsed.products ?? [])
        .map((product) => ({
          name: String(product.name ?? "").trim(),
          category: String(product.category ?? "").trim(),
        }))
        .filter((product) => product.name),
      certifications: unique(
        (parsed.certifications ?? []).map((fact) => String(fact.name ?? "")),
      ),
      confirmedFacts: unique(factbookFacts),
      awards: unique(
        (parsed.awards ?? []).map((fact) => String(fact.name ?? "")),
      ),
      metrics: (parsed.metrics ?? [])
        .map((metric) => ({
          key: String(metric.key ?? "").trim(),
          value: String(metric.value ?? "").trim(),
        }))
        .filter((metric) => metric.key && metric.value),
      guardRules: (parsed.guard_rules ?? [])
        .map((guard) => ({
          trigger: String(guard.trigger ?? "").trim(),
          rule: String(guard.rule ?? "").trim(),
          severity: guard.severity === "block" ? ("block" as const) : ("warn" as const),
        }))
        .filter((guard) => guard.trigger && guard.rule),
      approvedSourceCount: Array.isArray(parsed.approved_sources)
        ? parsed.approved_sources.length
        : 0,
    };
  } catch {
    return EMPTY_TOPIC_KNOWLEDGE;
  }
}

/**
 * 강점 후보 — '이미 추천·언급되는 질문'을 추천 구조로 만든다. 부족 후보와 달리
 * gap 필터를 거치지 않는다. 대상 행의 선별(강한 축·추천률)은 호출부 책임이다.
 * 점수 계산은 부족 후보와 같은 scoreCandidate 를 쓴다(결정론).
 */
export function buildStrengthRecommendations(
  input: BuildTopicRecommendationsInput,
): TopicRecommendation[] {
  const candidates: Candidate[] = [];
  for (const row of input.byPrompt) {
    const question = cleanQuestion(row.prompt_text);
    const effective = Math.max(
      0,
      row.runs - row.clarification_count - row.off_topic_count,
    );
    if (!question || effective <= 0) continue;
    const topicLabel =
      SUBCATEGORY_LABELS[row.subcategory.toUpperCase()] ||
      row.subcategory ||
      "핵심 질문";
    candidates.push({
      key: `strength:${row.intent_id || row.prompt_id}`,
      route: "authority",
      title: titleFromQuestion(question, input.brandName),
      primaryQuestion: question,
      targetTopic: topicLabel,
      intent: `AI가 이미 추천하는 '${question}' 질문의 공식 근거를 더 쌓아 추천을 굳힙니다.`,
      format: inferFormat(question, row.category_code),
      sections: defaultSections("authority"),
      distributeTo: ["자사 매거진/블로그", "관련 FAQ"],
      gap: promptGap(row),
      demand: demandFrom(effective, row.source_volume, row.is_longtail),
      differentiation: 60,
      businessWeight: null,
      observations: effective,
      evidence: [
        `실제 질문: ${question}`,
        `유효 응답 ${effective}건 · 추천 ${row.recommendation_count}건 · 언급 ${row.mention_count}건`,
      ],
      whyNow: ["이미 추천되는 질문이라 공식 근거를 더하면 추천이 굳어집니다."],
      successMetric: "다음 감사에서 해당 질문의 추천률 유지·상승",
      sourceKinds: ["AI 질문 성과"],
      dataWarnings: [],
      targetPrompts: [{ prompt_id: row.prompt_id, intent_id: row.intent_id || "" }],
      targetAxis: (row.value_axis ?? "").trim(),
      measure: {
        kind: "recommend",
        hits: Math.min(row.recommendation_count, effective),
        total: effective,
      },
    });
  }
  return candidates
    .map((candidate) => scoreCandidate(candidate, input))
    .sort((a, b) => a.stableId.localeCompare(b.stableId));
}
