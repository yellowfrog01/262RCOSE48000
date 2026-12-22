import path from "node:path";
import { readCsv } from "../csv";
import { ByPromptSchema, type ByPrompt } from "@/types";
import { compactFromIso, compactToLabel, type PromptTrendPoint } from "./prompt";
import { listArtifactDirNames } from "../runs/artifacts";
import { getRunMetricsForRuns, listPublishedRuns, parseDbRunPath } from "../runs";
import { loadByPromptRowsForMetric } from "../runs/by-prompt-artifacts";

// 자사 인식 정확도(= BRAND_ONLY 정상응답률, 정보부족·회피 제외) 회차 추이.
// 데이터 출처: history/<ts>/dashboard/by_prompt.csv 들 + 라이브 현재 rows. 기존 측정값 재사용.
function recognitionFrom(rows: ByPrompt[]): { value: number; successes: number; n: number } {
  const brandOnly = rows.filter((r) => r.category_code === "BRAND_ONLY");
  const n = brandOnly.reduce((s, r) => s + r.runs, 0);
  const successes = brandOnly.reduce(
    (s, r) => s + Math.max(0, r.runs - r.insufficient_info_count - r.evasion_count),
    0,
  );
  return { value: n > 0 ? (successes / n) * 100 : 0, successes, n };
}

export async function loadRecognitionTrend(
  dashboardDir: string,
  liveRows: ByPrompt[],
  auditEnd: string | null | undefined,
): Promise<PromptTrendPoint[]> {
  const db = parseDbRunPath(dashboardDir);
  if (db) {
    const liveTs = compactFromIso(auditEnd) ?? db.runId;
    const runs = await listPublishedRuns(db.brand);
    const runIds = runs
      .map((run) => run.run_id)
      .filter((runId) => runId !== db.runId && runId !== liveTs);
    const metrics = await getRunMetricsForRuns(db.brand, runIds, db.scope ?? "primary");
    const points: PromptTrendPoint[] = [];
    for (const runId of runIds.sort()) {
      const metric = metrics.get(runId);
      const m = recognitionFrom(metric ? await loadByPromptRowsForMetric(db.brand, metric) : []);
      if (m.n <= 0) continue;
      points.push({ timestamp: runId, label: compactToLabel(runId), value: m.value, successes: m.successes, n: m.n });
    }
    const live = recognitionFrom(liveRows);
    if (live.n > 0) {
      points.push({ timestamp: liveTs, label: compactToLabel(liveTs), value: live.value, successes: live.successes, n: live.n });
    }
    return points.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  const historyDir = path.join(dashboardDir, "..", "history");
  const entries = await listArtifactDirNames(historyDir);
  entries.sort();

  const liveTs = compactFromIso(auditEnd) ?? "current";
  const points: PromptTrendPoint[] = [];

  for (const entry of entries) {
    if (entry === liveTs) continue; // 같은 시점 박제는 라이브로 대체
    const rows = await readCsv(
      path.join(historyDir, entry, "dashboard", "by_prompt.csv"),
      ByPromptSchema,
    );
    if (!rows) continue;
    const m = recognitionFrom(rows);
    if (m.n <= 0) continue;
    points.push({ timestamp: entry, label: compactToLabel(entry), value: m.value, successes: m.successes, n: m.n });
  }

  const live = recognitionFrom(liveRows);
  if (live.n > 0) {
    points.push({ timestamp: liveTs, label: compactToLabel(liveTs), value: live.value, successes: live.successes, n: live.n });
  }

  points.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return points;
}
