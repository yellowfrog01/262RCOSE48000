import assert from "node:assert/strict";
import test from "node:test";
import {
  assemblePlanContext,
  type PromptMetaRow,
} from "../lib/content/plan-context";
import type { ContentTargetView } from "../lib/content/contracts";
import type { ResolvedValueAxis } from "../lib/value-axes/contracts";

const AXES: ResolvedValueAxis[] = [
  {
    id: "usability",
    label: "사용 편의",
    kind: "universal",
    description: "",
    evidence: "",
    weight: 2,
  },
  {
    id: "quiet_design",
    label: "저소음 설계",
    kind: "brand",
    description: "",
    evidence: "",
    weight: 3,
  },
];

function target(promptId: string): ContentTargetView {
  return { prompt_id: promptId, intent_id: "", source: "auto" };
}

function meta(overrides: Partial<PromptMetaRow> = {}): PromptMetaRow {
  return {
    prompt_text: "처음 쓰는 사람도 바로 쓸 수 있나요?",
    category_code: "NEUTRAL",
    value_axis: "usability",
    target_competitor: "",
    intent_id: "intent-1",
    ...overrides,
  };
}

const CONFIRMED_EVIDENCE = { factbookConfirmed: true, relevantFactCount: 4 };

test("질문 본문이 하나도 해석되지 않으면 null — 레거시 topic 경로 유지", () => {
  const context = assemblePlanContext({
    item: { target_axis: "usability" },
    targets: [target("P-001")],
    promptMeta: new Map(),
    axes: AXES,
    evidence: CONFIRMED_EVIDENCE,
  });
  assert.equal(context, null);
});

test("축 + NEUTRAL 질문이면 planner가 실행되고 중립 제품 정책이 나온다", () => {
  const context = assemblePlanContext({
    item: { target_axis: "usability" },
    targets: [target("P-001")],
    promptMeta: new Map([["P-001", meta()]]),
    axes: AXES,
    evidence: CONFIRMED_EVIDENCE,
  });
  assert.ok(context);
  assert.equal(context.questions.length, 1);
  assert.ok(context.plan);
  assert.equal(context.plan.selectedType, "guide");
  assert.equal(context.plan.generationReadiness, "ready");
  assert.equal(context.plan.productPolicy.maxPercent, 15);
  assert.deepEqual(context.axisMismatches, []);
});

test("타겟 질문의 value_axis가 공략 축과 다르면 mismatch로 잡힌다", () => {
  const context = assemblePlanContext({
    item: { target_axis: "quiet_design" },
    targets: [target("P-001"), target("P-002")],
    promptMeta: new Map([
      ["P-001", meta({ value_axis: "usability" })],
      ["P-002", meta({ value_axis: "quiet_design", prompt_text: "밤에도 조용히 쓸 수 있나요?" })],
    ]),
    axes: AXES,
    evidence: CONFIRMED_EVIDENCE,
  });
  assert.ok(context);
  assert.deepEqual(context.axisMismatches, ["P-001"]);
  // 구버전 산출물(value_axis="")은 mismatch로 취급하지 않는다.
  const legacy = assemblePlanContext({
    item: { target_axis: "quiet_design" },
    targets: [target("P-003")],
    promptMeta: new Map([["P-003", meta({ value_axis: "" })]]),
    axes: AXES,
    evidence: CONFIRMED_EVIDENCE,
  });
  assert.deepEqual(legacy?.axisMismatches, []);
});

test("진단 유형이 섞이면 planner가 blocked를 낸다 (plan 분리 계약)", () => {
  const context = assemblePlanContext({
    item: { target_axis: "usability" },
    targets: [target("P-001"), target("P-002")],
    promptMeta: new Map([
      ["P-001", meta()],
      [
        "P-002",
        meta({
          prompt_text: "브랜드A 제품은 처음 쓰는 사람에게도 맞나요?",
          category_code: "BRAND_ONLY",
        }),
      ],
    ]),
    axes: AXES,
    evidence: CONFIRMED_EVIDENCE,
  });
  assert.equal(context?.plan?.generationReadiness, "blocked");
  assert.ok(
    context?.plan?.evidenceGaps.some((gap) => gap.code === "mixed_entity_scope"),
  );
});

test("축 미지정이거나 유효 카테고리가 없으면 plan 없이 질문만 전달된다", () => {
  const noAxis = assemblePlanContext({
    item: { target_axis: "" },
    targets: [target("P-001")],
    promptMeta: new Map([["P-001", meta()]]),
    axes: AXES,
    evidence: CONFIRMED_EVIDENCE,
  });
  assert.ok(noAxis);
  assert.equal(noAxis.plan, null);
  assert.equal(noAxis.questions.length, 1);

  const unknownCategory = assemblePlanContext({
    item: { target_axis: "usability" },
    targets: [target("P-001")],
    promptMeta: new Map([["P-001", meta({ category_code: "UNKNOWN" })]]),
    axes: AXES,
    evidence: CONFIRMED_EVIDENCE,
  });
  assert.ok(unknownCategory);
  assert.equal(unknownCategory.plan, null);
  assert.equal(unknownCategory.questions.length, 1);
});

test("팩트북 미확정 NEUTRAL은 생성은 허용하되 제품 비중 0으로 강등된다", () => {
  const context = assemblePlanContext({
    item: { target_axis: "usability" },
    targets: [target("P-001")],
    promptMeta: new Map([["P-001", meta()]]),
    axes: AXES,
    evidence: { factbookConfirmed: false, relevantFactCount: 0 },
  });
  assert.ok(context?.plan);
  assert.equal(context.plan.generationReadiness, "research_required");
  assert.equal(context.plan.productPolicy.maxPercent, 0);
  assert.equal(context.plan.productPolicy.ctaMax, 0);
});

test("팩트북 미확정 BRAND_ONLY는 blocked — 근거 없는 자사 글을 만들지 않는다", () => {
  const context = assemblePlanContext({
    item: { target_axis: "quiet_design" },
    targets: [target("P-001")],
    promptMeta: new Map([
      [
        "P-001",
        meta({
          prompt_text: "브랜드A는 밤에 써도 조용한가요?",
          category_code: "BRAND_ONLY",
          value_axis: "quiet_design",
        }),
      ],
    ]),
    axes: AXES,
    evidence: { factbookConfirmed: false, relevantFactCount: 0 },
  });
  assert.equal(context?.plan?.generationReadiness, "blocked");
});
