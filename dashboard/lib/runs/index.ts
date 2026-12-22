import path from "node:path";
import { cache as reactCache } from "react";
import { unstable_cache } from "next/cache";
import { getServiceClient, supabaseEnabled } from "../supabase";
import { artifactBucketName, artifactPrefixRoot } from "./artifacts";

export type DataBackend = "files" | "db";

export interface PublishedRun {
  run_id: string;
  brand_slug: string;
  status: "published";
  engines: string[];
  published_at: string | null;
  schema_version: string | null;
  parse_version: number | null;
}

export interface RunMetricRow {
  run_id: string;
  brand_slug: string;
  scope: string;
  n_calls: number | null;
  brand_only_rate: number | null;
  positive_rate: number | null;
  comp_only_rate: number | null;
  neutral_rate: number | null;
  insufficient_info_rate: number | null;
  wilson_low: number | null;
  wilson_high: number | null;
  payload: unknown;
  created_at?: string | null;
}

export interface PublishedRunBundle {
  run: PublishedRun;
  metrics: RunMetricRow[];
}

const DB_RUN_DIR_PREFIX = "__db_runs__";
// Published runs are normally immutable, but operational repairs can restore a missing
// metric payload or artifact for an already-published run. Bump this epoch for such a
// repair so Vercel's persistent Next data cache does not keep serving the old null/empty value.
const PUBLISHED_DATA_CACHE_EPOCH = "20260723-example_clinic-repair-1";
const MAX_CACHED_PUBLISHED_BUNDLES = 16;
const MAX_CACHED_ARTIFACT_BYTES = 16 * 1024 * 1024;
const MAX_CACHED_ARTIFACT_ENTRIES = MAX_CACHED_PUBLISHED_BUNDLES * 8;
const publishedBundleCache = new Map<string, Promise<PublishedRunBundle | null>>();
const publishedBundleDataCache = new Map<string, () => Promise<PublishedRunBundle | null>>();
const publishedArtifactDataCache = new Map<string, () => Promise<string | null>>();

type PublishedArtifactMemory = {
  values: Map<string, string | null>;
  inFlight: Map<string, Promise<string | null>>;
  bytes: number;
};

// Next can evaluate a shared server module from more than one component bundle.
// Keep immutable artifact data on the process global so those bundles share the same bounded cache.
const artifactGlobal = globalThis as typeof globalThis & {
  __aaoPublishedArtifactMemory?: PublishedArtifactMemory;
};
const publishedArtifactMemory =
  artifactGlobal.__aaoPublishedArtifactMemory ??= {
    values: new Map<string, string | null>(),
    inFlight: new Map<string, Promise<string | null>>(),
    bytes: 0,
  };
const publishedArtifactCache = publishedArtifactMemory.values;
const publishedArtifactInFlight = publishedArtifactMemory.inFlight;

/**
 * React Server Components에서는 요청 단위 중복 조회를 피한다. 반면 parity verifier처럼
 * Next 런타임 밖에서 이 모듈을 실행할 때 React 18은 `cache`를 내보내지 않는다.
 * 이 경우에는 메모이즈하지 않은 원본 함수를 사용해야 CLI 검증도 같은 데이터 로더를
 * 재사용할 수 있다.
 */
function cacheForRequest<CachedFunction extends Function>(fn: CachedFunction): CachedFunction {
  return typeof reactCache === "function" ? reactCache(fn) : fn;
}

function isMissingIncrementalCache(error: unknown): boolean {
  return error instanceof Error && error.message.includes("incrementalCache");
}

export function dataBackend(): DataBackend {
  const raw = (process.env.DATA_BACKEND || "files").trim().toLowerCase();
  return raw === "db" ? "db" : "files";
}

export function isDbBackend(): boolean {
  return dataBackend() === "db";
}

export function assertDbBackendReady(): void {
  if (!supabaseEnabled()) {
    throw new Error(
      "DATA_BACKEND=db 이지만 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY가 설정되지 않았습니다.",
    );
  }
  if (!artifactBucketName()) {
    throw new Error("DATA_BACKEND=db 이지만 Supabase artifact bucket 설정이 없습니다.");
  }
}

function publishedDataCacheNamespace(): string {
  const url = process.env.SUPABASE_URL?.trim();
  if (!url) return `${PUBLISHED_DATA_CACHE_EPOCH}:local`;
  try {
    return `${PUBLISHED_DATA_CACHE_EPOCH}:${new URL(url).host}`;
  } catch {
    return `${PUBLISHED_DATA_CACHE_EPOCH}:${url}`;
  }
}

function scopeCandidates(scopeKey: string): string[] {
  const requested = (scopeKey || "primary").trim() || "primary";
  const candidates =
    requested === "primary"
      ? ["primary"]
      : requested === "all"
        ? // 'all' scope 발행 이전의 구 run은 primary가 전엔진 집계였다 — 폴백 없으면 구 run 전체가 404.
          ["all", "primary"]
        : [requested];
  return Array.from(new Set(candidates));
}

function parseRun(row: Record<string, unknown>): PublishedRun {
  return {
    run_id: String(row.run_id ?? ""),
    brand_slug: String(row.brand_slug ?? ""),
    status: "published",
    engines: Array.isArray(row.engines) ? row.engines.map(String) : [],
    published_at: typeof row.published_at === "string" ? row.published_at : null,
    schema_version: typeof row.schema_version === "string" ? row.schema_version : null,
    parse_version: typeof row.parse_version === "number" ? row.parse_version : null,
  };
}

const getLatestRunIdForRequest = cacheForRequest(async (brand: string): Promise<string | null> => {
  assertDbBackendReady();
  const { data, error } = await getServiceClient()
    .from("brands")
    .select("latest_published_run_id")
    .eq("slug", brand)
    .maybeSingle();
  if (error) throw error;
  return String(data?.latest_published_run_id ?? "").trim() || null;
});

export async function getLatestRunId(brand: string): Promise<string | null> {
  return getLatestRunIdForRequest(brand);
}

const listPublishedRunsForRequest = cacheForRequest(async (brand: string): Promise<PublishedRun[]> => {
  assertDbBackendReady();
  const { data, error } = await getServiceClient()
    .from("audit_runs")
    .select("run_id, brand_slug, status, engines, published_at, schema_version, parse_version")
    .eq("brand_slug", brand)
    .eq("status", "published")
    .order("published_at", { ascending: false });
  if (error) throw error;
  return (data ?? []).map((row) => parseRun(row as Record<string, unknown>));
});

export async function listPublishedRuns(brand: string): Promise<PublishedRun[]> {
  return listPublishedRunsForRequest(brand);
}

export async function getPublishedRun(
  runId: string,
  brand?: string,
): Promise<PublishedRun | null> {
  assertDbBackendReady();
  let query = getServiceClient()
    .from("audit_runs")
    .select("run_id, brand_slug, status, engines, published_at, schema_version, parse_version")
    .eq("run_id", runId)
    .eq("status", "published");
  if (brand) query = query.eq("brand_slug", brand);
  const { data, error } = await query.maybeSingle();
  if (error) throw error;
  return data ? parseRun(data as Record<string, unknown>) : null;
}

async function loadPublishedRunBundle(
  brand: string,
  runId: string,
): Promise<PublishedRunBundle | null> {
  assertDbBackendReady();
  const { data, error } = await getServiceClient()
    .from("audit_runs")
    .select(
      "run_id, brand_slug, status, engines, published_at, schema_version, parse_version, run_metrics(*)",
    )
    .eq("run_id", runId)
    .eq("brand_slug", brand)
    .eq("status", "published")
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const row = data as unknown as Record<string, unknown>;
  const metrics = Array.isArray(row.run_metrics) ? (row.run_metrics as RunMetricRow[]) : [];
  return { run: parseRun(row), metrics };
}

/** Published runs are immutable; cache only a concrete brand + run id, never "latest". */
async function getCachedPublishedRunBundle(
  brand: string,
  runId: string,
  useDataCache: boolean,
): Promise<PublishedRunBundle | null> {
  const namespace = publishedDataCacheNamespace();
  const key = `${namespace}\u0000${brand}\u0000${runId}`;
  // A concrete latest pointer can only reference an already published, immutable run.
  // Keep explicit snapshot misses out of the persistent cache so a future publish cannot be masked by null.
  if (useDataCache) {
    let read = publishedBundleDataCache.get(key);
    if (!read) {
      read = unstable_cache(
        () => loadPublishedRunBundle(brand, runId),
        ["dashboard", namespace, "published-run-bundle", brand, runId],
        { revalidate: false },
      );
      publishedBundleDataCache.set(key, read);
      while (publishedBundleDataCache.size > MAX_CACHED_PUBLISHED_BUNDLES) {
        const oldest = publishedBundleDataCache.keys().next().value;
        if (!oldest) break;
        publishedBundleDataCache.delete(oldest);
      }
    }
    try {
      return await read();
    } catch (error) {
      // CLI parity checks run outside Next's incremental cache; use the bounded process fallback there.
      if (!isMissingIncrementalCache(error)) throw error;
    }
  }
  const existing = publishedBundleCache.get(key);
  if (existing) {
    publishedBundleCache.delete(key);
    publishedBundleCache.set(key, existing);
    return existing;
  }
  const pending = loadPublishedRunBundle(brand, runId)
    .then((bundle) => {
      if (!bundle) publishedBundleCache.delete(key);
      return bundle;
    })
    .catch((error) => {
      publishedBundleCache.delete(key);
      throw error;
    });
  publishedBundleCache.set(key, pending);
  while (publishedBundleCache.size > MAX_CACHED_PUBLISHED_BUNDLES) {
    const oldest = publishedBundleCache.keys().next().value;
    if (!oldest) break;
    publishedBundleCache.delete(oldest);
  }
  return pending;
}

const getPublishedRunBundleForRequest = cacheForRequest(
  async (brand: string, requestedRunId: string): Promise<PublishedRunBundle | null> => {
    // latest pointer is intentionally request-scoped only so a completed publish is visible next request.
    const runId = requestedRunId || (await getLatestRunIdForRequest(brand));
    return runId ? getCachedPublishedRunBundle(brand, runId, !requestedRunId) : null;
  },
);

export async function getPublishedRunBundle(
  brand: string,
  runId: string | null = null,
): Promise<PublishedRunBundle | null> {
  return getPublishedRunBundleForRequest(brand, runId ?? "");
}

export function metricFromBundle(
  bundle: PublishedRunBundle,
  scopeKey: string,
): RunMetricRow | null {
  const candidates = scopeCandidates(scopeKey);
  return candidates
    .map((scope) => bundle.metrics.find((row) => row.scope === scope))
    .find(Boolean) ?? null;
}

export async function getRunMetrics(runId: string, scopeKey: string): Promise<RunMetricRow | null> {
  assertDbBackendReady();
  const candidates = scopeCandidates(scopeKey);
  const { data, error } = await getServiceClient()
    .from("run_metrics")
    .select("*")
    .eq("run_id", runId)
    .in("scope", candidates);
  if (error) throw error;
  const rows = (data ?? []) as RunMetricRow[];
  return candidates.map((scope) => rows.find((row) => row.scope === scope)).find(Boolean) ?? null;
}

const getRunMetricsForRunsForRequest = cacheForRequest(async (
  brand: string,
  runIdsKey: string,
  scopeKey: string,
): Promise<Map<string, RunMetricRow>> => {
  assertDbBackendReady();
  const uniqueRunIds = runIdsKey ? runIdsKey.split("\u0000") : [];
  const out = new Map<string, RunMetricRow>();
  if (uniqueRunIds.length === 0) return out;
  const candidates = scopeCandidates(scopeKey);
  const { data, error } = await getServiceClient()
    .from("run_metrics")
    .select("*")
    .eq("brand_slug", brand)
    .in("run_id", uniqueRunIds)
    .in("scope", candidates);
  if (error) throw error;
  const rows = (data ?? []) as RunMetricRow[];
  for (const runId of uniqueRunIds) {
    const chosen = candidates
      .map((scope) => rows.find((row) => row.run_id === runId && row.scope === scope))
      .find(Boolean);
    if (chosen) out.set(runId, chosen);
  }
  return out;
});

export async function getRunMetricsForRuns(
  brand: string,
  runIds: string[],
  scopeKey: string,
): Promise<Map<string, RunMetricRow>> {
  const key = Array.from(new Set(runIds.filter(Boolean))).sort().join("\u0000");
  return getRunMetricsForRunsForRequest(brand, key, scopeKey);
}

export function runArtifactKey(brand: string, runId: string, relPath: string): string {
  return path.posix.join(artifactPrefixRoot(), brand, "runs", runId, relPath);
}

export function dbResultsDir(brand: string, runId: string): string {
  return path.posix.join(DB_RUN_DIR_PREFIX, brand, runId);
}

export function dbDashboardDir(brand: string, runId: string, scope: string): string {
  return path.posix.join(dbResultsDir(brand, runId), "dashboard", scope || "primary");
}

export function parseDbRunPath(input: string): { brand: string; runId: string; scope: string | null } | null {
  const normalized = input.replaceAll("\\", "/");
  const parts = normalized.split("/").filter(Boolean);
  const i = parts.indexOf(DB_RUN_DIR_PREFIX);
  if (i < 0 || parts.length < i + 3) return null;
  const brand = parts[i + 1] ?? "";
  const runId = parts[i + 2] ?? "";
  if (!brand || !runId) return null;
  const dashboardIndex = parts.indexOf("dashboard", i + 3);
  const scope = dashboardIndex >= 0 ? parts[dashboardIndex + 1] || null : null;
  return { brand, runId, scope };
}

function artifactBytes(text: string | null): number {
  return text === null ? 0 : Buffer.byteLength(text, "utf8");
}

function storePublishedArtifact(key: string, text: string | null): void {
  const bytes = artifactBytes(text);
  if (bytes > MAX_CACHED_ARTIFACT_BYTES) return;
  const existing = publishedArtifactCache.get(key);
  if (typeof existing === "string") publishedArtifactMemory.bytes -= artifactBytes(existing);
  publishedArtifactCache.set(key, text);
  publishedArtifactMemory.bytes += bytes;
  while (
    publishedArtifactCache.size > MAX_CACHED_ARTIFACT_ENTRIES ||
    publishedArtifactMemory.bytes > MAX_CACHED_ARTIFACT_BYTES
  ) {
    const oldest = publishedArtifactCache.keys().next().value;
    if (!oldest) break;
    const removed = publishedArtifactCache.get(oldest);
    publishedArtifactCache.delete(oldest);
    if (typeof removed === "string") publishedArtifactMemory.bytes -= artifactBytes(removed);
  }
}

async function readCachedPublishedArtifact(
  bucket: string,
  key: string,
): Promise<string | null> {
  assertDbBackendReady();
  if (!bucket) return null;
  const namespace = publishedDataCacheNamespace();
  const cacheKey = `${namespace}\u0000${bucket}\u0000${key}`;
  const cached = publishedArtifactCache.get(cacheKey);
  if (cached !== undefined || publishedArtifactCache.has(cacheKey)) {
    const cachedValue = cached ?? null;
    publishedArtifactCache.delete(cacheKey);
    publishedArtifactCache.set(cacheKey, cachedValue);
    return cachedValue;
  }
  {
    let read = publishedArtifactDataCache.get(cacheKey);
    if (!read) {
      read = unstable_cache(
        async () => {
          const { data, error } = await getServiceClient().storage.from(bucket).download(key);
          // A published run is immutable, so an absent optional artifact is immutable too.
          if (error || !data) return null;
          return data.text();
        },
        ["dashboard", namespace, "published-run-artifact", bucket, key],
        { revalidate: false },
      );
      publishedArtifactDataCache.set(cacheKey, read);
      while (publishedArtifactDataCache.size > MAX_CACHED_ARTIFACT_ENTRIES) {
        const oldest = publishedArtifactDataCache.keys().next().value;
        if (!oldest) break;
        publishedArtifactDataCache.delete(oldest);
      }
    }
    try {
      const text = await read();
      storePublishedArtifact(cacheKey, text);
      return text;
    } catch (error) {
      // Non-cache runtimes and cache transport failures retain the existing direct-download fallback.
      if (!isMissingIncrementalCache(error)) return null;
    }
  }
  const inFlight = publishedArtifactInFlight.get(cacheKey);
  if (inFlight) return inFlight;
  const pending = (async () => {
    const { data, error } = await getServiceClient().storage.from(bucket).download(key);
    const text = error || !data ? null : await data.text();
    storePublishedArtifact(cacheKey, text);
    return text;
  })();
  publishedArtifactInFlight.set(cacheKey, pending);
  try {
    return await pending;
  } finally {
    publishedArtifactInFlight.delete(cacheKey);
  }
}

const readRunArtifactForRequest = cacheForRequest(readCachedPublishedArtifact);

export async function readRunArtifact(
  brand: string,
  runId: string,
  relPath: string,
): Promise<string | null> {
  const bucket = artifactBucketName() ?? "";
  return readRunArtifactForRequest(bucket, runArtifactKey(brand, runId, relPath));
}
