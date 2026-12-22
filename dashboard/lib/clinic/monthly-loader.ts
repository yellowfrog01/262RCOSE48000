/**
 * 월 합산 로더(서버 전용). 발행된 회차만 본다. IO 는 deps 로 주입 가능(테스트).
 *
 * 읽는 곳: 회차별 by_prompt — 전체 범위("all")와 엔진별 범위(openai·gemini·searchapi)는
 * getRunMetricsForRuns + loadByPromptRowsForMetric(전문가 화면 추이와 같은 경로).
 * 실패·미노출 건수는 회차 manifest.json(없으면 0). 전체 범위를 못 읽은 회차의 manifest 는 더하지 않는다.
 * 달 배정은 발행 시각의 KST 월, 한 달에 측정 슬롯당 최신 1회만(pickMeasurementSlots).
 * 회차를 못 읽으면 빈 배열 -> "측정 못 함". 다른 회차 값을 끌어오지 않는다.
 * files 백엔드에는 회차 목록이 없어 현재 산출물 하나를 그 달 한 회차로 본다(개발용).
 */
import type { ByPrompt } from "@/types";
import {
  callCountsFromManifest,
  kstMonth,
  mergeMonthlyRuns,
  pickMeasurementSlots,
  shiftMonth,
  type MonthlySummary,
  type RunStamp,
} from "./monthly-metrics";

export const CLINIC_ENGINES = ["openai", "gemini", "searchapi"] as const;

export interface MonthlyDeps {
  isDb(): boolean;
  listRuns(brand: string): Promise<RunStamp[]>;
  /** 범위별 회차 행. 못 읽은 회차는 맵에 넣지 않는다. */
  rowsForScope(brand: string, runIds: string[], scope: string): Promise<Map<string, ByPrompt[]>>;
  manifest(brand: string, runId: string): Promise<string | null>;
  /** files 백엔드: 현재 산출물 */
  currentFiles(brand: string): Promise<{ auditEnd: string | null; rows: ByPrompt[] } | null>;
}

async function defaultDeps(): Promise<MonthlyDeps> {
  const [runs, byPrompt, data] = await Promise.all([
    import("../runs"),
    import("../runs/by-prompt-artifacts"),
    import("../report/data"),
  ]);
  return {
    isDb: () => runs.isDbBackend(),
    listRuns: async (brand) => (await runs.listPublishedRuns(brand)).map((r) => ({ run_id: r.run_id, published_at: r.published_at })),
    rowsForScope: async (brand, runIds, scope) => {
      const out = new Map<string, ByPrompt[]>();
      const metrics = await runs.getRunMetricsForRuns(brand, runIds, scope).catch(() => new Map());
      await Promise.all(
        runIds.map(async (id) => {
          const metric = metrics.get(id);
          if (!metric) return;
          try {
            out.set(id, await byPrompt.loadByPromptRowsForMetric(brand, metric));
          } catch (error) {
            console.error(`[clinic-monthly] ${brand}/${id} ${scope} unreadable`, error);
          }
        }),
      );
      return out;
    },
    manifest: (brand, runId) => runs.readRunArtifact(brand, runId, "manifest.json").catch(() => null),
    currentFiles: async (brand) => {
      const d = await data.loadBrandData(brand, null, null, {
        includeCitationSummary: false,
        includeParsedEnrichment: false,
      }).catch(() => null);
      return d?.byPrompt ? { auditEnd: d.auditMetadata?.audit_end ?? null, rows: d.byPrompt } : null;
    },
  };
}

async function loadDbMonth(deps: MonthlyDeps, brand: string, month: string, ids: string[]): Promise<MonthlySummary> {
  const [all, ...perEngine] = await Promise.all([
    deps.rowsForScope(brand, ids, "all"),
    ...CLINIC_ENGINES.map((engine) => deps.rowsForScope(brand, ids, engine)),
  ]);
  const readable = ids.filter((id) => (all.get(id) ?? []).length > 0);
  const counts = await Promise.all(readable.map(async (id) => callCountsFromManifest(await deps.manifest(brand, id))));
  const engineRuns: Record<string, ByPrompt[][]> = {};
  CLINIC_ENGINES.forEach((engine, i) => {
    engineRuns[engine] = ids.map((id) => perEngine[i].get(id) ?? []);
  });
  return mergeMonthlyRuns(
    ids.map((id) => all.get(id) ?? []),
    {
      month,
      failed: counts.reduce((s, c) => s + c.failed, 0),
      absent: counts.reduce((s, c) => s + c.absent, 0),
      engineRuns,
    },
  );
}

/** 최근 n 개 달력 월(KST), 최신이 앞. 이번 달 포함, 회차가 없는 달은 notMeasured. */
export async function loadMonthlySummaries(
  brand: string,
  n = 2,
  now: Date = new Date(),
  injected?: MonthlyDeps,
): Promise<MonthlySummary[]> {
  const deps = injected ?? (await defaultDeps());
  const thisMonth = kstMonth(now.toISOString()) as string;
  const months = Array.from({ length: n }, (_, i) => shiftMonth(thisMonth, i));

  if (!deps.isDb()) {
    const cur = await deps.currentFiles(brand);
    const month = kstMonth(cur?.auditEnd ?? null);
    return months.map((m) => mergeMonthlyRuns(month === m && cur ? [cur.rows] : [], { month: m }));
  }

  const published = await deps.listRuns(brand);
  return Promise.all(
    months.map(async (month) => {
      const inMonth = published.filter((r) => kstMonth(r.published_at) === month);
      const ids = pickMeasurementSlots(inMonth).map((r) => r.run_id);
      if (ids.length === 0) return mergeMonthlyRuns([], { month });
      return loadDbMonth(deps, brand, month, ids);
    }),
  );
}
