import path from "node:path";
import { readCsv } from "../csv";
import { CompOnlyByCompetitorSchema, type CompOnlyByCompetitor } from "@/types";
import { compactFromIso, compactToLabel, type PromptTrendPoint } from "./prompt";
import { COMP_TREND_ALL } from "../constants";
import { listArtifactDirNames } from "../runs/artifacts";
import { getRunMetricsForRuns, listPublishedRuns, parseDbRunPath } from "../runs";

// 경쟁사별 "대안 노출률(소환+공동)" 회차 추이.
// 데이터 출처: history/<ts>/dashboard/comp_only_by_competitor.csv 들 + 라이브 현재 rows.
// 반환: 경쟁사명 → 시점 오름차순 PromptTrendPoint[], "전체" 키(모든 경쟁사 합산) 포함.
export { COMP_TREND_ALL };

function exposed(r: CompOnlyByCompetitor): { value: number; successes: number; n: number } {
  const successes = r.surfaced_count + r.co_mentioned_count;
  const n = r.total_rows;
  return { value: n > 0 ? (successes / n) * 100 : 0, successes, n };
}

function aggregate(rows: CompOnlyByCompetitor[]): { value: number; successes: number; n: number } {
  const successes = rows.reduce((s, r) => s + r.surfaced_count + r.co_mentioned_count, 0);
  const n = rows.reduce((s, r) => s + r.total_rows, 0);
  return { value: n > 0 ? (successes / n) * 100 : 0, successes, n };
}

function parseCompRows(payload: unknown): CompOnlyByCompetitor[] {
  const csv = (payload as { csv?: { comp_only_by_competitor?: unknown[] } } | null)?.csv;
  return (csv?.comp_only_by_competitor ?? [])
    .map((row) => CompOnlyByCompetitorSchema.safeParse(row))
    .filter((row): row is { success: true; data: CompOnlyByCompetitor } => row.success)
    .map((row) => row.data);
}

export async function loadCompCompetitorTrends(
  dashboardDir: string,
  liveRows: CompOnlyByCompetitor[],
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
    const out: Record<string, PromptTrendPoint[]> = {};
    const add = (key: string, ts: string, m: { value: number; successes: number; n: number }) => {
      (out[key] ??= []).push({
        timestamp: ts,
        label: compactToLabel(ts),
        value: m.value,
        successes: m.successes,
        n: m.n,
      });
    };

    for (const runId of runIds.sort()) {
      const rows = parseCompRows(metrics.get(runId)?.payload);
      for (const r of rows) add(r.target_competitor, runId, exposed(r));
      if (rows.length) add(COMP_TREND_ALL, runId, aggregate(rows));
    }

    for (const r of liveRows) add(r.target_competitor, liveTs, exposed(r));
    if (liveRows.length) add(COMP_TREND_ALL, liveTs, aggregate(liveRows));

    for (const key of Object.keys(out)) {
      out[key].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    }
    return out;
  }

  const historyDir = path.join(dashboardDir, "..", "history");
  const entries = await listArtifactDirNames(historyDir);
  entries.sort();

  const liveTs = compactFromIso(auditEnd) ?? "current";
  const out: Record<string, PromptTrendPoint[]> = {};
  const add = (key: string, ts: string, m: { value: number; successes: number; n: number }) => {
    (out[key] ??= []).push({
      timestamp: ts,
      label: compactToLabel(ts),
      value: m.value,
      successes: m.successes,
      n: m.n,
    });
  };

  for (const entry of entries) {
    if (entry === liveTs) continue; // 같은 시점 박제는 라이브로 대체
    const rows = await readCsv(
      path.join(historyDir, entry, "dashboard", "comp_only_by_competitor.csv"),
      CompOnlyByCompetitorSchema,
    );
    if (!rows) continue;
    for (const r of rows) add(r.target_competitor, entry, exposed(r));
    add(COMP_TREND_ALL, entry, aggregate(rows));
  }

  for (const r of liveRows) add(r.target_competitor, liveTs, exposed(r));
  if (liveRows.length) add(COMP_TREND_ALL, liveTs, aggregate(liveRows));

  for (const key of Object.keys(out)) {
    out[key].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }
  return out;
}
