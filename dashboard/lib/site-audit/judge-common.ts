// tech_audit/judge.py(tech-verdict-v2)·blog_audit/judge.py(blog-verdict-v2)의
// 결정론적 판정 로직을 동일 임계값으로 포팅한 모듈. 수집 JSON은 관측 사실만 담고
// 판정·점수는 여기서 파생하므로, 임계값을 바꿀 때는 파이썬 judge와 함께 바꿔야 한다.
// 스키마·타입·라벨은 ./contracts.ts (순수 계약).

import type { AuditExecutionMetadata, LevelCounts, TechAuditCoverage, TechCoverageTypeCounts, TechPageSummary, VerdictLevel } from "./contracts";

// ---------------------------------------------------------------------------
// 공통 유틸

export type Obs = Record<string, unknown>;

export function obsOf(check: { observed?: unknown }): Obs {
  return check.observed && typeof check.observed === "object"
    ? (check.observed as Obs)
    : {};
}

export function truthy(obs: Obs, key: string): boolean {
  return Boolean(obs[key]);
}

export function numberOf(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

export function textOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function buildExecutionMetadata({
  runId,
  asOf,
  generatedAt,
  protocolVersion,
  provenance,
  fallbackMode,
}: {
  runId: unknown;
  asOf: unknown;
  generatedAt: unknown;
  protocolVersion: unknown;
  provenance: unknown;
  fallbackMode: string | null;
}): AuditExecutionMetadata {
  const provenanceObject = objectOf(provenance);
  const collector = objectOf(provenanceObject.collector);
  const protocol = objectOf(provenanceObject.protocol);
  const extractor = objectOf(provenanceObject.extractor);
  const rendered = protocol.javascript_rendering;

  return {
    runId: textOf(runId),
    asOf: textOf(asOf) ?? textOf(generatedAt) ?? "",
    protocolVersion:
      textOf(protocolVersion) ??
      textOf(protocol.raw_version) ??
      textOf(protocol.version) ??
      "legacy-unversioned",
    collectorVersion: textOf(collector.version),
    collectionMode: textOf(protocol.mode) ?? fallbackMode,
    // 기존 수집기도 정적 HTTP/HTML 방식이었다. 명시값이 생기면 그것을 우선한다.
    javascriptRendering: typeof rendered === "boolean" ? rendered : false,
    extractorVersion: textOf(extractor.protocol_version),
    extractorStrategy: textOf(extractor.strategy),
  };
}

export function normalizeCoverageMode(value: unknown): TechAuditCoverage["mode"] {
  const mode = textOf(value)?.toLowerCase();
  if (!mode) return "unknown";
  if (mode === "capped_full" || mode === "full" || mode === "full_capped") {
    return "capped_full";
  }
  if (mode === "representative" || mode === "representative_sample") {
    return "representative";
  }
  return "unknown";
}

export function normalizeTypeCoverage(
  rawCoverage: Record<string, unknown>,
  pages: TechPageSummary[],
): Record<string, TechCoverageTypeCounts> {
  const canonical = objectOf(rawCoverage.counts_by_type);
  const discoveredByType = objectOf(rawCoverage.discovered_by_type);
  const eligibleByType = objectOf(rawCoverage.eligible_by_type);
  const sampledByType = objectOf(rawCoverage.sampled_by_type);
  const sampledFallback: Record<string, number> = {};
  for (const page of pages) {
    const type = page.pageType || "other";
    sampledFallback[type] = (sampledFallback[type] ?? 0) + 1;
  }

  const types = new Set([
    ...Object.keys(canonical),
    ...Object.keys(discoveredByType),
    ...Object.keys(eligibleByType),
    ...Object.keys(sampledByType),
    ...Object.keys(sampledFallback),
  ]);
  const result: Record<string, TechCoverageTypeCounts> = {};
  for (const type of Array.from(types).sort()) {
    const row = objectOf(canonical[type]);
    const scalar = numberOf(canonical[type]);
    result[type] = {
      discovered:
        numberOf(row.discovered_url_count) ??
        numberOf(row.discovered_count) ??
        numberOf(row.discovered) ??
        numberOf(discoveredByType[type]),
      eligible:
        numberOf(row.eligible_url_count) ??
        numberOf(row.eligible_count) ??
        numberOf(row.eligible) ??
        numberOf(eligibleByType[type]),
      sampled:
        numberOf(row.sampled_page_count) ??
        numberOf(row.sampled_count) ??
        numberOf(row.sampled) ??
        numberOf(sampledByType[type]) ??
        scalar ??
        sampledFallback[type] ??
        0,
    };
  }
  return result;
}

export function compact(value: unknown, limit = 200): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? "";
  } catch {
    text = String(value);
  }
  return text.length <= limit ? text : `${text.slice(0, limit - 3)}...`;
}

export function emptyCounts(): LevelCounts {
  return { ok: 0, warning: 0, problem: 0, error: 0, na: 0 };
}

export function countLevels(levels: Iterable<VerdictLevel>): LevelCounts {
  const counts = emptyCounts();
  for (const level of levels) counts[level] += 1;
  return counts;
}

/**
 * 0~100 점수 — OK 1점, 경고 0.5점, 문제 0점. 측정실패/해당없음은
 * 사이트 문제와 분리(judge.py 원칙)하므로 분모에서 제외한다.
 */
export function scoreFromCounts(counts: LevelCounts): number | null {
  const gradable = counts.ok + counts.warning + counts.problem;
  if (gradable === 0) return null;
  return Math.round(((counts.ok + counts.warning * 0.5) / gradable) * 100);
}
