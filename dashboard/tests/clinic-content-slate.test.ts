import assert from "node:assert/strict";
import test from "node:test";
import {
  buildStrengthCandidates,
  questionCore,
  GAP_MIN_SCORE,
  STRENGTH_MIN_RECOMMEND_RATE,
  selectMonthlySlate,
} from "../lib/clinic/content-slate";
import { buildTopicRecommendations } from "../lib/content/topic-opportunities";
import type { TopicRecommendation } from "../lib/content/topic-opportunities";
import { buildAxisScoreboard } from "../lib/value-axes/report";
import type {
  AxisScoreboard,
  AxisScoreboardRow,
} from "../lib/value-axes/report";
import { wilsonCI95 } from "../lib/stats";
import { ByPromptSchema, type ByPrompt } from "../types";
import type { ContentItem } from "../lib/content/contracts";

function rec(id: string, over: Partial<TopicRecommendation> = {}): TopicRecommendation {
  return {
    stableId: `topic-v1-${id}`,
    title: `질문 ${id} 안내 가이드`,
    primaryQuestion: `질문 ${id}`,
    intent: "",
    goal: "",
    format: "가이드",
    targetTopic: "카테고리 일반",
    sections: [],
    distributeTo: [],
    route: "경쟁 회수",
    score: {
      gap: 80,
      demand: 50,
      evidenceReadiness: 60,
      businessValue: 50,
      differentiation: 50,
      contentGap: 90,
      freshness: 85,
      penalty: 0,
      total: 60,
    },
    confidence: "보통",
    whyNow: [],
    evidence: [],
    mustUseEvidence: [],
    riskFlags: [],
    successMetric: "",
    sourceKinds: [],
    targetPrompts: [],
    targetAxis: "",
    measure: { kind: "mention", hits: 0, total: 12 },
    ...over,
  };
}

function axis(
  axisId: string,
  over: { weak?: boolean; denom?: number; count?: number; label?: string } = {},
): AxisScoreboardRow {
  const denom = over.denom ?? 24;
  const count = over.count ?? 12;
  return {
    axisId,
    label: over.label ?? `축 ${axisId}`,
    kind: "universal",
    promptCount: 3,
    totalRuns: denom,
    neutralRecommend: { count, denom, ci: wilsonCI95(count, denom) },
    brandPositive: { count: 0, denom: 0, ci: wilsonCI95(0, 0) },
    h2h: { wins: 0, draws: 0, losses: 0, observed: 0 },
    compSurface: { count: 0, denom: 0, ci: wilsonCI95(0, 0) },
    weak: over.weak ?? false,
  };
}

const board = (...rows: AxisScoreboardRow[]): AxisScoreboard => ({
  rows,
  untaggedPrompts: 0,
});

const fact = "공식 근거: 전문의 3인 상주";

/** 강점 후보 n개(축 a1) + 부족 후보 m개. */
function pool(strengths: number, gaps: number): TopicRecommendation[] {
  return [
    ...Array.from({ length: strengths }, (_, i) =>
      rec(`s${i}`, {
        targetAxis: "a1",
        mustUseEvidence: [fact],
        score: { ...rec("x").score, gap: 35, total: 50 - i },
        measure: { kind: "recommend", hits: 4, total: 6 },
      }),
    ),
    ...Array.from({ length: gaps }, (_, i) =>
      rec(`g${i}`, {
        targetAxis: "a2",
        score: { ...rec("x").score, gap: 90 - i, total: 70 - i },
      }),
    ),
  ];
}

/** 강점 후보(id s*)는 strengthCandidates 로, 나머지는 부족 후보로 나눈다. */
function split(recs: TopicRecommendation[]) {
  return {
    recommendations: recs.filter((r) => !r.stableId.startsWith("topic-v1-s")),
    strengthCandidates: recs.filter((r) => r.stableId.startsWith("topic-v1-s")),
  };
}

const goodBoard = board(axis("a1"), axis("a2", { weak: true, count: 0 }));

test("returns 5 gap and 3 strength by default", () => {
  const slate = selectMonthlySlate({
    ...split(pool(6, 8)),
    scoreboard: goodBoard,
    existing: [],
    factbookReady: true,
  });
  assert.equal(slate.length, 8);
  assert.equal(slate.filter((s) => s.kind === "gap").length, 5);
  assert.equal(slate.filter((s) => s.kind === "strength").length, 3);
});

test("strength needs a non-weak axis and confirmed evidence", () => {
  const recs = pool(3, 8);
  const weakBoard = board(axis("a1", { weak: true, count: 1 }), axis("a2", { weak: true }));
  const a = selectMonthlySlate({
    ...split(recs),
    scoreboard: weakBoard,
    existing: [],
    factbookReady: true,
  });
  assert.equal(a.filter((s) => s.kind === "strength").length, 0);

  const noFact = recs.map((r) => ({ ...r, mustUseEvidence: [] }));
  const b = selectMonthlySlate({
    ...split(noFact),
    scoreboard: goodBoard,
    existing: [],
    factbookReady: true,
  });
  assert.equal(b.filter((s) => s.kind === "strength").length, 0);

  // 공식 정의만으로는 사실 근거가 아니다
  const defOnly = recs.map((r) => ({ ...r, mustUseEvidence: ["브랜드 공식 정의: 병원"] }));
  const c = selectMonthlySlate({
    ...split(defOnly),
    scoreboard: goodBoard,
    existing: [],
    factbookReady: true,
  });
  assert.equal(c.filter((s) => s.kind === "strength").length, 0);

  const notReady = selectMonthlySlate({
    ...split(recs),
    scoreboard: goodBoard,
    existing: [],
    factbookReady: false,
  });
  assert.equal(notReady.filter((s) => s.kind === "strength").length, 0);
});

test("missing evidence replaces strength with gap", () => {
  const noFact = pool(3, 8).map((r) => ({ ...r, mustUseEvidence: [] }));
  const slate = selectMonthlySlate({
    ...split(noFact),
    scoreboard: goodBoard,
    existing: [],
    factbookReady: true,
  });
  assert.equal(slate.length, 8);
  assert.equal(slate.filter((s) => s.kind === "gap").length, 8);
});

test("gaps short fill with allowable strengths", () => {
  const slate = selectMonthlySlate({
    ...split(pool(7, 2)),
    scoreboard: goodBoard,
    existing: [],
    factbookReady: true,
  });
  assert.equal(slate.length, 8);
  assert.equal(slate.filter((s) => s.kind === "gap").length, 2);
  assert.equal(slate.filter((s) => s.kind === "strength").length, 6);
});

test("axis with too few observations or low recommend rate is not a strength", () => {
  const thin = board(axis("a1", { denom: 8, count: 6 }));
  const low = board(axis("a1", { denom: 24, count: 1 }));
  for (const scoreboard of [thin, low]) {
    const slate = selectMonthlySlate({
      ...split(pool(3, 8)),
      scoreboard,
      existing: [],
      factbookReady: true,
    });
    assert.equal(slate.filter((s) => s.kind === "strength").length, 0);
  }
  assert.ok(STRENGTH_MIN_RECOMMEND_RATE > 0.1);
});

test("single-question win alone does not qualify as strength", () => {
  // 질문 단위 성적이 좋아도 축 단위 결과가 없으면(고객 추가 질문: 축 없음) 강점이 아니다.
  const lone = rec("lone", {
    targetAxis: "",
    mustUseEvidence: [fact],
    measure: { kind: "mention", hits: 12, total: 12 },
    score: { ...rec("x").score, gap: 5, total: 70 },
  });
  const slate = selectMonthlySlate({
    ...split([lone, ...pool(0, 8)]),
    scoreboard: goodBoard,
    existing: [],
    factbookReady: true,
  });
  assert.ok(!slate.some((s) => s.kind === "strength"));
  assert.ok(!slate.some((s) => s.recommendation.stableId === lone.stableId));
});

test("customer-added question without axis can still be a gap", () => {
  const custom = rec("custom", { targetAxis: "", measure: { kind: "mention", hits: 0, total: 8 } });
  const slate = selectMonthlySlate({
    ...split([custom]),
    scoreboard: goodBoard,
    existing: [],
    factbookReady: true,
    gapCount: 1,
    strengthCount: 0,
  });
  assert.equal(slate[0]?.kind, "gap");
});

test("never returns title containing ' vs ' or a competitor name", () => {
  const recs = [
    rec("v1", { title: "A병원 vs 라이벌의원: 임플란트 가이드" }),
    rec("v2", { title: "라이벌의원 대신 고를 이유 안내" }),
    ...pool(0, 8),
  ];
  const slate = selectMonthlySlate({
    ...split(recs),
    scoreboard: goodBoard,
    existing: [],
    factbookReady: true,
    competitorNames: ["라이벌의원"],
  });
  assert.equal(slate.length, 8);
  for (const item of slate) {
    assert.ok(!/\svs\.?\s/i.test(item.recommendation.title), item.recommendation.title);
    assert.ok(!item.recommendation.title.includes("라이벌의원"));
  }
});

test("buildTopicRecommendations can drop the competitor comparison prefix", () => {
  const row = ByPromptSchema.parse({
    prompt_id: "H2H-1",
    category_code: "H2H",
    category: "h2h",
    target_competitor: "라이벌의원",
    runs: 6,
    mention_rate: 50,
    recommendation_rate: 0,
    top1_rate: 0,
    top3_rate: 0,
    positive_count: 0,
    neutral_count: 0,
    negative_count: 0,
    wins: 0,
    losses: 6,
    draws: 0,
    surfaced_count: 0,
    co_mentioned_count: 0,
    not_surfaced_count: 0,
    prompt_text: "임플란트 어디가 좋아요?",
  } satisfies Record<string, unknown>) as ByPrompt;
  const base = { brandName: "우리병원", byPrompt: [row], maxResults: 3 };
  const on = buildTopicRecommendations(base);
  const off = buildTopicRecommendations({ ...base, allowComparisonTitles: false });
  assert.match(on[0].title, / vs /);
  assert.doesNotMatch(off[0].title, / vs /);
  assert.deepEqual(off[0].measure, { kind: "h2h", hits: 0, total: 6 });
});

test("excludes topics already issued, except cancelled", () => {
  const recs = pool(0, 6);
  const existing = [
    { title: recs[0].title, topic: "x", status: "published" },
    { title: "다른 제목", topic: ` ${recs[1].primaryQuestion}  `, status: "review" },
    { title: recs[2].title.toUpperCase(), topic: "y", status: "cancelled" },
  ] as unknown as ContentItem[];
  const slate = selectMonthlySlate({
    ...split(recs),
    scoreboard: goodBoard,
    existing,
    factbookReady: true,
    gapCount: 6,
    strengthCount: 0,
  });
  const ids = slate.map((s) => s.recommendation.stableId);
  assert.ok(!ids.includes(recs[0].stableId));
  assert.ok(!ids.includes(recs[1].stableId));
  assert.ok(ids.includes(recs[2].stableId));
});

test("every item has one-line rationale with a measured number", () => {
  const slate = selectMonthlySlate({
    ...split(pool(4, 8)),
    scoreboard: goodBoard,
    existing: [],
    factbookReady: true,
  });
  assert.ok(slate.length > 0);
  for (const item of slate) {
    assert.ok(!item.rationale.includes("\n"));
    assert.match(item.rationale, /\d+회/);
  }
  const gap = slate.find((s) => s.kind === "gap")!;
  assert.match(gap.rationale, /12회 중 우리 병원 언급 0회/);
  const strength = slate.find((s) => s.kind === "strength")!;
  assert.match(strength.rationale, /축 추천 12\/24회/);
  assert.match(strength.rationale, /이 질문 추천 4\/6회/);
});

test("candidate without denominator cannot be selected", () => {
  const noMeasure = rec("nm", { measure: undefined });
  const zero = rec("zero", { measure: { kind: "mention", hits: 0, total: 0 } });
  const slate = selectMonthlySlate({
    ...split([noMeasure, zero]),
    scoreboard: goodBoard,
    existing: [],
    factbookReady: true,
    gapCount: 2,
    strengthCount: 0,
  });
  assert.deepEqual(slate, []);
});

test("returns fewer than 8 rather than duplicating", () => {
  const slate = selectMonthlySlate({
    ...split(pool(1, 1)),
    scoreboard: goodBoard,
    existing: [],
    factbookReady: true,
    expandSubtopics: false,
  });
  assert.equal(slate.length, 2);
  assert.equal(new Set(slate.map((s) => s.recommendation.stableId)).size, 2);
});

test("sub-topic facets fill remaining slots with stable ids and inherited number", () => {
  const input = {
    ...split(pool(0, 2)),
    scoreboard: goodBoard,
    existing: [],
    factbookReady: true,
  };
  const slate = selectMonthlySlate(input);
  assert.equal(slate.length, 8);
  const ids = slate.map((s) => s.recommendation.stableId);
  assert.equal(new Set(ids).size, 8);
  const titles = slate.map((s) => s.recommendation.title);
  assert.equal(new Set(titles).size, 8);
  const facet = slate.find((s) => s.recommendation.stableId.includes(":facet-"))!;
  assert.ok(facet);
  assert.match(facet.rationale, /12회 중 우리 병원 언급 0회/);
  for (const t of titles) assert.doesNotMatch(t, /비교|차이| vs /);
  // 결정론
  assert.deepEqual(selectMonthlySlate(input), slate);
  // 이미 낸 facet 은 다음 달에 제외되고 다른 facet 이 나온다
  const next = selectMonthlySlate({
    ...input,
    existing: slate.map((s) => ({
      title: s.recommendation.title,
      topic: s.recommendation.primaryQuestion,
      status: "published",
    })) as unknown as ContentItem[],
  });
  const prev = new Set(ids);
  for (const item of next) assert.ok(!prev.has(item.recommendation.stableId));
});

test("isBlockedTopic filters titles", () => {
  const recs = pool(0, 8);
  const blocked = recs[0].title;
  const slate = selectMonthlySlate({
    ...split(recs),
    scoreboard: goodBoard,
    existing: [],
    factbookReady: true,
    isBlockedTopic: (t) => t === blocked,
  });
  assert.ok(!slate.some((s) => s.recommendation.title === blocked));
});

test("is deterministic regardless of input order", () => {
  const recs = pool(5, 9);
  const a = selectMonthlySlate({ recommendations: recs, scoreboard: goodBoard, existing: [], factbookReady: true });
  const b = selectMonthlySlate({ recommendations: [...recs].reverse(), scoreboard: goodBoard, existing: [], factbookReady: true });
  assert.deepEqual(a, b);
  assert.ok(GAP_MIN_SCORE > 0);
});

// ---------------------------------------------------------------------------
// 강점 후보: 이미 추천되는 질문에서 만든다 (부족 후보의 gap 필터와 무관)
// ---------------------------------------------------------------------------

function row(over: Record<string, unknown>): ByPrompt {
  const runs = Number(over.runs ?? 12);
  return ByPromptSchema.parse({
    mention_rate: (Number(over.mention_count ?? 0) / runs) * 100,
    recommendation_rate: (Number(over.recommendation_count ?? 0) / runs) * 100,
    prompt_id: "P",
    category_code: "NEUTRAL",
    category: "neutral",
    runs: 12,
    top1_rate: 0,
    top3_rate: 0,
    positive_count: 0,
    neutral_count: 0,
    negative_count: 0,
    wins: 0,
    losses: 0,
    draws: 0,
    surfaced_count: 0,
    co_mentioned_count: 0,
    not_surfaced_count: 0,
    prompt_text: "임플란트 안전한가요",
    ...over,
  });
}

const KNOW = {
  category: "치과",
  canonicalDefinition: "",
  products: [{ name: "임플란트", category: "임플란트" }],
  certifications: ["보건복지부 인증 의료기관"],
  awards: [],
  metrics: [],
  guardRules: [],
  approvedSourceCount: 1,
};

test("strength candidates come from strongly recommended questions on a strong axis", () => {
  const rows = [
    row({ prompt_id: "S1", value_axis: "a1", prompt_text: "임플란트 안전한가요", recommendation_count: 9, mention_count: 11, runs: 12 }),
    row({ prompt_id: "S2", value_axis: "a1", prompt_text: "임플란트 잘하는 곳 인증", recommendation_count: 0, mention_count: 1, runs: 12 }),
    row({ prompt_id: "S3", value_axis: "a2", prompt_text: "임플란트 안전성 인증 병원", recommendation_count: 10, mention_count: 12, runs: 12 }),
  ];
  // a1: 강함(9/24), a2: 약함
  const scoreboard = board(
    axis("a1", { count: 9, denom: 24 }),
    axis("a2", { weak: true, count: 0, denom: 24 }),
  );
  const strengths = buildStrengthCandidates(rows, scoreboard, { brandName: "우리병원", knowledge: KNOW });
  assert.deepEqual(strengths.map((s) => s.targetPrompts[0].prompt_id), ["S1"]);
  assert.deepEqual(strengths[0].measure, { kind: "recommend", hits: 9, total: 12 });
  // 질문 gap 은 낮다 — 부족 후보 필터(gap>=30)에 걸리지 않고도 후보가 된다.
  assert.ok(strengths[0].score.gap < 30);

  const slate = selectMonthlySlate({
    recommendations: [],
    strengthCandidates: strengths,
    scoreboard,
    existing: [],
    factbookReady: true,
    gapCount: 0,
    strengthCount: 3,
    expandSubtopics: false,
  });
  assert.equal(slate.length, 1);
  assert.equal(slate[0].kind, "strength");
  assert.match(slate[0].rationale, /축 추천 9\/24회/);
  assert.match(slate[0].rationale, /이 질문 추천 9\/12회/);
});

test("a weakly recommended question is not offered as a strength, even on a strong axis", () => {
  const weakRow = row({ prompt_id: "W", value_axis: "a1", recommendation_count: 1, mention_count: 2 });
  const scoreboard = board(axis("a1", { count: 9, denom: 24 }));
  assert.deepEqual(
    buildStrengthCandidates([weakRow], scoreboard, { brandName: "우리병원", knowledge: KNOW }),
    [],
  );
  // 슬레이트도 recommend 측정이 없는 강점 후보는 받지 않는다.
  const bad = rec("s-bad", { targetAxis: "a1", mustUseEvidence: [fact] });
  const slate = selectMonthlySlate({
    recommendations: [],
    strengthCandidates: [bad],
    scoreboard,
    existing: [],
    factbookReady: true,
  });
  assert.deepEqual(slate, []);
});

test("facet titles are noun phrases, not stacked questions", () => {
  assert.equal(questionCore("임플란트 비용은 얼마인가요?"), "임플란트 비용");
  assert.equal(questionCore("치아교정 기간이 얼마나 걸리나요"), "치아교정 기간");
  assert.equal(questionCore("라미네이트 부작용 알려주세요"), "라미네이트 부작용");
  const parent = rec("g0", {
    primaryQuestion: "임플란트 비용은 얼마인가요?",
    title: "임플란트 비용은 얼마인가요 가이드",
  });
  const slate = selectMonthlySlate({
    recommendations: [parent],
    scoreboard: goodBoard,
    existing: [],
    factbookReady: true,
    gapCount: 4,
    strengthCount: 0,
  });
  const titles = slate.map((s) => s.recommendation.title);
  assert.ok(titles.includes("임플란트 비용 대상자 안내"), titles.join("|"));
  for (const s of slate.filter((x) => x.recommendation.stableId.includes(":facet-"))) {
    assert.doesNotMatch(s.recommendation.title, /[?:]|인가요|나요|하나요/);
  }
  // 비용 질문에는 비용 확인 방법 facet 을 붙이지 않는다.
  assert.ok(!titles.some((t) => t.includes("비용 확인 방법")));
  assert.equal(slate.length, 4); // 부모 1 + facet 3(대상자·시기·준비 사항)
});

test("isBlockedTopic also filters facet children", () => {
  const parent = rec("g0", { primaryQuestion: "임플란트 안전한가요", title: "임플란트 안전 가이드" });
  const slate = selectMonthlySlate({
    recommendations: [parent],
    scoreboard: goodBoard,
    existing: [],
    factbookReady: true,
    gapCount: 5,
    strengthCount: 0,
    isBlockedTopic: (t) => t.includes("시기"),
  });
  assert.ok(slate.length >= 3);
  assert.ok(!slate.some((s) => s.recommendation.title.includes("시기")));
});

test("H2H / COMP rows keep their category measure even with insufficient answers", () => {
  const base = {
    runs: 12,
    insufficient_info_count: 8,
    prompt_text: "임플란트 어디가 좋아요",
  };
  const h2h = buildTopicRecommendations({
    brandName: "우리병원",
    byPrompt: [row({ ...base, prompt_id: "H", category_code: "H2H", wins: 0, losses: 7, draws: 1, target_competitor: "라이벌" })],
    maxResults: 3,
  });
  assert.equal(h2h[0].measure?.kind, "h2h");
  const comp = buildTopicRecommendations({
    brandName: "우리병원",
    byPrompt: [row({ ...base, prompt_id: "C", category_code: "COMP_ONLY", not_surfaced_count: 10, surfaced_count: 1 })],
    maxResults: 3,
  });
  assert.equal(comp[0].measure?.kind, "comp_surface");
  const neutral = buildTopicRecommendations({
    brandName: "우리병원",
    byPrompt: [row({ ...base, prompt_id: "N" })],
    maxResults: 3,
  });
  assert.equal(neutral[0].measure?.kind, "insufficient");
});

// ---------------------------------------------------------------------------
// 산출량: 30문항(NEUTRAL 20 / H2H 4 / COMP_ONLY 4 / BRAND_ONLY 2) 현실 표본
// ---------------------------------------------------------------------------

type ClinicType = "absent" | "mid" | "wide";
const TOPICS = ["임플란트", "치아교정", "라미네이트", "사랑니 발치", "신경치료", "스케일링", "잇몸치료", "틀니", "충치치료", "치아미백"];
const TAILS = ["비용은 얼마인가요", "어느 병원이 안전한가요", "부작용이 있나요", "언제 받는 게 좋나요", "인증 받은 곳은 어디인가요", "통증은 어느 정도인가요"];

function sampleRows(type: ClinicType): ByPrompt[] {
  const rows: ByPrompt[] = [];
  const cats = [
    ...Array(20).fill("NEUTRAL"),
    ...Array(4).fill("H2H"),
    ...Array(4).fill("COMP_ONLY"),
    ...Array(2).fill("BRAND_ONLY"),
  ];
  cats.forEach((cat, i) => {
    const axisId = `a${(i % 5) + 1}`;
    const text = `${TOPICS[i % TOPICS.length]} ${TAILS[(i * 7 + Math.floor(i / 10)) % TAILS.length]}`;
    // 유형별 응답: absent=거의 없음, mid=a1·a2 축만 강함, wide=전 축 폭넓게 추천
    const strongAxis = type === "wide" || (type === "mid" && (axisId === "a1" || axisId === "a2"));
    const reco = type === "absent" ? (i % 9 === 0 ? 1 : 0) : strongAxis ? 7 : type === "mid" ? 1 : 0;
    const mention = type === "absent" ? (i % 5 === 0 ? 2 : 0) : strongAxis ? 10 : 2;
    const common = {
      prompt_id: `P${i}`,
      category_code: cat,
      value_axis: axisId,
      prompt_text: text,
      runs: 12,
      mention_count: mention,
      recommendation_count: reco,
      target_competitor: cat === "H2H" ? "라이벌의원" : "",
    };
    if (cat === "H2H") {
      rows.push(row({ ...common, wins: strongAxis ? 8 : 0, losses: strongAxis ? 3 : 9, draws: strongAxis ? 1 : 3 }));
    } else if (cat === "COMP_ONLY") {
      rows.push(row({ ...common, surfaced_count: strongAxis ? 7 : 0, co_mentioned_count: 1, not_surfaced_count: strongAxis ? 4 : 11 }));
    } else if (cat === "BRAND_ONLY") {
      rows.push(row({ ...common, positive_count: strongAxis ? 9 : 2, neutral_count: 2, negative_count: 1 }));
    } else {
      rows.push(row(common));
    }
  });
  return rows;
}

const YIELD_KNOWLEDGE = {
  ...KNOW,
  products: ["임플란트", "치아교정", "라미네이트", "신경치료", "스케일링", "잇몸치료"].map((name) => ({ name, category: name })),
};

export function yieldFor(rows: ByPrompt[]) {
  const base = { brandName: "우리병원", knowledge: YIELD_KNOWLEDGE, brandCategory: "치과" };
  const scoreboard = buildAxisScoreboard(rows, []);
  const recommendations = buildTopicRecommendations({
    ...base,
    byPrompt: rows,
    maxResults: 40,
    allowComparisonTitles: false,
  });
  const strengthCandidates = buildStrengthCandidates(rows, scoreboard, base);
  const slate = selectMonthlySlate({
    recommendations,
    strengthCandidates,
    scoreboard,
    existing: [],
    factbookReady: true,
    competitorNames: ["라이벌의원"],
  });
  return {
    total: slate.length,
    gap: slate.filter((s) => s.kind === "gap").length,
    strength: slate.filter((s) => s.kind === "strength").length,
    facets: slate.filter((s) => s.recommendation.stableId.includes(":facet-")).length,
    slate,
  };
}

for (const type of ["absent", "mid", "wide"] as ClinicType[]) {
  test(`yield: 30-question sample yields 8 for a '${type}' clinic`, () => {
    const out = yieldFor(sampleRows(type));
    console.log(`yield ${type}: total=${out.total} gap=${out.gap} strength=${out.strength} facets=${out.facets}`);
    assert.equal(out.total, 8);
    assert.equal(new Set(out.slate.map((s) => s.recommendation.stableId)).size, 8);
    for (const s of out.slate) assert.match(s.rationale, /\d/);
    if (type === "wide") assert.ok(out.strength >= 1);
    if (type === "absent") assert.equal(out.strength, 0);
  });
}
