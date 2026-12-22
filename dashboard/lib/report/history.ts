import path from "node:path";
import { cache as reactCache } from "react";
import { z } from "zod";
import { AuditMetadataSchema, NeutralBrandRankingSchema, SummarySchema } from "@/types";
import { listArtifactDirNames, readArtifactText } from "../runs/artifacts";
import { getRunMetricsForRuns, listPublishedRuns, parseDbRunPath } from "../runs";
import { sanitizeBrandRanking } from "../brands/entities";

function cacheForRequest<CachedFunction extends Function>(fn: CachedFunction): CachedFunction {
  return typeof reactCache === "function" ? reactCache(fn) : fn;
}

// 회차 간 델타 계산용 — 카드/랭킹의 핵심 metric만 박제.
// CategoryCard·NeutralBrandRanking 전체 row를 저장하면 옛 회차도 풍부한 비교가 됨.
const SnapshotCardSchema = z.object({
  category_code: z.string(),
  primary_metric_value: z.number().default(0),
  primary_metric_count: z.number().default(0),
  effective_primary_value: z.number().default(0),
  effective_primary_count: z.number().default(0),
  effective_denom: z.number().default(0),
  secondary_metric_value: z.number().default(0),
  extra_metric_value: z.string().default(""),
  // W2: 패널 보정 델타의 분산 전파용 — capture-snapshot 이 신규 회차부터 박제.
  // 구 스냅샷엔 없음(null) → 소비 측이 분모/현재 회차 값으로 폴백.
  primary_metric_denom: z.number().nullable().optional().default(null),
  primary_metric_n_eff: z.number().nullable().optional().default(null),
  effective_n_eff: z.number().nullable().optional().default(null),
});

const SnapshotLeaderSchema = z.object({
  category_code: z.enum(["NEUTRAL", "COMP_ONLY"]),
  brand: z.string(),
  share: z.number(),
  is_ours: z.boolean(),
  our_rank: z.number().nullable().optional(),
});

export const SnapshotSchema = z.object({
  timestamp: z.string(),
  brand_name: z.string().optional().default(""),
  audit_metadata: AuditMetadataSchema.optional(),
  summary: SummarySchema.optional(),
  // R2: 카드 델타용 — 옛 스키마와 호환을 위해 모두 optional
  category_cards: z.array(SnapshotCardSchema).optional().default([]),
  leaders: z.array(SnapshotLeaderSchema).optional().default([]),
});
export type Snapshot = z.infer<typeof SnapshotSchema>;
export type SnapshotCard = z.infer<typeof SnapshotCardSchema>;
export type SnapshotLeader = z.infer<typeof SnapshotLeaderSchema>;

// audit_end (ISO 또는 "YYYY-MM-DDTHH:mm:ss…") → "YYYYMMDD-HHMMSS"
// capture-snapshot 의 toCompactTimestamp 와 동일 로직 — self-snapshot 비교용.
function compactTimestampFromIso(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

const MetricPayloadSchema = z.object({
  summary: SummarySchema.optional(),
  csv: z
    .object({
      category_cards: z.array(z.unknown()).optional(),
    })
    .passthrough()
    .optional()
    .default({}),
  json: z
    .object({
      neutral_brand_ranking: z.unknown().optional(),
      comp_only_brand_ranking: z.unknown().optional(),
    })
    .passthrough()
    .optional()
    .default({}),
});

function leadersFromRanking(value: unknown, categoryCode: "NEUTRAL" | "COMP_ONLY"): SnapshotLeader[] {
  const parsed = NeutralBrandRankingSchema.safeParse(value);
  if (!parsed.success) return [];
  const ranking = sanitizeBrandRanking(parsed.data);
  return (ranking?.rows ?? []).slice(0, 5).map((row) => ({
    category_code: categoryCode,
    brand: row.brand,
    share: row.share,
    is_ours: row.is_ours,
    our_rank: row.is_ours ? row.rank : null,
  }));
}

async function loadHistoryInner(
  brandDir: string,
  options: { currentAuditEnd?: string | null } = {},
): Promise<Snapshot[]> {
  const db = parseDbRunPath(brandDir);
  if (db) {
    const runs = await listPublishedRuns(db.brand);
    if (runs.length === 0) return [];
    const currentCompact = compactTimestampFromIso(options.currentAuditEnd ?? null);
    const metrics = await getRunMetricsForRuns(db.brand, runs.map((run) => run.run_id), db.scope ?? "primary");
    const snapshots: Snapshot[] = [];
    for (const run of runs) {
      if (run.run_id === db.runId || (currentCompact && run.run_id === currentCompact)) continue;
      const metric = metrics.get(run.run_id);
      if (!metric) continue;
      const payload = MetricPayloadSchema.safeParse(metric.payload);
      if (!payload.success) continue;
      const summary = payload.data.summary;
      const cards = (summary?.category_cards ?? payload.data.csv.category_cards ?? [])
        .map((card) => SnapshotCardSchema.safeParse(card))
        .filter((card): card is z.SafeParseSuccess<SnapshotCard> => card.success)
        .map((card) => card.data);
      const leaders: SnapshotLeader[] = [
        ...leadersFromRanking(payload.data.json.neutral_brand_ranking, "NEUTRAL"),
        ...leadersFromRanking(payload.data.json.comp_only_brand_ranking, "COMP_ONLY"),
      ];
      const parsed = SnapshotSchema.safeParse({
        timestamp: run.run_id,
        brand_name: summary?.brand_name ?? "",
        audit_metadata: summary?.audit_metadata,
        summary,
        category_cards: cards,
        leaders,
      });
      if (parsed.success) snapshots.push(parsed.data);
    }
    return snapshots.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  const historyDir = path.join(brandDir, "..", "history");
  const entries = await listArtifactDirNames(historyDir);
  if (entries.length === 0) return [];

  // R3-A: 현재 audit과 같은 timestamp 의 snapshot은 self-snapshot. "vs 자기 자신" 비교는 의미 없으니 제외.
  const currentCompact = compactTimestampFromIso(options.currentAuditEnd ?? null);

  const snapshots: Snapshot[] = [];
  for (const entry of entries) {
    const snapPath = path.join(historyDir, entry, "snapshot.json");
    try {
      const raw = await readArtifactText(snapPath);
      if (!raw) continue;
      const parsed = SnapshotSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) continue;
      if (currentCompact && parsed.data.timestamp === currentCompact) {
        // self-snapshot — skip
        continue;
      }
      snapshots.push(parsed.data);
    } catch {
      // skip malformed snapshots; new schema is incompatible with old snapshots
    }
  }
  return snapshots.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

const loadHistoryForRequest = cacheForRequest(async (
  brandDir: string,
  currentAuditEnd: string | null,
): Promise<Snapshot[]> => {
  return loadHistoryInner(brandDir, { currentAuditEnd });
});

export async function loadHistory(
  brandDir: string,
  options: { currentAuditEnd?: string | null } = {},
): Promise<Snapshot[]> {
  return loadHistoryForRequest(brandDir, options.currentAuditEnd ?? null);
}

export interface KpiDelta {
  current: number;
  previous: number | null;
  delta: number | null;
  direction: "up" | "down" | "flat" | null;
}

export function computeDelta(current: number, previous: number | null): KpiDelta {
  if (previous === null || !Number.isFinite(previous)) {
    return { current, previous: null, delta: null, direction: null };
  }
  const delta = current - previous;
  const eps = 0.05;
  return {
    current,
    previous,
    delta,
    direction: Math.abs(delta) < eps ? "flat" : delta > 0 ? "up" : "down",
  };
}
