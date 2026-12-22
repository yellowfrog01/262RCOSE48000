import assert from "node:assert/strict";
import test from "node:test";
import {
  callCountsFromManifest,
  compareMetric,
  compareMonths,
  pickMeasurementSlots,
  kstMonth,
  pickHeadline,
  mergeMonthlyRuns,
} from "../lib/clinic/monthly-metrics";
import { loadMonthlySummaries, type MonthlyDeps } from "../lib/clinic/monthly-loader";
import { METRIC_COMPUTORS, coreMetric } from "../lib/prompts/metrics";
import { wilsonCI95 } from "../lib/stats";
import { ByPromptSchema, type ByPrompt } from "../types";

function row(over: Partial<Record<string, unknown>> = {}): ByPrompt {
  return ByPromptSchema.parse({
    prompt_id: "p1",
    category_code: "NEUTRAL",
    category: "중립",
    runs: 10,
    mention_count: 4,
    mention_rate: 40,
    recommendation_count: 2,
    recommendation_rate: 20,
    top1_rate: 0,
    top3_rate: 0,
    top1_count: 0,
    top3_count: 0,
    positive_count: 0,
    neutral_count: 0,
    negative_count: 0,
    wins: 0,
    losses: 0,
    draws: 0,
    surfaced_count: 0,
    co_mentioned_count: 0,
    not_surfaced_count: 0,
    ...over,
  });
}

test("merges by counts, not by averaging rates", () => {
  // run A: 1/100, run B: 9/10 — 비율 평균이면 50%, 합산이면 10/110.
  const a = [row({ runs: 100, mention_count: 1 })];
  const b = [row({ runs: 10, mention_count: 9 })];
  const m = mergeMonthlyRuns([a, b], { month: "2026-11" });
  assert.equal(m.n, 110);
  assert.equal(m.mentionRate.successes, 10);
  assert.equal(m.mentionRate.n, 110);
  assert.ok(Math.abs(m.mentionRate.point - 10 / 110) < 1e-9);
});

test("only NEUTRAL rows count toward headline rates", () => {
  const m = mergeMonthlyRuns(
    [[row(), row({ prompt_id: "b", category_code: "BRAND_ONLY", runs: 50, mention_count: 50 })]],
    { month: "2026-11" },
  );
  assert.equal(m.n, 10);
  assert.equal(m.mentionRate.successes, 4);
  assert.equal(m.recommendRate.successes, 2);
});

test("failed responses excluded from denominator", () => {
  const m = mergeMonthlyRuns([[row()]], { month: "2026-11", failed: 7, absent: 3 });
  assert.equal(m.n, 10);
  assert.equal(m.failed, 7);
  assert.equal(m.absent, 3);
  assert.equal(m.mentionRate.n, 10);
});

test("single completed run labelled partial month", () => {
  const one = mergeMonthlyRuns([[row()]], { month: "2026-11" });
  assert.equal(one.partial, true);
  assert.equal(one.runsUsed, 1);
  const two = mergeMonthlyRuns([[row()], [row()]], { month: "2026-11" });
  assert.equal(two.partial, false);
  assert.equal(two.runsUsed, 2);
});

test("missed run shows not measured, not carried forward", () => {
  const none = mergeMonthlyRuns([], { month: "2026-10" });
  assert.equal(none.notMeasured, true);
  assert.equal(none.n, 0);
  assert.equal(none.mentionRate.hasData, false);
  // 한 회차를 읽지 못해 빈 배열이면 그 회차는 빠지고 이월되지 않는다.
  const missed = mergeMonthlyRuns([[row()], []], { month: "2026-11" });
  assert.equal(missed.n, 10);
  assert.equal(missed.runsUsed, 1);
  assert.equal(missed.runsMissed, 1);
  assert.equal(missed.partial, true);
});

function summaryOf(k: number, n: number, month = "2026-11") {
  return mergeMonthlyRuns([[row({ runs: n, mention_count: k })]], { month });
}

test("overlap of intervals is no_change", () => {
  const cmp = compareMonths(summaryOf(40, 100), summaryOf(33, 100, "2026-10"));
  assert.equal(cmp.status, "no_change");
});

test("clearly separated intervals are up or down with point delta", () => {
  const up = compareMonths(summaryOf(60, 100), summaryOf(20, 100, "2026-10"));
  assert.equal(up.status, "up");
  assert.ok(Math.abs(up.delta - 40) < 1e-9);
  const down = compareMonths(summaryOf(20, 100), summaryOf(60, 100, "2026-10"));
  assert.equal(down.status, "down");
});

test("too few samples never reports a change (gate MIN_COMPARE_N)", () => {
  const cmp = compareMonths(summaryOf(10, 10), summaryOf(0, 10, "2026-10"));
  assert.equal(cmp.status, "no_change");
});

test("first month has no comparison", () => {
  assert.equal(compareMonths(summaryOf(5, 100), null).status, "first");
});

test("unmeasured side gives unavailable, not a made-up change", () => {
  const empty = mergeMonthlyRuns([], { month: "2026-10" });
  assert.equal(compareMonths(summaryOf(5, 100), empty).status, "unavailable");
  assert.equal(compareMonths(empty, summaryOf(5, 100)).status, "unavailable");
});

test("per-engine rates come from engine runs", () => {
  const m = mergeMonthlyRuns([[row()]], {
    month: "2026-11",
    engineRuns: { openai: [[row({ runs: 20, mention_count: 5 })]], gemini: [[]] },
  });
  assert.equal(m.byEngine.openai.successes, 5);
  assert.equal(m.byEngine.openai.n, 20);
  assert.equal(m.byEngine.gemini.hasData, false);
});

test("kstMonth uses Asia/Seoul, not UTC", () => {
  assert.equal(kstMonth("2026-10-31T16:00:00Z"), "2026-11");
  assert.equal(kstMonth("2026-10-31T14:59:00Z"), "2026-10");
  assert.equal(kstMonth("garbage"), null);
});

test("expert and customer numbers match on the same single-run fixture", () => {
  const rows = [
    row({ prompt_id: "a", runs: 12, mention_count: 7, recommendation_count: 3 }),
    row({ prompt_id: "b", runs: 8, mention_count: 2, recommendation_count: 5 }),
    row({ prompt_id: "c", category_code: "BRAND_ONLY", runs: 9, mention_count: 9 }),
  ];
  const m = mergeMonthlyRuns([rows], { month: "2026-11" });
  // 전문가 화면이 쓰는 지표 계산 함수(METRIC_COMPUTORS.mention / 핵심 지표 추천률)를 같은 행에 적용한다.
  const neutralRows = rows.filter((r) => r.category_code === "NEUTRAL");
  const sum = (f: (r: ByPrompt) => { successes: number; n: number }) =>
    neutralRows.reduce((acc, r) => ({ k: acc.k + f(r).successes, n: acc.n + f(r).n }), { k: 0, n: 0 });
  const mention = sum((r) => METRIC_COMPUTORS.mention.compute(r));
  const reco = sum((r) => coreMetric(r));
  assert.deepEqual([m.mentionRate.successes, m.mentionRate.n], [mention.k, mention.n]);
  assert.deepEqual([m.recommendRate.successes, m.recommendRate.n], [reco.k, reco.n]);
});

test("pickHeadline: latest measured month, older fallback, first vs unavailable", () => {
  const empty = (m: string) => mergeMonthlyRuns([], { month: m });
  const none = pickHeadline([empty("2026-11"), empty("2026-10")]);
  assert.equal(none.current, null);
  const first = pickHeadline([summaryOf(5, 100, "2026-11"), empty("2026-10"), empty("2026-09")]);
  assert.equal(first.comparison.status, "first");
  const older = pickHeadline([empty("2026-11"), summaryOf(5, 100, "2026-10"), empty("2026-09")]);
  assert.equal(older.showingOlder, true);
  assert.equal(older.current?.month, "2026-10");
  const gap = pickHeadline([summaryOf(5, 100, "2026-11"), empty("2026-10"), summaryOf(5, 100, "2026-09")]);
  assert.equal(gap.comparison.status, "unavailable");
});

const stamp = (id: string, at: string) => ({ run_id: id, published_at: at });

test("republish within 7 days keeps only the latest per slot; max two per month", () => {
  const picked = pickMeasurementSlots([
    stamp("r1", "2026-11-01T01:00:00Z"),
    stamp("r1b", "2026-11-02T01:00:00Z"), // 재발행
    stamp("r2", "2026-11-16T01:00:00Z"),
  ]);
  assert.deepEqual(picked.map((r) => r.run_id), ["r1b", "r2"]);
  const three = pickMeasurementSlots([
    stamp("a", "2026-11-01T00:00:00Z"),
    stamp("b", "2026-11-10T00:00:00Z"),
    stamp("c", "2026-11-20T00:00:00Z"),
  ]);
  assert.deepEqual(three.map((r) => r.run_id), ["b", "c"]);
  // 7일 이상 떨어진 두 회차는 둘 다 남는다.
  assert.equal(pickMeasurementSlots([stamp("a", "2026-11-01T00:00:00Z"), stamp("b", "2026-11-16T00:00:00Z")]).length, 2);
});

test("mergeMonthlyRuns never uses more than two runs", () => {
  const m = mergeMonthlyRuns([[row()], [row()], [row()]], { month: "2026-11" });
  assert.equal(m.runsUsed, 2);
  assert.equal(m.n, 20);
});

test("mismatched question sets are not merged; latest set only, month partial", () => {
  const old = [row({ prompt_id: "x" }), row({ prompt_id: "y" })];
  const latest = [row({ prompt_id: "x" }), row({ prompt_id: "z" })];
  const m = mergeMonthlyRuns([old, latest], { month: "2026-11" });
  assert.equal(m.runsUsed, 1);
  assert.equal(m.runsMismatched, 1);
  assert.equal(m.partial, true);
  assert.equal(m.n, 20);
  assert.equal(m.questionCount, 2);
  const same = mergeMonthlyRuns([latest, latest], { month: "2026-11" });
  assert.equal(same.runsUsed, 2);
  assert.equal(same.questionCount, 2);
  assert.equal(same.n, 40);
});

test("engine rows follow the same run selection as the headline", () => {
  const m = mergeMonthlyRuns([[row({ prompt_id: "x" })], [row({ prompt_id: "z" })]], {
    month: "2026-11",
    engineRuns: { openai: [[row({ runs: 100, mention_count: 100 })], [row({ runs: 5, mention_count: 1 })]] },
  });
  assert.equal(m.byEngine.openai.n, 5);
});

test("callCountsFromManifest: failures exclude AI Overview empties", () => {
  const manifest = JSON.stringify({
    engines: {
      openai: { planned_calls: 100, success_calls: 90, status_counts: { error: 10 } },
      searchapi: { planned_calls: 50, success_calls: 40, status_counts: { empty: 6 } },
    },
  });
  assert.deepEqual(callCountsFromManifest(manifest), { failed: 14, absent: 6 });
  assert.deepEqual(callCountsFromManifest(null), { failed: 0, absent: 0 });
  assert.deepEqual(callCountsFromManifest("not json"), { failed: 0, absent: 0 });
  assert.deepEqual(callCountsFromManifest(JSON.stringify({ engines: [] })), { failed: 0, absent: 0 });
});

function deps(over: Partial<MonthlyDeps> & { rowsByRun: Record<string, ByPrompt[]> }): MonthlyDeps {
  const manifests: Record<string, string> = {
    ok1: JSON.stringify({ engines: { openai: { planned_calls: 10, success_calls: 8 } } }),
    ok2: JSON.stringify({ engines: { openai: { planned_calls: 10, success_calls: 10 } } }),
    broken: JSON.stringify({ engines: { openai: { planned_calls: 10, success_calls: 0 } } }),
  };
  return {
    isDb: () => true,
    listRuns: async () => [],
    rowsForScope: async (_b, ids, scope) =>
      new Map(ids.filter((id) => scope === "all" && over.rowsByRun[id]).map((id) => [id, over.rowsByRun[id]])),
    manifest: async (_b, id) => manifests[id] ?? null,
    currentFiles: async () => null,
    ...over,
  };
}

test("loadMonthlySummaries groups by KST month, dedupes reruns, and does not carry forward", async () => {
  const d = deps({
    rowsByRun: { ok1: [row({ runs: 10, mention_count: 2 })], ok2: [row({ runs: 10, mention_count: 4 })] },
    listRuns: async () => [
      stamp("ok1", "2026-11-01T01:00:00Z"),
      stamp("ok2", "2026-11-16T01:00:00Z"),
      stamp("old", "2026-09-10T01:00:00Z"), // 10월 비어 있음, 9월은 읽지 못함
    ],
  });
  const [nov, oct, sep] = await loadMonthlySummaries("b", 3, new Date("2026-11-20T00:00:00Z"), d);
  assert.equal(nov.month, "2026-11");
  assert.equal(nov.n, 20);
  assert.equal(nov.mentionRate.successes, 6);
  assert.equal(nov.failed, 2);
  assert.equal(oct.notMeasured, true);
  assert.equal(sep.notMeasured, true);
});

test("a run whose all-scope read fails adds neither rows nor manifest counts", async () => {
  const d = deps({
    rowsByRun: { ok1: [row()] },
    listRuns: async () => [stamp("ok1", "2026-11-01T01:00:00Z"), stamp("broken", "2026-11-16T01:00:00Z")],
  });
  const [nov] = await loadMonthlySummaries("b", 1, new Date("2026-11-20T00:00:00Z"), d);
  assert.equal(nov.runsUsed, 1);
  assert.equal(nov.runsMissed, 1);
  assert.equal(nov.failed, 2); // broken 의 10건은 더하지 않는다
  assert.equal(nov.partial, true);
});

test("loadMonthlySummaries files mode uses the current artifact for its KST month only", async () => {
  const d = deps({
    rowsByRun: {},
    isDb: () => false,
    currentFiles: async () => ({ auditEnd: "2026-11-05T05:35:25Z", rows: [row()] }),
  });
  const [nov, oct] = await loadMonthlySummaries("b", 2, new Date("2026-11-20T00:00:00Z"), d);
  assert.equal(nov.n, 10);
  assert.equal(oct.notMeasured, true);
});

test("categories merge across runs and never touch the headline", () => {
  const run = [
    row(),
    row({ prompt_id: "b", category_code: "BRAND_ONLY", runs: 4, positive_count: 2, neutral_count: 1, negative_count: 0, insufficient_info_count: 1 }),
    row({ prompt_id: "c1", category_code: "COMP_ONLY", target_competitor: "가내과", runs: 6, surfaced_count: 1, co_mentioned_count: 1, not_surfaced_count: 4 }),
    row({ prompt_id: "c2", category_code: "COMP_ONLY", target_competitor: "나내과", runs: 6, surfaced_count: 0, co_mentioned_count: 0, not_surfaced_count: 6 }),
    row({ prompt_id: "h", category_code: "H2H", target_competitor: "가내과", runs: 6, wins: 1, losses: 2, draws: 2 }),
    row({ prompt_id: "h0", category_code: "H2H", target_competitor: "다내과", runs: 3, wins: 0, losses: 0, draws: 0 }),
  ];
  const s = mergeMonthlyRuns([run, run], { month: "2026-11" });
  assert.equal(s.n, 20);
  const c = s.categories;
  assert.deepEqual(c.questionMix, { neutral: 1, brandOnly: 1, compOnly: 2, headToHead: 2 });
  assert.equal(c.reputation.asked, 8);
  assert.equal(c.reputation.insufficient, 2);
  // 분모는 말투가 판정된 응답뿐이다.
  assert.equal(c.reputation.positiveRate.n, 6);
  assert.equal(c.reputation.positiveRate.successes, 4);
  // 단독과 함께 나온 경우를 합친다.
  assert.equal(c.alternative.rate.successes, 4);
  assert.equal(c.alternative.rate.n, 24);
  assert.deepEqual(c.alternative.byCompetitor, [{ name: "가내과", n: 12, hits: 4 }, { name: "나내과", n: 12, hits: 0 }]);
  // 판정이 없는 비교는 분모에서 빠지고 목록에도 없다.
  assert.equal(c.headToHead.rate.n, 10);
  assert.equal(c.headToHead.theirs, 4);
  assert.equal(c.headToHead.neither, 4);
  assert.deepEqual(c.headToHead.byCompetitor, [{ name: "가내과", n: 10, hits: 2 }]);
});

test("a run left out of the headline is left out of the categories", () => {
  const brand = (id: string) => row({ prompt_id: id, category_code: "BRAND_ONLY", runs: 2, positive_count: 2 });
  const older = [row({ prompt_id: "old" }), brand("b")];
  const latest = [row({ prompt_id: "new" }), brand("b")];
  const s = mergeMonthlyRuns([older, latest], { month: "2026-11" });
  assert.equal(s.runsMismatched, 1);
  assert.equal(s.categories.reputation.asked, 2);
});

test("a metric below the sample floor is not compared with last month", () => {
  const first = { status: "first", delta: 0 } as const;
  const big = (hits: number) => wilsonCI95(hits, 100);
  assert.equal(compareMetric(wilsonCI95(6, 6), null, first), null);
  assert.equal(compareMetric(big(90), wilsonCI95(1, 6), first), null);
  assert.deepEqual(compareMetric(big(50), null, first), first);
  assert.equal(compareMetric(big(90), big(20), first)?.status, "up");
  assert.equal(compareMetric(big(50), big(50), first)?.status, "no_change");
});
