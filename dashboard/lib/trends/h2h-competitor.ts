import path from "node:path";
import { readCsv } from "../csv";
import { H2HByCompetitorSchema, type H2HByCompetitor } from "@/types";
import { compactFromIso, compactToLabel } from "./prompt";
import { COMP_TREND_ALL } from "../constants";
import { listArtifactDirNames } from "../runs/artifacts";
import { getRunMetricsForRuns, listPublishedRuns, parseDbRunPath } from "../runs";

// 경쟁사별 직접 비교 회차 추이 — 승/무/패 구성(count)을 시점별로 보존.
// 데이터 출처: history/<ts>/dashboard/h2h_by_competitor.csv 들 + 라이브 현재 rows.
// 반환: 경쟁사명 → 시점 오름차순 H2HTrendPoint[], "전체" 키(모든 경쟁사 합산) 포함.

export interface H2HTrendPoint {
  timestamp: string;
  label: string;
  wins: number;
  draws: number;
  losses: number;
  total: number;
}

type Comp = { wins: number; draws: number; losses: number; total: number };

function row(r: H2HByCompetitor): Comp {
  return { wins: r.wins, draws: r.draws, losses: r.losses, total: r.total_rows };
}
function aggregate(rows: H2HByCompetitor[]): Comp {
  return {
    wins: rows.reduce((s, r) => s + r.wins, 0),
    draws: rows.reduce((s, r) => s + r.draws, 0),
    losses: rows.reduce((s, r) => s + r.losses, 0),
    total: rows.reduce((s, r) => s + r.total_rows, 0),
  };
}

function parseH2HRows(payload: unknown): H2HByCompetitor[] {
  const csv = (payload as { csv?: { h2h_by_competitor?: unknown[] } } | null)?.csv;
  return (csv?.h2h_by_competitor ?? [])
    .map((row) => H2HByCompetitorSchema.safeParse(row))
    .filter((row): row is { success: true; data: H2HByCompetitor } => row.success)
    .map((row) => row.data);
}

export async function loadH2HCompetitorTrends(
  dashboardDir: string,
  liveRows: H2HByCompetitor[],
  auditEnd: string | null | undefined,
): Promise<Record<string, H2HTrendPoint[]>> {
  const db = parseDbRunPath(dashboardDir);
  if (db) {
    const liveTs = compactFromIso(auditEnd) ?? db.runId;
    const runs = await listPublishedRuns(db.brand);
    const runIds = runs
      .map((run) => run.run_id)
      .filter((runId) => runId !== db.runId && runId !== liveTs);
    const metrics = await getRunMetricsForRuns(db.brand, runIds, db.scope ?? "primary");
    const out: Record<string, H2HTrendPoint[]> = {};
    const add = (key: string, ts: string, c: Comp) => {
      (out[key] ??= []).push({ timestamp: ts, label: compactToLabel(ts), ...c });
    };

    for (const runId of runIds.sort()) {
      const rows = parseH2HRows(metrics.get(runId)?.payload);
      for (const r of rows) add(r.target_competitor, runId, row(r));
      if (rows.length) add(COMP_TREND_ALL, runId, aggregate(rows));
    }

    for (const r of liveRows) add(r.target_competitor, liveTs, row(r));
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
  const out: Record<string, H2HTrendPoint[]> = {};
  const add = (key: string, ts: string, c: Comp) => {
    (out[key] ??= []).push({ timestamp: ts, label: compactToLabel(ts), ...c });
  };

  for (const entry of entries) {
    if (entry === liveTs) continue; // 같은 시점 박제는 라이브로 대체
    const rows = await readCsv(
      path.join(historyDir, entry, "dashboard", "h2h_by_competitor.csv"),
      H2HByCompetitorSchema,
    );
    if (!rows) continue;
    for (const r of rows) add(r.target_competitor, entry, row(r));
    add(COMP_TREND_ALL, entry, aggregate(rows));
  }

  for (const r of liveRows) add(r.target_competitor, liveTs, row(r));
  if (liveRows.length) add(COMP_TREND_ALL, liveTs, aggregate(liveRows));

  for (const key of Object.keys(out)) {
    out[key].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }
  return out;
}
