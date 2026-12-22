import assert from "node:assert/strict";
import test from "node:test";
import {
  assembleContentPlan,
  entityScopeCategory,
  validateContentPlanDraft,
  type ContentPlanDraft,
  type PlanValidationContext,
} from "../lib/content/plan-contracts";
import { planContentStrategy } from "../lib/content/planning";

const POLICY_CONTEXT: PlanValidationContext = {
  questionIds: ["P-001", "P-002"],
  brandTerms: ["예시병원"],
  restrictions: ["'완치' 표현 금지"],
  policy: {
    targetPercent: 10,
    recommendedMinPercent: 0,
    maxPercent: 15,
    firstMention: "after_neutral_answer",
    ctaTarget: 0,
    ctaMax: 1,
    measurement: "",
  },
  entityScope: "category",
};

function draft(overrides: Partial<ContentPlanDraft> = {}): ContentPlanDraft {
  return {
    title_candidates: [
      { title: "처음 고를 때 확인할 케겔 기기 기준", reasons: ["질문 직접 응답"] },
      { title: "최고의 케겔 기기 추천", reasons: [] },
      { title: "예시병원가 정답인 이유", reasons: [] },
    ],
    hook: "케겔 기기를 처음 쓸 때 강도를 어떻게 잡아야 할지 막막할 때가 있어요.",
    summary_points: [
      "1. 처음에는 기본 강도로 시작하면 됩니다.",
      "2. 안전 조건 세 가지를 먼저 확인하세요.",
      "3. 사용 전 피해야 하는 경우도 함께 알아두세요.",
    ],
    hero_image_caption: "케겔 운동기구가 손 위에 떠 있는 장면",
    outline: [
      {
        id: "s1",
        level: 2,
        parent_id: "",
        heading: "바로 시작해도 되나요?",
        user_question: "처음 써도 되나요?",
        answer_first: "네, 기본 강도에서 시작하면 됩니다.",
        must_cover: ["시작 강도"],
        target_question_ids: ["P-001"],
        product_role: "none",
        format: "prose",
        budget_percent: 30,
        has_image: false,
        image_caption: "",
      },
      {
        id: "s2",
        level: 2,
        parent_id: "",
        heading: "확인할 안전 조건",
        user_question: "안전한가요?",
        answer_first: "세 가지 조건을 확인하면 됩니다.",
        must_cover: ["금기 조건"],
        target_question_ids: ["P-002"],
        product_role: "none",
        format: "bullets",
        budget_percent: 25,
        has_image: true,
        image_caption: "안전 조건 세 가지를 체크리스트로 보여주는 이미지",
      },
      {
        id: "s3",
        level: 3,
        parent_id: "s2",
        heading: "사용을 피해야 하는 경우",
        user_question: "",
        answer_first: "",
        must_cover: [],
        target_question_ids: [],
        product_role: "none",
        format: "prose",
        budget_percent: 0,
        has_image: false,
        image_caption: "",
      },
      {
        id: "s4",
        level: 2,
        parent_id: "",
        heading: "제품 적용 예시",
        user_question: "",
        answer_first: "",
        must_cover: [],
        target_question_ids: ["P-001"],
        product_role: "context",
        format: "prose",
        budget_percent: 25,
        has_image: false,
        image_caption: "",
      },
      {
        id: "s5",
        level: 2,
        parent_id: "",
        heading: "자주 묻는 질문도 살펴보아요",
        user_question: "",
        answer_first: "",
        must_cover: ["강도 조절", "안전 여부"],
        target_question_ids: [],
        product_role: "none",
        format: "faq",
        budget_percent: 20,
        has_image: false,
        image_caption: "",
      },
    ],
    ...overrides,
  };
}

test("유효한 초안은 통과하고 order 는 문서 순서로 부여된다", () => {
  const result = validateContentPlanDraft(draft(), POLICY_CONTEXT);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(
    result.outline.map((section) => section.order),
    [1, 2, 3, 4, 5],
  );
  // 최상급·자사 선점 제목이 걸러지고 첫 유효 후보가 가제가 된다.
  assert.equal(result.selectedTitle, "처음 고를 때 확인할 케겔 기기 기준");
  const rejected = result.titles.filter((title) => title.rejected.length > 0);
  assert.equal(rejected.length, 2);
});

test("H3 의 parent 누락·질문 미커버·예산 오차는 오류다", () => {
  const orphan = validateContentPlanDraft(
    draft({
      outline: draft().outline.map((section) =>
        section.id === "s3" ? { ...section, parent_id: "missing" } : section,
      ),
    }),
    POLICY_CONTEXT,
  );
  assert.ok(orphan.errors.some((error) => error.includes("parent_id")));

  const uncovered = validateContentPlanDraft(draft(), {
    ...POLICY_CONTEXT,
    questionIds: ["P-001", "P-002", "P-003"],
  });
  assert.ok(uncovered.errors.some((error) => error.includes("P-003")));

  const badBudget = validateContentPlanDraft(
    draft({
      outline: draft().outline.map((section) =>
        section.id === "s4" ? { ...section, budget_percent: 5 } : section,
      ),
    }),
    POLICY_CONTEXT,
  );
  assert.ok(badBudget.errors.some((error) => error.includes("분량 합")));
});

test("소폭 예산 오차는 100으로 재배분되고 경고만 남는다", () => {
  const result = validateContentPlanDraft(
    draft({
      outline: draft().outline.map((section) =>
        section.id === "s4" ? { ...section, budget_percent: 30 } : section,
      ),
    }),
    POLICY_CONTEXT,
  );
  assert.deepEqual(result.errors, []);
  const sum = result.outline
    .filter((section) => section.level === 2)
    .reduce((total, section) => total + section.budget_percent, 0);
  assert.equal(sum, 100);
  assert.ok(result.warnings.some((warning) => warning.includes("재배분")));
});

test("근거 없는 정책(maxPercent 0)에서는 제품 중심 역할이 강등된다", () => {
  const result = validateContentPlanDraft(
    draft({
      outline: draft().outline.map((section) =>
        section.id === "s4" ? { ...section, product_role: "solution" } : section,
      ),
    }),
    {
      ...POLICY_CONTEXT,
      policy: { ...POLICY_CONTEXT.policy, maxPercent: 0 },
    },
  );
  const section = result.outline.find((entry) => entry.id === "s4");
  assert.equal(section?.product_role, "none");
  assert.ok(result.warnings.some((warning) => warning.includes("강등")));
});

test("금지 표현이 든 제목은 기각되고, 유효 후보가 없으면 오류다", () => {
  const result = validateContentPlanDraft(
    draft({
      title_candidates: [
        { title: "요실금 완치를 약속하는 기기", reasons: [] },
        { title: "최신 기기 총정리 1위", reasons: [] },
        { title: "예시병원만 있으면 됩니다", reasons: [] },
      ],
    }),
    POLICY_CONTEXT,
  );
  assert.equal(result.selectedTitle, null);
  assert.ok(result.errors.some((error) => error.includes("제목 후보")));
});

test("검증 결과 + 전략이 ContentPlanV2 로 조립된다", () => {
  const strategy = planContentStrategy({
    targetAxis: { id: "usability", label: "사용 편의", kind: "universal" },
    targetQuestions: [
      { id: "P-001", text: "처음 써도 되나요?", categoryCode: "NEUTRAL" },
      { id: "P-002", text: "안전 기준이 있나요?", categoryCode: "NEUTRAL" },
    ],
    evidence: {
      approvedCaseCount: 0,
      relevantFactCount: 4,
      factbookConfirmed: true,
    },
  });
  const validation = validateContentPlanDraft(draft(), POLICY_CONTEXT);
  const plan = assembleContentPlan({
    validation,
    strategy,
    targetAxis: { id: "usability", label: "사용 편의", kind: "universal" },
    targetQuestions: [
      { id: "P-001", text: "처음 써도 되나요?", category_code: "NEUTRAL" },
      { id: "P-002", text: "안전 기준이 있나요?", category_code: "NEUTRAL" },
    ],
    hook: "케겔 기기를 처음 쓸 때 강도를 어떻게 잡아야 할지 막막할 때가 있어요.",
    summaryPoints: [
      "1. 처음에는 기본 강도로 시작하면 됩니다.",
      "2. 안전 조건 세 가지를 먼저 확인하세요.",
      "3. 사용 전 피해야 하는 경우도 함께 알아두세요.",
    ],
    heroImageCaption: "케겔 운동기구가 손 위에 떠 있는 장면",
    generatedAt: "2026-07-27T00:00:00.000Z",
    extraWarnings: ["축 불일치 경고"],
  });
  assert.equal(plan.version, "content-plan-v2");
  assert.equal(plan.selected_type, strategy.selectedType);
  assert.equal(plan.outline.length, 5);
  assert.equal(plan.hook, "케겔 기기를 처음 쓸 때 강도를 어떻게 잡아야 할지 막막할 때가 있어요.");
  assert.equal(plan.summary_points.length, 3);
  assert.equal(plan.hero_image_caption, "케겔 운동기구가 손 위에 떠 있는 장면");
  assert.ok(plan.validation_warnings.includes("축 불일치 경고"));
});

test("entityScope 는 대표 질문 유형으로 환원된다", () => {
  assert.equal(entityScopeCategory("head_to_head"), "H2H");
  assert.equal(entityScopeCategory("competitor"), "COMP_ONLY");
  assert.equal(entityScopeCategory("brand"), "BRAND_ONLY");
  assert.equal(entityScopeCategory("category"), "NEUTRAL");
});
