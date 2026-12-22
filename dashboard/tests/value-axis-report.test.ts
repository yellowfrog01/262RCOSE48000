import assert from "node:assert/strict";
import test from "node:test";
import { buildAxisScoreboard, AXIS_MIN_OBSERVATIONS } from "../lib/value-axes/report";
import { resolveValueAxes, ValueAxesSettingSchema } from "../lib/value-axes/contracts";
import type { ByPrompt } from "../types";

function promptRow(partial: Partial<ByPrompt>): ByPrompt {
  return {
    prompt_id: "P-001",
    intent_id: "",
    analysis_intent_id: "",
    intent_fallback_used: "",
    intent_source: "",
    source_volume: "",
    is_longtail: "",
    lang: "ko",
    category_code: "NEUTRAL",
    category: "중립",
    subcategory: "",
    value_axis: "",
    target_competitor: "",
    runs: 4,
    mention_count: 0,
    mention_rate: 0,
    recommendation_count: 0,
    recommendation_rate: 0,
    top1_count: 0,
    top1_rate: 0,
    top3_count: 0,
    top3_rate: 0,
    clarification_count: 0,
    off_topic_count: 0,
    evasion_count: 0,
    insufficient_info_count: 0,
    insufficient_total_count: 0,
    insufficient_partial_count: 0,
    positive_count: 0,
    neutral_count: 0,
    negative_count: 0,
    wins: 0,
    losses: 0,
    draws: 0,
    surfaced_count: 0,
    co_mentioned_count: 0,
    not_surfaced_count: 0,
    prompt_text: "",
    sample_response_preview: "",
    all_responses: "",
    all_mentioned_brands: "",
    recommended_brands: "",
    ...partial,
  } as ByPrompt;
}

const AXES = resolveValueAxes(
  ValueAxesSettingSchema.parse({
    brand_axes: [{ id: "quiet_design", label: "저소음 설계" }],
    universal_weights: {},
  }),
);

test("axis scoreboard separates metrics per type and sorts weak axes first", () => {
  const byPrompt: ByPrompt[] = [
    // safety 축: NEUTRAL 추천 0/8 → 열세
    promptRow({ prompt_id: "N-1", value_axis: "safety", runs: 4, recommendation_count: 0 }),
    promptRow({ prompt_id: "N-2", value_axis: "safety", runs: 4, recommendation_count: 0 }),
    // quiet_design 축: NEUTRAL 잘함 + H2H 승
    promptRow({ prompt_id: "N-3", value_axis: "quiet_design", runs: 4, recommendation_count: 3 }),
    promptRow({
      prompt_id: "H-1",
      value_axis: "quiet_design",
      category_code: "H2H",
      runs: 4,
      wins: 3,
      losses: 1,
    }),
    // BRAND_ONLY 긍정률은 quiet_design 에 귀속
    promptRow({
      prompt_id: "B-1",
      value_axis: "quiet_design",
      category_code: "BRAND_ONLY",
      runs: 4,
      positive_count: 4,
    }),
    // 태그 없는 구버전 행
    promptRow({ prompt_id: "OLD-1", value_axis: "" }),
  ];

  const board = buildAxisScoreboard(byPrompt, AXES);
  assert.equal(board.untaggedPrompts, 1);
  assert.equal(board.rows.length, 2);
  assert.equal(board.rows[0].axisId, "safety");
  assert.equal(board.rows[0].weak, true);
  assert.equal(board.rows[0].neutralRecommend.denom, 8);

  const quiet = board.rows[1];
  assert.equal(quiet.label, "저소음 설계");
  assert.equal(quiet.kind, "brand");
  assert.equal(quiet.neutralRecommend.count, 3);
  assert.equal(quiet.h2h.wins, 3);
  assert.equal(quiet.brandPositive.count, 4);
  // 유형 간 합산 금지 — 지표가 각자 분리돼 있고 통합 점수 필드가 없다
  assert.ok(!("appealScore" in quiet));
  assert.ok(AXIS_MIN_OBSERVATIONS > 0);
});

test("unknown axis tags surface with the raw id instead of being dropped", () => {
  const board = buildAxisScoreboard(
    [promptRow({ prompt_id: "X-1", value_axis: "legacy_axis", recommendation_count: 1 })],
    AXES,
  );
  assert.equal(board.rows[0].axisId, "legacy_axis");
  assert.equal(board.rows[0].kind, "unknown");
});
