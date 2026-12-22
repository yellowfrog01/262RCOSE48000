/**
 * 병원 고객 화면의 월 합산 지표 — 순수 모듈(IO 없음).
 *
 * 규칙(ops/gate.py 와 같은 의미):
 * - 헤드라인 언급률·추천률은 NEUTRAL(브랜드를 지목하지 않은 질문) 행만 쓴다.
 * - 한 달 두 회차는 비율을 평균내지 않고 분자·분모를 합산한다.
 * - 비교는 윌슨 95% 구간이 겹치지 않을 때만 "변화"로 본다. 양쪽 표본 30 미만이면 비교하지 않는다.
 * - 못 읽은 회차·측정 안 한 달은 "측정 못 함"이다. 지난 값을 이월하지 않는다.
 * - 실패 응답과 AI Overview 미노출은 분모에 넣지 않는다(05 가 파싱 실패 행을 이미 뺀다). 건수는 따로 보여 준다.
 */
import type { ByPrompt } from "@/types";
import { wilsonCI95, type WilsonCI } from "../stats";

export type RateWithCi = WilsonCI;

export const NEUTRAL_CODE = "NEUTRAL";
/** ops/gate.py MIN_COMPARE_N 과 같은 값. */
export const MIN_COMPARE_N = 30;
/** 한 달에 도는 측정 횟수(15일 간격 2회). */
export const RUNS_PER_MONTH = 2;

export interface CompetitorCount {
  name: string;
  n: number;
  /** 평판 외 두 유형에서 우리 병원이 나온(또는 꼽힌) 횟수 */
  hits: number;
}

export interface MonthlyCategories {
  /** 유형별 질문 수(고유 prompt_id) */
  questionMix: { neutral: number; brandOnly: number; compOnly: number; headToHead: number };
  reputation: {
    /** 우리 병원 이름으로 물은 응답 수 */
    asked: number;
    positive: number;
    neutral: number;
    negative: number;
    insufficient: number;
    /** 분모는 AI가 병원을 어떻게 말했는지 판정된 응답(긍정+중립+부정) */
    positiveRate: RateWithCi;
  };
  /** 다른 병원 이름으로 물었을 때 우리 병원이 단독 또는 함께 나온 비율 */
  alternative: { rate: RateWithCi; byCompetitor: CompetitorCount[] };
  /** 분모는 판정된 비교(우리+상대+어느 쪽도 아님) */
  headToHead: { rate: RateWithCi; theirs: number; neither: number; byCompetitor: CompetitorCount[] };
}

export interface MonthlySummary {
  /** KST 기준 "YYYY-MM" */
  month: string;
  /** 헤드라인 분모(중립 질문 응답 수) */
  n: number;
  /** 실패·미실행 호출 수(분모 제외, 안내용) */
  failed: number;
  /** AI Overview 가 표시되지 않은 횟수(분모 제외, 안내용) */
  absent: number;
  mentionRate: RateWithCi;
  recommendRate: RateWithCi;
  byEngine: Record<string, RateWithCi>;
  /** 평판·다른 병원·직접 비교. 헤드라인과 같은 회차로 합산한다 */
  categories: MonthlyCategories;
  runsUsed: number;
  runsMissed: number;
  /** 질문 구성이 최신 회차와 달라 합산에서 뺀 회차 수 */
  runsMismatched: number;
  /** 합산에 쓴 중립 질문 수(고유 prompt_id) */
  questionCount: number;
  /** 두 회차를 못 채운 달 */
  partial: boolean;
  /** 이 달에 쓸 수 있는 회차가 하나도 없음 */
  notMeasured: boolean;
}

export interface MergeOptions {
  month: string;
  failed?: number;
  absent?: number;
  /** 엔진 코드별 회차 행(헤드라인과 같은 순서). 없으면 byEngine 은 비운다. */
  engineRuns?: Record<string, ByPrompt[][]>;
}

function neutral(rows: ByPrompt[]): ByPrompt[] {
  return rows.filter((r) => r.category_code === NEUTRAL_CODE);
}

function count(value: number | undefined): number {
  return Number.isFinite(value) && (value as number) > 0 ? (value as number) : 0;
}

function sumRates(runs: ByPrompt[][]): { mention: RateWithCi; recommend: RateWithCi; n: number } {
  let n = 0;
  let mention = 0;
  let reco = 0;
  for (const run of runs) {
    for (const r of neutral(run)) {
      n += count(r.runs);
      mention += count(r.mention_count);
      reco += count(r.recommendation_count);
    }
  }
  return { mention: wilsonCI95(mention, n), recommend: wilsonCI95(reco, n), n };
}

function addCompetitor(map: Map<string, CompetitorCount>, name: string, n: number, hits: number): void {
  const key = name.trim();
  if (!key) return;
  const cur = map.get(key) ?? { name: key, n: 0, hits: 0 };
  map.set(key, { name: key, n: cur.n + n, hits: cur.hits + hits });
}

function competitorList(map: Map<string, CompetitorCount>): CompetitorCount[] {
  return Array.from(map.values()).filter((c) => c.n > 0);
}

function sumCategories(runs: ByPrompt[][]): MonthlyCategories {
  const ids = { NEUTRAL: new Set<string>(), BRAND_ONLY: new Set<string>(), COMP_ONLY: new Set<string>(), H2H: new Set<string>() };
  const rep = { asked: 0, positive: 0, neutral: 0, negative: 0, insufficient: 0 };
  let altN = 0;
  let altHits = 0;
  const alt = new Map<string, CompetitorCount>();
  let ours = 0;
  let theirs = 0;
  let neither = 0;
  const h2h = new Map<string, CompetitorCount>();
  for (const r of runs.flat()) {
    if (r.category_code in ids) ids[r.category_code as keyof typeof ids].add(r.prompt_id);
    if (r.category_code === "BRAND_ONLY") {
      rep.asked += count(r.runs);
      rep.positive += count(r.positive_count);
      rep.neutral += count(r.neutral_count);
      rep.negative += count(r.negative_count);
      rep.insufficient += count(r.insufficient_info_count);
    } else if (r.category_code === "COMP_ONLY") {
      const hits = count(r.surfaced_count) + count(r.co_mentioned_count);
      altN += count(r.runs);
      altHits += hits;
      addCompetitor(alt, r.target_competitor, count(r.runs), hits);
    } else if (r.category_code === "H2H") {
      const [w, l, d] = [count(r.wins), count(r.losses), count(r.draws)];
      ours += w;
      theirs += l;
      neither += d;
      addCompetitor(h2h, r.target_competitor, w + l + d, w);
    }
  }
  return {
    questionMix: { neutral: ids.NEUTRAL.size, brandOnly: ids.BRAND_ONLY.size, compOnly: ids.COMP_ONLY.size, headToHead: ids.H2H.size },
    reputation: { ...rep, positiveRate: wilsonCI95(rep.positive, rep.positive + rep.neutral + rep.negative) },
    alternative: { rate: wilsonCI95(altHits, altN), byCompetitor: competitorList(alt) },
    headToHead: { rate: wilsonCI95(ours, ours + theirs + neither), theirs, neither, byCompetitor: competitorList(h2h) },
  };
}

function questionKey(run: ByPrompt[]): string {
  return Array.from(new Set(neutral(run).map((r) => r.prompt_id))).sort().join("\u0000");
}

/**
 * runs 는 오래된 것 -> 최신 순. 질문 구성(중립 prompt_id 집합)이 최신 회차와 같은 회차만 합산하고,
 * 다른 회차는 빼서 "일부 측정"으로 둔다. 한 달 최대 RUNS_PER_MONTH 회차(최신 우선)만 쓴다.
 */
export function mergeMonthlyRuns(runs: ByPrompt[][], opts: MergeOptions): MonthlySummary {
  const filled = runs.map((run, index) => ({ run, index })).filter(({ run }) => neutral(run).length > 0);
  const latestKey = filled.length ? questionKey(filled[filled.length - 1].run) : "";
  const matching = filled.filter(({ run }) => questionKey(run) === latestKey).slice(-RUNS_PER_MONTH);
  const mismatched = filled.length - filled.filter(({ run }) => questionKey(run) === latestKey).length;
  const used = matching.map(({ run }) => run);
  const { mention, recommend, n } = sumRates(used);
  const byEngine: Record<string, RateWithCi> = {};
  for (const [engine, engineRuns] of Object.entries(opts.engineRuns ?? {})) {
    byEngine[engine] = sumRates(matching.map(({ index }) => engineRuns[index] ?? [])).mention;
  }
  const questionCount = used.length ? new Set(used.flatMap((run) => neutral(run).map((r) => r.prompt_id))).size : 0;
  return {
    month: opts.month,
    n,
    failed: count(opts.failed),
    absent: count(opts.absent),
    mentionRate: mention,
    recommendRate: recommend,
    byEngine,
    categories: sumCategories(used),
    runsUsed: used.length,
    runsMissed: runs.length - filled.length,
    runsMismatched: mismatched,
    questionCount,
    partial: used.length < RUNS_PER_MONTH,
    notMeasured: used.length === 0 || n === 0,
  };
}

export interface RunStamp {
  run_id: string;
  published_at: string | null;
}

/** 같은 측정 주기로 보는 최대 간격. 15일 간격 측정과 재발행(재실행)을 가른다. */
export const SAME_CYCLE_DAYS = 7;

/**
 * 한 달 회차 중 측정 슬롯마다 최신 1회만 고른다(재발행 중복 합산 방지). 앞 회차와 7일 미만이면 같은 주기로
 * 보고 더 늦은 쪽만 남기며, 달 최대 2회차. 결과는 오래된 것 -> 최신 순.
 */
export function pickMeasurementSlots<T extends RunStamp>(runs: T[]): T[] {
  const dated = runs
    .map((r) => ({ r, t: Date.parse(r.published_at ?? "") }))
    .filter((x) => Number.isFinite(x.t))
    .sort((a, b) => a.t - b.t);
  const slots: Array<{ r: T; t: number }> = [];
  for (const cur of dated) {
    const last = slots[slots.length - 1];
    if (last && cur.t - last.t < SAME_CYCLE_DAYS * 86_400_000) slots[slots.length - 1] = cur;
    else slots.push(cur);
  }
  return slots.slice(-RUNS_PER_MONTH).map((x) => x.r);
}

export interface CallCounts {
  failed: number;
  absent: number;
}

const NOT_SHOWN_ENGINES = new Set(["searchapi"]);

/** 회차 manifest.json -> 실패·미실행 호출 수와 AI Overview 미표시 수(ops/gate.py 와 같은 정의). */
export function callCountsFromManifest(text: string | null): CallCounts {
  const zero = { failed: 0, absent: 0 };
  if (!text) return zero;
  try {
    const engines = (JSON.parse(text) as { engines?: Record<string, unknown> }).engines;
    if (!engines || typeof engines !== "object") return zero;
    let failed = 0;
    let absent = 0;
    for (const [engine, raw] of Object.entries(engines)) {
      const meta = (raw ?? {}) as { planned_calls?: number; success_calls?: number; status_counts?: Record<string, number> };
      const planned = Number(meta.planned_calls) || 0;
      const usable = Number(meta.success_calls) || 0;
      const notShown = NOT_SHOWN_ENGINES.has(engine) ? Number(meta.status_counts?.empty) || 0 : 0;
      absent += notShown;
      failed += Math.max(0, planned - usable - notShown);
    }
    return { failed, absent };
  } catch {
    return zero;
  }
}

export type CompareStatus = "first" | "no_change" | "up" | "down" | "unavailable";

export interface Comparison {
  status: CompareStatus;
  /** 퍼센트포인트 차이(현재 - 이전). first·unavailable 이면 0 */
  delta: number;
}

/** gate.py 와 같은 판정: 두 윌슨 구간이 겹치지 않으면 변화. 표본이 부족하면 변화 없음. */
export function compareRates(current: RateWithCi, previous: RateWithCi): Comparison {
  const delta = (current.point - previous.point) * 100;
  if (current.n < MIN_COMPARE_N || previous.n < MIN_COMPARE_N) return { status: "no_change", delta };
  if (current.low > previous.high) return { status: "up", delta };
  if (current.high < previous.low) return { status: "down", delta };
  return { status: "no_change", delta };
}

/**
 * 지표 하나의 지난달 비교. 어느 쪽이든 표본이 MIN_COMPARE_N 미만이면 null("표본 적음").
 * 지난달 값이 없으면 fallback(첫 측정 또는 비교할 수 없음)을 그대로 쓴다.
 */
export function compareMetric(current: RateWithCi, previous: RateWithCi | null, fallback: Comparison): Comparison | null {
  if (current.n < MIN_COMPARE_N) return null;
  if (!previous) return fallback;
  if (previous.n < MIN_COMPARE_N) return null;
  return compareRates(current, previous);
}

export function compareMonths(current: MonthlySummary, previous: MonthlySummary | null): Comparison {
  if (!previous) return { status: "first", delta: 0 };
  if (current.notMeasured || previous.notMeasured) return { status: "unavailable", delta: 0 };
  return compareRates(current.mentionRate, previous.mentionRate);
}

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** ISO 시각을 KST 달력 기준 "YYYY-MM" 으로. 읽을 수 없으면 null. */
export function kstMonth(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const d = new Date(t + KST_OFFSET_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** "YYYY-MM" 에서 k 달 전. */
export function shiftMonth(month: string, back: number): string {
  const [y, m] = month.split("-").map(Number);
  const idx = y * 12 + (m - 1) - back;
  return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, "0")}`;
}

export interface Headline {
  current: MonthlySummary | null;
  comparison: Comparison;
  /** 비교 대상인 바로 전 달. 측정이 없으면 null */
  previous: MonthlySummary | null;
  /** 이번 달 측정이 아직 없어 가장 최근 측정 달을 보여 주는 중 */
  showingOlder: boolean;
}

/**
 * 최신순 월 목록에서 화면에 올릴 달을 고른다. 가장 최근에 측정된 달이 헤드라인이고,
 * 그보다 더 오래된 측정 달이 하나도 없을 때만 "첫 측정"이다(중간에 비면 비교할 수 없음).
 */
export function pickHeadline(months: MonthlySummary[]): Headline {
  const idx = months.findIndex((m) => !m.notMeasured);
  if (idx < 0) return { current: null, comparison: { status: "first", delta: 0 }, previous: null, showingOlder: false };
  const current = months[idx];
  const later = months.slice(idx + 1);
  const next = later[0] ?? null;
  const hasEarlierData = later.some((m) => !m.notMeasured);
  const comparison = next && (!next.notMeasured || hasEarlierData) ? compareMonths(current, next) : compareMonths(current, null);
  return { current, comparison, previous: next && !next.notMeasured ? next : null, showingOlder: idx > 0 };
}
