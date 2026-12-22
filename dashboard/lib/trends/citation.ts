import path from "node:path";
import { z } from "zod";
import { listArtifactDirNames, readArtifactText } from "../runs/artifacts";
import { listPublishedRuns, parseDbRunPath, readRunArtifact } from "../runs";

// 회차별 도메인 인용 추이 — capture-snapshot 이 history/<ts>/citation_trend.json 으로 박제.
const TrendSchema = z.object({
  timestamp: z.string(),
  total: z.number().default(0),
  domains: z.array(z.object({ domain: z.string(), count: z.number() })).default([]),
  brands: z.array(z.object({ brand: z.string(), count: z.number() })).default([]),
});

export interface CitationTrendPoint {
  timestamp: string;
  label: string; // "M/D"
  total: number;
  domains: { domain: string; count: number }[];
  brands?: { brand: string; count: number }[];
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
export async function loadCitationTrend(dashboardDir: string): Promise<CitationTrendPoint[]> {
  const db = parseDbRunPath(dashboardDir);
  if (db) {
    const runs = await listPublishedRuns(db.brand);
    const points: CitationTrendPoint[] = [];
    for (const run of runs) {
      if (run.run_id === db.runId) continue;
      try {
        const raw = await readRunArtifact(db.brand, run.run_id, "citation_trend.json");
        if (!raw) continue;
        const parsed = TrendSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          points.push({
            timestamp: parsed.data.timestamp,
            total: parsed.data.total,
            domains: parsed.data.domains,
            brands: parsed.data.brands,
            label: compactToLabel(parsed.data.timestamp),
          });
        }
      } catch {
        // publish 전 run은 citation_trend.json이 없을 수 있다. DB 모드에서는 재계산하지 않고 비워 둔다.
      }
    }
    return points.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  const historyDir = path.join(dashboardDir, "..", "history");
  const entries = await listArtifactDirNames(historyDir);
  const points: CitationTrendPoint[] = [];
  for (const entry of entries) {
    const p = path.join(historyDir, entry, "citation_trend.json");
    try {
      const raw = await readArtifactText(p);
      if (!raw) continue;
      const parsed = TrendSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        points.push({
          timestamp: parsed.data.timestamp,
          total: parsed.data.total,
          domains: parsed.data.domains,
          brands: parsed.data.brands,
          label: compactToLabel(parsed.data.timestamp),
        });
      }
    } catch {
      // 옛 스냅샷엔 citation_trend.json 이 없음 — skip
    }
  }
  return points.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

// 과거 박제 + 현재 회차(라이브)를 합쳐 추이 시리즈로. 현재는 항상 가장 오른쪽 점.
export function buildCitationSeries(
  past: CitationTrendPoint[],
  summary: { topDomains: { domain: string; count: number }[]; totalCitations: number } | null,
  auditEnd: string | null | undefined,
): CitationTrendPoint[] {
  if (!summary || !summary.totalCitations) return past;
  const ts = compactFromIso(auditEnd) ?? "current";
  const current: CitationTrendPoint = {
    timestamp: ts,
    label: compactToLabel(ts),
    total: summary.totalCitations,
    domains: [...summary.topDomains]
      .sort((a, b) => b.count - a.count)
      .slice(0, 15)
      .map((d) => ({ domain: d.domain, count: d.count })),
  };
  // 같은 timestamp 의 과거 박제가 있으면 라이브 현재로 대체.
  return [...past.filter((p) => p.timestamp !== ts), current].sort((a, b) =>
    a.timestamp.localeCompare(b.timestamp),
  );
}

// ── 브랜드별 인용 추이 (도넛 차트와 동일 CitationTrendPoint 재사용 — domains 필드에 브랜드를 담음) ──

// 과거 박제(brands) + 현재 회차(brandCitations)를 합쳐 시리즈로.
export function buildBrandSeries(
  past: CitationTrendPoint[],
  brandCitations: { brand: string; count: number }[] | undefined,
  auditEnd: string | null | undefined,
): CitationTrendPoint[] {
  if (!brandCitations || brandCitations.length === 0) return [];
  const ts = compactFromIso(auditEnd) ?? "current";
  const current: CitationTrendPoint = {
    timestamp: ts,
    label: compactToLabel(ts),
    total: 0,
    domains: brandCitations.slice(0, 12).map((b) => ({ domain: b.brand, count: b.count })),
  };
  const pastBrand = past
    .filter((p) => (p.brands?.length ?? 0) > 0)
    .map((p) => ({
      timestamp: p.timestamp,
      label: p.label,
      total: 0,
      domains: p.brands!.map((b) => ({ domain: b.brand, count: b.count })),
    }));
  return [...pastBrand.filter((p) => p.timestamp !== ts), current].sort((a, b) =>
    a.timestamp.localeCompare(b.timestamp),
  );
}
