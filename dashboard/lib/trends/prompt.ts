import path from "node:path";
import { readCsv } from "../csv";
import { ByPromptSchema, type ByPrompt } from "@/types";
import { coreMetric, METRIC_COMPUTORS } from "../prompts/metrics";
import { listArtifactDirNames } from "../runs/artifacts";
import { getRunMetricsForRuns, listPublishedRuns, parseDbRunPath } from "../runs";
import { loadByPromptRowsForMetric } from "../runs/by-prompt-artifacts";

// 프롬프트별 회차 추이 — capture-snapshot 이 박제한 history/<ts>/dashboard/by_prompt.csv 들을
// prompt_id(안정적 키)로 묶어 시계열로 만든다. 별도 집계 파일 없이 기존 CSV 만으로 구성.
// 지표는 유형별 핵심 지표(coreMetric)와 동일 — 테이블/상세와 일관.
export interface PromptTrendPoint {
  timestamp: string; // "YYYYMMDD-HHMMSS" (라이브는 audit_end 기반, 없으면 "current")
  label: string; // "M/D"
  value: number; // 핵심 지표 % (0~100)
  successes: number;
  n: number;
}

// "YYYYMMDD-HHMMSS" → "M/D"
export function compactToLabel(ts: string): string {
  if (ts.length < 8) return ts;
  return `${Number(ts.slice(4, 6))}/${Number(ts.slice(6, 8))}`;
}

// audit_end (ISO) → "YYYYMMDD-HHMMSS" (capture-snapshot 의 toCompactTimestamp 와 동일)
export function compactFromIso(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

// dashboardDir = .../results/dashboard → history 는 .../results/history.
// 반환: prompt_id → 시점 오름차순 PromptTrendPoint[]
export async function loadPromptTrend(
  dashboardDir: string,
): Promise<Map<string, PromptTrendPoint[]>> {
  const db = parseDbRunPath(dashboardDir);
  if (db) {
    const runs = await listPublishedRuns(db.brand);
    const runIds = runs.map((run) => run.run_id).filter((runId) => runId !== db.runId);
    const metrics = await getRunMetricsForRuns(db.brand, runIds, db.scope ?? "primary");
    const byPrompt = new Map<string, PromptTrendPoint[]>();
    for (const runId of runIds.sort()) {
      const metric = metrics.get(runId);
      const rows = metric ? await loadByPromptRowsForMetric(db.brand, metric) : [];
      for (const r of rows) {
        const m = coreMetric(r);
        const arr = byPrompt.get(r.prompt_id) ?? [];
        arr.push({
          timestamp: runId,
          label: compactToLabel(runId),
          value: m.value,
          successes: m.successes,
          n: m.n,
        });
        byPrompt.set(r.prompt_id, arr);
      }
    }
    for (const arr of byPrompt.values()) {
      arr.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    }
    return byPrompt;
  }

  const historyDir = path.join(dashboardDir, "..", "history");
  const entries = await listArtifactDirNames(historyDir);
  if (entries.length === 0) return new Map();
  entries.sort();

  const byPrompt = new Map<string, PromptTrendPoint[]>();
  for (const entry of entries) {
    const csvPath = path.join(historyDir, entry, "dashboard", "by_prompt.csv");
    const rows = await readCsv(csvPath, ByPromptSchema);
    if (!rows) continue; // 옛 스냅샷에 by_prompt.csv 가 없으면 skip
    for (const r of rows) {
      const m = coreMetric(r);
      const arr = byPrompt.get(r.prompt_id) ?? [];
      arr.push({
        timestamp: entry,
        label: compactToLabel(entry),
        value: m.value,
        successes: m.successes,
        n: m.n,
      });
      byPrompt.set(r.prompt_id, arr);
    }
  }
  for (const arr of byPrompt.values()) {
    arr.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }
  return byPrompt;
}

// 과거 박제 + 현재 회차(라이브)를 합쳐 단일 프롬프트 시리즈로. 현재는 항상 가장 오른쪽 점.
export function buildPromptSeries(
  past: PromptTrendPoint[],
  current: ByPrompt | undefined,
  auditEnd: string | null | undefined,
): PromptTrendPoint[] {
  if (!current) return past;
  const m = coreMetric(current);
  const ts = compactFromIso(auditEnd) ?? "current";
  const point: PromptTrendPoint = {
    timestamp: ts,
    label: compactToLabel(ts),
    value: m.value,
    successes: m.successes,
    n: m.n,
  };
  // 같은 timestamp 의 과거 박제(self-snapshot)가 있으면 라이브 현재로 대체.
  return [...past.filter((p) => p.timestamp !== ts), point].sort((a, b) =>
    a.timestamp.localeCompare(b.timestamp),
  );
}

// 한 프롬프트의 "지표별" 회차 추이 — 미니지표 클릭 시 그래프를 갈아끼우기 위함.
// history/<ts>/dashboard/by_prompt.csv 들에서 해당 prompt_id 행을 모아, 지표별로 시리즈를 만든다.
// 반환: metricKey → PromptTrendPoint[] (과거 스냅샷 + 라이브 현재, 시점 오름차순)
export async function loadPromptMetricTrends(
  dashboardDir: string,
  promptId: string,
  metricKeys: string[],
  current: ByPrompt | undefined,
  auditEnd: string | null | undefined,
): Promise<Record<string, PromptTrendPoint[]>> {
  const db = parseDbRunPath(dashboardDir);
  if (db) {
    const liveTs = compactFromIso(auditEnd) ?? db.runId;
    const runs = await listPublishedRuns(db.brand);
    const runIds = runs
      .map((run) => run.run_id)
      .filter((runId) => runId !== db.runId && runId !== liveTs);
    const metrics = await getRunMetricsForRuns(db.brand, runIds, db.scope ?? "primary");
    const snapshots: { ts: string; row: ByPrompt }[] = [];
    for (const runId of runIds.sort()) {
      const metric = metrics.get(runId);
      const row = metric
        ? (await loadByPromptRowsForMetric(db.brand, metric)).find((r) => r.prompt_id === promptId)
        : undefined;
      if (row) snapshots.push({ ts: runId, row });
    }

    const out: Record<string, PromptTrendPoint[]> = {};
    for (const key of metricKeys) {
      const def = METRIC_COMPUTORS[key];
      if (!def) continue;
      const points: PromptTrendPoint[] = snapshots.map((s) => {
        const m = def.compute(s.row);
        return { timestamp: s.ts, label: compactToLabel(s.ts), value: m.value, successes: m.successes, n: m.n };
      });
      if (current) {
        const m = def.compute(current);
        points.push({ timestamp: liveTs, label: compactToLabel(liveTs), value: m.value, successes: m.successes, n: m.n });
      }
      points.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
      out[key] = points;
    }
    return out;
  }

  const historyDir = path.join(dashboardDir, "..", "history");
  const entries = await listArtifactDirNames(historyDir);
  entries.sort();

  // 시점별 해당 프롬프트 행 수집 (history 한 번만 순회)
  const snapshots: { ts: string; row: ByPrompt }[] = [];
  for (const entry of entries) {
    const rows = await readCsv(path.join(historyDir, entry, "dashboard", "by_prompt.csv"), ByPromptSchema);
    if (!rows) continue;
    const row = rows.find((r) => r.prompt_id === promptId);
    if (row) snapshots.push({ ts: entry, row });
  }

  const liveTs = compactFromIso(auditEnd) ?? "current";
  const out: Record<string, PromptTrendPoint[]> = {};

  for (const key of metricKeys) {
    const def = METRIC_COMPUTORS[key];
    if (!def) continue;
    const points: PromptTrendPoint[] = snapshots
      .filter((s) => s.ts !== liveTs) // 같은 시점 박제는 라이브로 대체
      .map((s) => {
        const m = def.compute(s.row);
        return { timestamp: s.ts, label: compactToLabel(s.ts), value: m.value, successes: m.successes, n: m.n };
      });
    if (current) {
      const m = def.compute(current);
      points.push({ timestamp: liveTs, label: compactToLabel(liveTs), value: m.value, successes: m.successes, n: m.n });
    }
    points.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    out[key] = points;
  }
  return out;
}

// 테이블 델타용 — 각 프롬프트의 "직전 회차 핵심 지표 값" 맵.
// 라이브 현재를 끝점으로 붙인 시리즈에서 끝에서 두 번째 값. 회차가 1개뿐이면 null.
export function buildPrevValueMap(
  trend: Map<string, PromptTrendPoint[]>,
  current: ByPrompt[],
  auditEnd: string | null | undefined,
): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const r of current) {
    const series = buildPromptSeries(trend.get(r.prompt_id) ?? [], r, auditEnd);
    out[r.prompt_id] = series.length >= 2 ? series[series.length - 2].value : null;
  }
  return out;
}
