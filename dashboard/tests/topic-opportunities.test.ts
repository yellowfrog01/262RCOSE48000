import assert from "node:assert/strict";
import test from "node:test";
import type { ContentOpportunityData } from "../lib/content/opportunities";
import {
  buildTopicRecommendations,
  topicKnowledgeFromContentContext,
  type TopicKnowledge,
} from "../lib/content/topic-opportunities";
import {
  ByPromptSchema,
  OpportunityArtifactSchema,
  type ByPrompt,
} from "../types";

function prompt(input: Partial<Record<string, unknown>> = {}): ByPrompt {
  return ByPromptSchema.parse({
    prompt_id: "NEUTRAL-001",
    intent_id: "intent-trust",
    category_code: "NEUTRAL",
    category: "중립",
    subcategory: "TRUST",
    runs: 10,
    mention_rate: 20,
    recommendation_rate: 10,
    positive_count: 0,
    neutral_count: 0,
    negative_count: 0,
    wins: 0,
    losses: 0,
    draws: 0,
    surfaced_count: 0,
    co_mentioned_count: 0,
    not_surfaced_count: 0,
    prompt_text: "케겔 운동기구를 고를 때 안전성을 어떻게 확인하나요?",
    ...input,
  });
}

function opportunityData(
  input: Partial<ContentOpportunityData> = {},
): ContentOpportunityData {
  return {
    coverage: [],
    emptyKeywords: [],
    opportunityArtifacts: [],
    ownedCitationGapArtifacts: [],
    fanoutPromptArtifacts: [],
    citationPagesAvailable: true,
    originalQueryRowsExcluded: 0,
    unassignedCompetitorCitations: 0,
    coverageObservedCalls: 0,
    coverageExcludedCalls: 0,
    ...input,
  };
}

const knowledge: TopicKnowledge = {
  category: "EMS 케겔 운동기구",
  canonicalDefinition: "예시병원는 비침습 EMS 운동 보조 기구입니다.",
  products: [
    { name: "예시병원 케겔 힙머신", category: "EMS 운동기구" },
  ],
  certifications: ["KC 필증"],
  awards: [],
  metrics: [{ key: "device_model_count", value: "4종" }],
  guardRules: [
    {
      trigger: "케겔 힙머신",
      rule: "치료·완치 표현 금지. 운동 보조 기구로만 표현",
      severity: "block",
    },
  ],
  approvedSourceCount: 1,
};

test("topic portfolio combines recovery, authority, and fanout expansion signals", () => {
  const h2h = prompt({
    prompt_id: "H2H-001",
    intent_id: "intent-h2h",
    category_code: "H2H",
    category: "직접 비교",
    subcategory: "DEC",
    target_competitor: "이지케이",
    wins: 1,
    losses: 8,
    draws: 1,
    prompt_text: "예시병원와 이지케이 중 집에서 쓰기 좋은 제품은?",
  });
  const trust = prompt();
  const data = opportunityData({
    opportunityArtifacts: [
      OpportunityArtifactSchema.parse({
        subcategory: "TRUST",
        subcategory_label: "신뢰성·실패회피",
        valid_calls: 10,
        effective_n: 10,
        visibility: 20,
        gap_band: "critical_gap",
        confidence: "high",
        business_weight: 3,
        priority: "최우선",
        opportunity_band: "개선필요",
        action_hint: "안전성과 공식 근거를 우선 보강",
      }),
    ],
    emptyKeywords: [
      {
        id: "케겔 힙머신 치료 효과",
        normalizedQuery: "케겔 힙머신 치료 효과",
        displayQuery: "케겔 힙머신 치료 효과",
        occurrenceCalls: 8,
        citationObservableCalls: 8,
        excludedCitationCalls: 0,
        ownedCitationCalls: 0,
        engines: ["openai", "gemini"],
        engineCoverage: [
          { engine: "openai", occurrenceCalls: 4, citationObservableCalls: 4 },
          { engine: "gemini", occurrenceCalls: 4, citationObservableCalls: 4 },
        ],
        analysisIntentIds: ["intent-safety"],
        sampleLabel: "충분",
        callKeys: Array.from({ length: 8 }, (_, index) => `call-${index}`),
      },
    ],
  });

  const recommendations = buildTopicRecommendations({
    brandName: "예시병원",
    brandCategory: "EMS 케겔 운동기구",
    byPrompt: [h2h, trust],
    opportunityData: data,
    knowledge,
    maxResults: 3,
  });

  assert.equal(recommendations.length, 3);
  assert.deepEqual(
    new Set(recommendations.map((item) => item.route)),
    new Set(["경쟁 회수", "공식 근거", "롱테일 확장"]),
  );
  assert.ok(recommendations.every((item) => item.score.total >= 35));
  assert.ok(recommendations.every((item) => item.evidence.length > 0));
  assert.ok(recommendations.every((item) => item.goal.includes("[성공 지표]")));
  const risky = recommendations.find((item) => item.primaryQuestion.includes("치료 효과"));
  assert.ok(risky);
  assert.match(risky.goal, /치료·완치 표현 금지/);
  assert.equal(risky.riskFlags.length, 1);
});

test("explicit business weights change otherwise equal topic priority", () => {
  const price = prompt({
    prompt_id: "NEUTRAL-PRC",
    intent_id: "intent-price",
    subcategory: "PRC",
    prompt_text: "케겔 운동기구 가격대별 선택 기준은?",
  });
  const use = prompt({
    prompt_id: "NEUTRAL-USE",
    intent_id: "intent-use",
    subcategory: "USE",
    prompt_text: "집에서 케겔 운동기구를 사용하는 방법은?",
  });
  const data = opportunityData({
    opportunityArtifacts: [
      OpportunityArtifactSchema.parse({
        subcategory: "PRC",
        subcategory_label: "가격·가성비",
        valid_calls: 10,
        effective_n: 10,
        visibility: 20,
        gap_band: "critical_gap",
        confidence: "high",
        business_weight: 3,
        priority: "최우선",
      }),
      OpportunityArtifactSchema.parse({
        subcategory: "USE",
        subcategory_label: "사용 상황",
        valid_calls: 10,
        effective_n: 10,
        visibility: 20,
        gap_band: "critical_gap",
        confidence: "high",
        business_weight: 1,
        priority: "중간",
      }),
    ],
  });

  const recommendations = buildTopicRecommendations({
    brandName: "예시병원",
    byPrompt: [price, use],
    opportunityData: data,
    knowledge,
    maxResults: 6,
  });
  const priceTopic = recommendations.find((item) =>
    item.primaryQuestion.includes("가격대별"),
  );
  const useTopic = recommendations.find((item) =>
    item.primaryQuestion.includes("사용하는 방법"),
  );

  assert.ok(priceTopic);
  assert.ok(useTopic);
  assert.ok(priceTopic.score.businessValue > useTopic.score.businessValue);
  assert.ok(priceTopic.score.total > useTopic.score.total);
});

test("recent overlapping content is penalized so a new question wins", () => {
  const duplicate = prompt({
    prompt_id: "NEUTRAL-DUP",
    intent_id: "intent-duplicate",
    subcategory: "PRC",
    prompt_text: "케겔 운동기구 가격대별 선택 기준은?",
  });
  const novel = prompt({
    prompt_id: "NEUTRAL-NEW",
    intent_id: "intent-new",
    subcategory: "SYM",
    prompt_text: "출산 후 케겔 운동기구를 처음 고를 때 확인할 점은?",
  });
  const recommendations = buildTopicRecommendations({
    brandName: "예시병원",
    byPrompt: [duplicate, novel],
    knowledge,
    existingContent: [
      {
        title: "예시병원 케겔 운동기구 가격대별 선택 기준 — 예산과 기능을 함께 보는 법",
        topic: "케겔 운동기구 가격대별 선택 기준은?",
        status: "published",
        updated_at: "2026-07-20T00:00:00Z",
      },
    ],
    maxResults: 1,
  });

  assert.equal(recommendations.length, 1);
  assert.match(recommendations[0].primaryQuestion, /출산 후/);
  assert.equal(recommendations[0].score.penalty, 0);
});

test("content knowledge context exposes evidence and claim guardrails", () => {
  const parsed = topicKnowledgeFromContentContext(
    JSON.stringify({
      brand: {
        category: "EMS 운동기구",
        canonical_definition: { statement: "공식 정의" },
      },
      products: [{ name: "케겔 힙머신", category: "운동 보조" }],
      certifications: [{ name: "KC 필증" }],
      awards: [{ name: "서울어워드" }],
      metrics: [{ key: "model_count", value: "4종" }],
      guard_rules: [
        {
          trigger: "케겔 힙머신",
          rule: "치료 표현 금지",
          severity: "block",
        },
      ],
      approved_sources: [{ url: "https://example.com" }],
    }),
  );

  assert.equal(parsed.category, "EMS 운동기구");
  assert.equal(parsed.products[0].name, "케겔 힙머신");
  assert.deepEqual(parsed.certifications, ["KC 필증"]);
  assert.equal(parsed.guardRules[0].severity, "block");
  assert.equal(parsed.approvedSourceCount, 1);
});

test("confirmed factbook facts become usable evidence regardless of question wording", () => {
  const facts = topicKnowledgeFromContentContext(
    JSON.stringify({
      brand: { category: "내과" },
      factbook: { status: "confirmed", claims: ["주말 진료"], certifications: ["내과 전문의"], products: [] },
    }),
  );
  assert.deepEqual(facts.confirmedFacts, ["내과 전문의", "주말 진료"]);
  const unconfirmed = topicKnowledgeFromContentContext(
    JSON.stringify({ brand: {}, factbook: { status: "unconfirmed_or_missing", claims: ["주말 진료"] } }),
  );
  assert.deepEqual(unconfirmed.confirmedFacts, []);
});
