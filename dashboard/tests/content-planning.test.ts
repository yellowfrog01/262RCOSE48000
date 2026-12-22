import assert from "node:assert/strict";
import test from "node:test";
import {
  planContentStrategy,
  type ContentPlanningInput,
} from "../lib/content/planning";

function input(
  overrides: Partial<ContentPlanningInput> = {},
): ContentPlanningInput {
  return {
    targetAxis: {
      id: "axis-safe-use",
      label: "안전한 사용",
      kind: "universal",
    },
    targetQuestions: [
      {
        id: "NEUTRAL-001",
        text: "처음 사용하는 사람이 알아야 할 기준은 무엇인가요?",
        categoryCode: "NEUTRAL",
      },
    ],
    evidence: {
      approvedCaseCount: 0,
      relevantFactCount: 3,
      factbookConfirmed: true,
    },
    ...overrides,
  };
}

test("H2H and COMP_ONLY categories hard-gate comparison over every soft signal", () => {
  for (const categoryCode of ["H2H", "COMP_ONLY"] as const) {
    const result = planContentStrategy(
      input({
        targetQuestions: [
          {
            id: `${categoryCode}-001`,
            text: "두 제품을 세척하고 보관하는 사용법은?",
            categoryCode,
            targetCompetitor: "비교 브랜드",
          },
        ],
        evidence: {
          approvedCaseCount: 4,
          relevantFactCount: 5,
          factbookConfirmed: true,
        },
      }),
    );

    assert.equal(result.selectedType, "comparison");
    assert.equal(result.searchIntent.task, "compare");
    assert.equal(
      result.searchIntent.entityScope,
      categoryCode === "H2H" ? "head_to_head" : "competitor",
    );
    assert.equal(result.typeScores.comparison, 100);
    assert.equal(result.outlineArchetype, "criteria_led_comparison");
  }
});

test("an explicit comparison question hard-gates comparison without a comparison category", () => {
  const result = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "NEUTRAL-COMPARE",
          text: "A 제품과 B 제품의 차이점은 무엇인가요?",
          categoryCode: "NEUTRAL",
        },
      ],
    }),
  );

  assert.equal(result.selectedType, "comparison");
  assert.equal(result.searchIntent.task, "compare");
  assert.deepEqual(
    [
      result.productPolicy.recommendedMinPercent,
      result.productPolicy.targetPercent,
      result.productPolicy.maxPercent,
    ],
    [0, 10, 15],
  );
});

test("targetCompetitor metadata alone does not force a comparison", () => {
  const result = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "NEUTRAL-WITH-METADATA",
          text: "제품 세척 방법을 알려주세요.",
          categoryCode: "NEUTRAL",
          targetCompetitor: "비교 브랜드",
        },
      ],
    }),
  );

  assert.equal(result.selectedType, "care");
  assert.equal(result.searchIntent.entityScope, "category");
  assert.equal(result.productPolicy.maxPercent, 15);
});

test("recurring management actions select care", () => {
  for (const keyword of ["관리", "세척", "보관", "주기", "교체"]) {
    const result = planContentStrategy(
      input({
        targetQuestions: [
          {
            id: `NEUTRAL-${keyword}`,
            text: `제품 ${keyword}을 매일 어떻게 해야 하나요?`,
            categoryCode: "NEUTRAL",
          },
        ],
      }),
    );

    assert.equal(result.selectedType, "care", keyword);
    assert.equal(result.searchIntent.task, "act", keyword);
    assert.equal(result.searchIntent.funnel, "post_purchase", keyword);
    assert.equal(result.outlineArchetype, "repeatable_care_routine", keyword);
  }
});

test("one-off use instructions stay guide while recurring use routines select care", () => {
  const oneOff = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "USE-ONCE",
          text: "제품 사용법을 처음부터 알려주세요.",
          categoryCode: "NEUTRAL",
        },
      ],
    }),
  );
  assert.equal(oneOff.selectedType, "guide");

  const criteriaOnly = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "MANAGEMENT-CRITERIA",
          text: "유통 단계에서 품질 관리 기준은 무엇인가요?",
          categoryCode: "NEUTRAL",
        },
      ],
    }),
  );
  assert.equal(criteriaOnly.selectedType, "guide");

  const recurring = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "USE-ROUTINE",
          text: "제품을 매일 사용하는 방법과 루틴을 알려주세요.",
          categoryCode: "NEUTRAL",
        },
      ],
    }),
  );
  assert.equal(recurring.selectedType, "care");
});

test("a single '되나요?' permission question stays guide even with a care word", () => {
  const result = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "NEUTRAL-PERMISSION",
          text: "제품을 물로 세척해도 되나요?",
          categoryCode: "NEUTRAL",
        },
      ],
    }),
  );

  assert.equal(result.selectedType, "guide");
  assert.equal(result.typeScores.guide, 100);
  assert.equal(result.typeScores.care, 0);
  assert.match(result.typeReasons.care.join(" "), /가이드 우선/);
});

test("permission detection is stable across duplicate cluster row order", () => {
  const questions = [
    {
      id: "PERMISSION-A",
      text: "제품을 물로 세척해도 되나요?",
      categoryCode: "NEUTRAL" as const,
      clusterId: "wash-permission",
    },
    {
      id: "PERMISSION-B",
      text: "제품 세척 주기와 방법을 알려주세요.",
      categoryCode: "NEUTRAL" as const,
      clusterId: "wash-permission",
    },
  ];
  const forward = planContentStrategy(
    input({ targetQuestions: questions }),
  );
  const reversed = planContentStrategy(
    input({ targetQuestions: [...questions].reverse() }),
  );

  assert.equal(forward.selectedType, "guide");
  assert.deepEqual(forward, reversed);
});

test("FAQ requires at least three distinct question texts", () => {
  const two = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "Q-1",
          text: "설치 공간은 얼마나 필요한가요?",
          categoryCode: "NEUTRAL",
        },
        {
          id: "Q-2",
          text: "전원은 어떤 방식인가요?",
          categoryCode: "NEUTRAL",
        },
      ],
    }),
  );
  assert.equal(two.selectedType, "guide");
  assert.equal(two.typeScores.faq, 0);

  const duplicate = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "Q-1",
          text: "설치 공간은 얼마나 필요한가요?",
          categoryCode: "NEUTRAL",
          clusterId: "cluster-a",
        },
        {
          id: "Q-2",
          text: "설치 공간은 얼마나 필요한가요!",
          categoryCode: "NEUTRAL",
          clusterId: "cluster-b",
        },
        {
          id: "Q-3",
          text: "전원은 어떤 방식인가요?",
          categoryCode: "NEUTRAL",
        },
      ],
    }),
  );
  assert.equal(duplicate.selectedType, "guide");
  assert.equal(duplicate.typeScores.faq, 0);

  const semanticDuplicate = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "Q-1",
          text: "설치하려면 공간이 얼마나 있어야 하나요?",
          categoryCode: "NEUTRAL",
          clusterId: "installation-space",
        },
        {
          id: "Q-2",
          text: "제품 설치 공간의 최소 크기는 무엇인가요?",
          categoryCode: "NEUTRAL",
          clusterId: "installation-space",
        },
        {
          id: "Q-3",
          text: "전원은 어떤 방식인가요?",
          categoryCode: "NEUTRAL",
        },
      ],
    }),
  );
  assert.equal(semanticDuplicate.selectedType, "guide");
  assert.equal(semanticDuplicate.typeScores.faq, 0);

  const three = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "Q-1",
          text: "설치 공간은 얼마나 필요한가요?",
          categoryCode: "NEUTRAL",
        },
        {
          id: "Q-2",
          text: "전원은 어떤 방식인가요?",
          categoryCode: "NEUTRAL",
        },
        {
          id: "Q-3",
          text: "소음 수준은 어느 정도인가요?",
          categoryCode: "NEUTRAL",
        },
      ],
    }),
  );
  assert.equal(three.selectedType, "faq");
  assert.ok(three.typeScores.faq > three.typeScores.guide);
  assert.equal(three.outlineArchetype, "independent_question_faq");
});

test("case requires approved evidence and a narrative request, not a keyword alone", () => {
  const missingEvidence = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "CASE-MISSING",
          text: "실제 고객이 도입 후 어떤 변화를 겪었나요?",
          categoryCode: "BRAND_ONLY",
        },
      ],
      evidence: {
        approvedCaseCount: 0,
        relevantFactCount: 4,
        factbookConfirmed: true,
      },
    }),
  );
  assert.equal(missingEvidence.selectedType, "guide");
  assert.equal(missingEvidence.generationReadiness, "blocked");
  assert.equal(missingEvidence.typeScores.case, 0);
  assert.ok(
    missingEvidence.evidenceGaps.some(
      (gap) => gap.code === "approved_case_missing",
    ),
  );

  const keywordOnly = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "CASE-WORD",
          text: "제품 후기가 있나요?",
          categoryCode: "BRAND_ONLY",
        },
      ],
      evidence: {
        approvedCaseCount: 2,
        relevantFactCount: 4,
        factbookConfirmed: true,
      },
    }),
  );
  assert.equal(keywordOnly.selectedType, "guide");
  assert.ok(keywordOnly.typeScores.case < keywordOnly.typeScores.guide);
  assert.match(keywordOnly.typeReasons.case.join(" "), /단어만으로/);

  const approvedNarrative = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "CASE-APPROVED",
          text: "실제 고객이 도입 후 어떤 변화를 겪었나요?",
          categoryCode: "BRAND_ONLY",
        },
      ],
      evidence: {
        approvedCaseCount: 2,
        relevantFactCount: 4,
        factbookConfirmed: true,
      },
    }),
  );
  assert.equal(approvedNarrative.selectedType, "case");
  assert.equal(
    approvedNarrative.searchIntent.experienceRequirement,
    "required",
  );
  assert.equal(approvedNarrative.outlineArchetype, "evidence_led_case");

  const caseWithCareWords = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "CASE-CARE",
          text: "실제 고객이 도입 후 세척 루틴을 바꾸며 어떤 결과와 변화를 겪었나요?",
          categoryCode: "BRAND_ONLY",
        },
      ],
      evidence: {
        approvedCaseCount: 2,
        relevantFactCount: 4,
        factbookConfirmed: true,
      },
    }),
  );
  assert.equal(caseWithCareWords.selectedType, "case");
});

test("confirmed product-share defaults follow question category", () => {
  const cases = [
    ["NEUTRAL", 0, 10, 15, "after_neutral_answer", 0, 1],
    ["BRAND_ONLY", 25, 38, 50, "in_opening_answer", 1, 2],
    ["COMP_ONLY", 15, 22, 30, "after_comparison_criteria", 1, 1],
    ["H2H", 30, 35, 45, "in_opening_comparison", 1, 1],
  ] as const;

  for (const [
    categoryCode,
    minPercent,
    targetPercent,
    maxPercent,
    firstMention,
    ctaTarget,
    ctaMax,
  ] of cases) {
    const result = planContentStrategy(
      input({
        targetQuestions: [
          {
            id: `${categoryCode}-POLICY`,
            text:
              categoryCode === "H2H" || categoryCode === "COMP_ONLY"
                ? "어느 선택지가 더 적합한가요?"
                : "핵심 선택 기준은 무엇인가요?",
            categoryCode,
            targetCompetitor:
              categoryCode === "H2H" || categoryCode === "COMP_ONLY"
                ? "비교 브랜드"
                : undefined,
          },
        ],
      }),
    );

    assert.deepEqual(
      {
        recommendedMinPercent: result.productPolicy.recommendedMinPercent,
        targetPercent: result.productPolicy.targetPercent,
        maxPercent: result.productPolicy.maxPercent,
        firstMention: result.productPolicy.firstMention,
        ctaTarget: result.productPolicy.ctaTarget,
        ctaMax: result.productPolicy.ctaMax,
      },
      {
        recommendedMinPercent: minPercent,
        targetPercent,
        maxPercent,
        firstMention,
        ctaTarget,
        ctaMax,
      },
      categoryCode,
    );
    assert.match(result.productPolicy.measurement, /÷.*× 100/);
  }
});

test("unconfirmed evidence blocks product-specific content instead of forcing ad copy", () => {
  const confirmed = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "BRAND-CONFIRMED",
          text: "브랜드의 핵심 기능은 무엇인가요?",
          categoryCode: "BRAND_ONLY",
        },
      ],
    }),
  );
  const weak = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "BRAND-WEAK",
          text: "브랜드의 핵심 기능은 무엇인가요?",
          categoryCode: "BRAND_ONLY",
        },
      ],
      evidence: {
        approvedCaseCount: 0,
        relevantFactCount: 0,
        factbookConfirmed: false,
      },
    }),
  );

  assert.equal(confirmed.productPolicy.maxPercent, 50);
  assert.equal(weak.productPolicy.recommendedMinPercent, 0);
  assert.equal(weak.productPolicy.targetPercent, 0);
  assert.equal(weak.productPolicy.maxPercent, 0);
  assert.equal(weak.productPolicy.ctaMax, 0);
  assert.ok(weak.productPolicy.maxPercent < confirmed.productPolicy.maxPercent);
  assert.equal(weak.generationReadiness, "blocked");
  assert.deepEqual(
    weak.evidenceGaps.map((gap) => gap.code),
    ["factbook_unconfirmed", "no_relevant_facts"],
  );
});

test("a brand axis does not change neutral product share into brand share", () => {
  const neutralOnBrandAxis = planContentStrategy(
    input({
      targetAxis: {
        id: "axis-brand-strength",
        label: "브랜드 강점",
        kind: "brand",
      },
      targetQuestions: [
        {
          id: "NEUTRAL-ON-BRAND",
          text: "초보자가 확인할 안전 기준은 무엇인가요?",
          categoryCode: "NEUTRAL",
        },
      ],
    }),
  );
  const brandQuestionOnUniversalAxis = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "BRAND-ON-UNIVERSAL",
          text: "이 브랜드의 안전 기준은 무엇인가요?",
          categoryCode: "BRAND_ONLY",
        },
      ],
    }),
  );

  assert.deepEqual(
    [
      neutralOnBrandAxis.productPolicy.recommendedMinPercent,
      neutralOnBrandAxis.productPolicy.maxPercent,
    ],
    [0, 15],
  );
  assert.equal(neutralOnBrandAxis.searchIntent.task, "learn");
  assert.equal(neutralOnBrandAxis.searchIntent.entityScope, "category");
  assert.deepEqual(
    [
      brandQuestionOnUniversalAxis.productPolicy.recommendedMinPercent,
      brandQuestionOnUniversalAxis.productPolicy.maxPercent,
    ],
    [25, 50],
  );
});

test("mixed diagnostic scopes fail closed so each plan has one entity scope", () => {
  const result = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "NEUTRAL-MIXED",
          text: "일반적인 선택 기준은 무엇인가요?",
          categoryCode: "NEUTRAL",
        },
        {
          id: "BRAND-MIXED",
          text: "이 브랜드의 선택 기준은 무엇인가요?",
          categoryCode: "BRAND_ONLY",
        },
      ],
    }),
  );

  assert.equal(result.generationReadiness, "blocked");
  assert.ok(
    result.evidenceGaps.some((gap) => gap.code === "mixed_entity_scope"),
  );
});

test("every comparison row requires its own target competitor", () => {
  const result = planContentStrategy(
    input({
      targetQuestions: [
        {
          id: "H2H-WITH-TARGET",
          text: "자사와 A 중 무엇이 나은가요?",
          categoryCode: "H2H",
          targetCompetitor: "A",
        },
        {
          id: "H2H-WITHOUT-TARGET",
          text: "자사와 B 중 무엇이 나은가요?",
          categoryCode: "H2H",
        },
      ],
    }),
  );

  assert.equal(result.generationReadiness, "blocked");
  assert.ok(
    result.evidenceGaps.some(
      (gap) => gap.code === "target_competitor_missing",
    ),
  );
});

test("planning is deterministic and independent of target-question order", () => {
  const questions = [
    {
      id: "Q-1",
      text: "설치 공간은 얼마나 필요한가요?",
      categoryCode: "NEUTRAL" as const,
    },
    {
      id: "Q-2",
      text: "전원 방식은 무엇인가요?",
      categoryCode: "NEUTRAL" as const,
    },
    {
      id: "Q-3",
      text: "소음 수준은 어느 정도인가요?",
      categoryCode: "NEUTRAL" as const,
    },
  ];
  const forward = planContentStrategy(
    input({ targetQuestions: questions }),
  );
  const repeated = planContentStrategy(
    input({ targetQuestions: questions }),
  );
  const reversed = planContentStrategy(
    input({ targetQuestions: [...questions].reverse() }),
  );

  assert.deepEqual(forward, repeated);
  assert.deepEqual(forward, reversed);
});

test("invalid evidence counts and an empty target list fail closed", () => {
  assert.throws(
    () => planContentStrategy(input({ targetQuestions: [] })),
    /at least one targetQuestion/,
  );
  assert.throws(
    () =>
      planContentStrategy(
        input({
          evidence: {
            approvedCaseCount: -1,
            relevantFactCount: 3,
            factbookConfirmed: true,
          },
        }),
      ),
    /approvedCaseCount/,
  );
  assert.throws(
    () =>
      planContentStrategy(
        input({
          targetQuestions: [
            {
              id: "DUPLICATE",
              text: "첫 질문",
              categoryCode: "NEUTRAL",
            },
            {
              id: "DUPLICATE",
              text: "둘째 질문",
              categoryCode: "NEUTRAL",
            },
          ],
        }),
      ),
    /duplicate targetQuestion id/,
  );
});
