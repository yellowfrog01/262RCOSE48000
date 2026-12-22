import path from "node:path";
import Papa from "papaparse";
import { cache as reactCache } from "react";
import { readCsv, readJson } from "../csv";
import { brandDir, brandSnapshotDir, fileMtime } from "../paths";
import { loadCitationSummary, type CitationSummary } from "../citations";
import { getCompetitors, getDismissed } from "../brands/competitors";
import { getBrandSettings } from "../brands/settings";
import { getValueAxes } from "../value-axes";
import { artifactDirExists, artifactFileExists, readArtifactText } from "../runs/artifacts";
import { getServiceClient } from "../supabase";
import { ENGINE_ORDER, engineLabel, type EngineCode } from "../engines";
import {
  dbDashboardDir,
  getPublishedRunBundle,
  isDbBackend,
  metricFromBundle,
  readRunArtifact,
  type RunMetricRow,
} from "../runs";
import { loadByPromptRowsForMetric } from "../runs/by-prompt-artifacts";
import {
  isPlausibleUnregisteredBrandName,
  isTrustedBrandRow,
  sanitizeBrandRanking,
} from "../brands/entities";
import { z } from "zod";
import {
  AuditMetadataSchema,
  ByPromptSchema,
  CategoryCardSchema,
  CompOnlyByCompetitorSchema,
  H2HByCompetitorSchema,
  NeutralBrandRankingSchema,
  ParsedRunSchema,
  RawResponseSchema,
  SummarySchema,
  type AuditMetadata,
  type ByPrompt,
  type CategoryCard,
  type CompOnlyByCompetitor,
  type H2HByCompetitor,
  type NeutralBrandRanking,
  type ParsedRun,
  type RawResponse,
  type Summary,
} from "@/types";

export interface BrandData {
  brand: string;
  dir: string;
  mtime: number;
  categoryCards: CategoryCard[];
  h2hByCompetitor: H2HByCompetitor[];
  compOnlyByCompetitor: CompOnlyByCompetitor[];
  byPrompt: ByPrompt[];
  summary: Summary | null;
  auditMetadata: AuditMetadata | null;
  neutralBrandRanking: NeutralBrandRanking | null;
  compOnlyBrandRanking: NeutralBrandRanking | null;
  citationSummary: CitationSummary | null;
  snapshotTimestamp: string | null;
}

export interface BrandShellData {
  brand: string;
  dir: string;
  summary: Summary | null;
  auditMetadata: AuditMetadata | null;
  availableEngines: string[];
  snapshotTimestamp: string | null;
}

function cacheForRequest<CachedFunction extends Function>(fn: CachedFunction): CachedFunction {
  return typeof reactCache === "function" ? reactCache(fn) : fn;
}


function parseEngineSelection(value: string | null | undefined): EngineCode[] {
  const raw = (value ?? "").trim();
  if (!raw || raw === "all" || raw === "primary") return [...ENGINE_ORDER];
  const parts = raw
    .split(/[,_]/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  const requested = new Set(parts);
  return ENGINE_ORDER.filter((engine) => requested.has(engine));
}

function engineSelectionKey(value: string | null | undefined): string {
  const raw = (value ?? "").trim().toLowerCase();
  if (!raw || raw === "all") return "all";
  if (raw === "primary") return "primary";
  const engines = parseEngineSelection(value);
  // The pipeline publishes one all-engine aggregate and one view per engine.
  // Treat arbitrary partial combinations as "all" instead of pairing a
  // primary/all summary with differently filtered prompt details.
  return engines.length === 1 ? engines[0] : "all";
}

function rowMatchesSelectedEngine(
  row: { engine?: string },
  selectedEngines: EngineCode[],
  selectionKey: string,
  fallbackEngine = "",
): boolean {
  if (selectionKey === "all") return true;
  const engine = (row.engine || fallbackEngine || "").trim().toLowerCase();
  if (!engine) return true;
  return selectedEngines.includes(engine as EngineCode);
}

async function existingDashboardDir(baseDashboardDir: string, key: string): Promise<string> {
  const parentDir = path.join(baseDashboardDir, "..");
  if (key === "primary") return baseDashboardDir;
  const candidates =
    key === "all"
      ? [path.join(parentDir, "dashboard_all"), baseDashboardDir]
      : [path.join(parentDir, `dashboard_${key}`)];
  for (const candidate of candidates) {
    if (await artifactDirExists(candidate)) return candidate;
  }
  return candidates[0];
}

function normalizeAvailableEngines(values: unknown[]): EngineCode[] {
  const requested = new Set(
    values.map((value) => String(value ?? "").trim().toLowerCase()).filter(Boolean),
  );
  return ENGINE_ORDER.filter((engine) => requested.has(engine));
}

function isExactEngineScope(value: string): value is EngineCode {
  return ENGINE_ORDER.includes(value as EngineCode);
}

function selectedEnginesForScope(
  _value: string | null | undefined,
  selectionKey: string,
): EngineCode[] {
  if (isExactEngineScope(selectionKey)) return [selectionKey];
  // Partial-combination URLs normalize to the published all scope. Keep
  // citations and prompt details on that same denominator.
  return [...ENGINE_ORDER];
}

async function loadFileAvailableEngines(resultsDir: string): Promise<EngineCode[]> {
  try {
    const latest = (await readArtifactText(path.join(resultsDir, "latest_run.txt")))?.trim();
    if (latest) {
      const raw = await readArtifactText(
        path.join(resultsDir, "runs", latest, "manifest.json"),
      );
      if (raw) {
        const manifest = JSON.parse(raw) as {
          engines?: unknown;
          run_scoped_downstream?: unknown;
        };
        const engines = Array.isArray(manifest.engines)
          ? manifest.engines
          : manifest.engines && typeof manifest.engines === "object"
            ? Object.keys(manifest.engines)
            : [];
        const normalized = normalizeAvailableEngines(engines);
        if (normalized.length > 0) {
          const published: EngineCode[] = [];
          for (const engine of normalized) {
            if (
              await artifactFileExists(
                manifest.run_scoped_downstream === true
                  ? path.join(
                      resultsDir,
                      "runs",
                      latest,
                      `dashboard_${engine}`,
                      "summary.json",
                    )
                  : path.join(
                      resultsDir,
                      `dashboard_${engine}`,
                      "summary.json",
                    ),
              )
            ) {
              published.push(engine);
            }
          }
          return published;
        }
      }
    }
  } catch {
    // Legacy file bundles may not include run manifests; infer safe scopes below.
  }

  const existing: EngineCode[] = [];
  for (const engine of ENGINE_ORDER) {
    if (
      await artifactFileExists(
        path.join(resultsDir, `dashboard_${engine}`, "summary.json"),
      )
    ) {
      existing.push(engine);
    }
  }
  return existing;
}

async function firstExistingPath(paths: string[]): Promise<string> {
  for (const p of paths) {
    if (await artifactFileExists(p)) return p;
  }
  return paths[paths.length - 1];
}

function splitBrandList(value: string): string[] {
  return value
    .split(/;/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeBrandNeedle(value: string): string {
  return value.toLowerCase().replace(/[\s\-_/.,()[\]'"“”‘’]+/g, "");
}

function detectBrandsForPrompt(runs: ParsedRun[], rankings: (NeutralBrandRanking | null)[]): string {
  const rankingRows = rankings.flatMap((ranking) => ranking?.rows ?? []);
  const byName = new Map<string, { name: string; aliases: string[]; hits: number }>();
  const aliasToCanonical = new Map<string, string>();
  for (const row of rankingRows) {
    const key = row.brand.trim().toLowerCase();
    if (!key) continue;
    if (NON_COMPETITOR_BLOCKLIST.has(key)) continue;
    if (!isTrustedBrandRow(row)) continue;
    const existing = byName.get(key);
    const aliases = row.aliases.length > 0 ? row.aliases : [row.brand];
    if (existing) {
      existing.hits += row.hit_count;
      for (const alias of aliases) if (!existing.aliases.includes(alias)) existing.aliases.push(alias);
    } else {
      byName.set(key, { name: row.brand, aliases: [...aliases], hits: row.hit_count });
    }
    for (const alias of [row.brand, ...aliases]) {
      const lower = alias.trim().toLowerCase();
      const compact = normalizeBrandNeedle(alias);
      if (lower) aliasToCanonical.set(lower, key);
      if (compact) aliasToCanonical.set(compact, key);
    }
  }

  const text = runs
    .map((run) =>
      [
        run.response_preview,
        run.competitor_mentioned,
        run.recommended_competitors,
        run.all_mentioned_brands,
        run.top1_brand,
        run.final_recommendation,
        run.brands_in_response,
      ].join(" "),
    )
    .join("\n")
    .toLowerCase();
  const compactText = normalizeBrandNeedle(text);
  const found = new Map<string, { name: string; hits: number }>();

  for (const row of byName.values()) {
    const aliases = row.aliases
      .map((alias) => alias.trim())
      .filter((alias) => alias.length >= 2);
    const present = aliases.some((alias) => {
      const lower = alias.toLowerCase();
      const compact = normalizeBrandNeedle(alias);
      return (lower.length >= 3 && text.includes(lower)) || (compact.length >= 3 && compactText.includes(compact));
    });
    if (present) found.set(row.name.toLowerCase(), { name: row.name, hits: row.hits });
  }

  for (const run of runs) {
    for (const brand of [
      ...splitBrandList(run.competitor_mentioned),
      ...splitBrandList(run.recommended_competitors),
      run.top1_brand,
    ]) {
      const key = brand.trim().toLowerCase();
      if (!key || NON_COMPETITOR_BLOCKLIST.has(key)) continue;
      const canonicalKey = aliasToCanonical.get(key) ?? aliasToCanonical.get(normalizeBrandNeedle(brand));
      if (canonicalKey) {
        const row = byName.get(canonicalKey);
        if (row && !found.has(canonicalKey)) found.set(canonicalKey, { name: row.name, hits: row.hits });
      } else if (isPlausibleUnregisteredBrandName(brand) && !found.has(key)) {
        found.set(key, { name: brand.trim(), hits: 0 });
      }
    }
    for (const brand of splitBrandList(run.all_mentioned_brands)) {
      const key = brand.trim().toLowerCase();
      if (!key || NON_COMPETITOR_BLOCKLIST.has(key)) continue;
      const canonicalKey = aliasToCanonical.get(key) ?? aliasToCanonical.get(normalizeBrandNeedle(brand));
      if (canonicalKey) {
        const row = byName.get(canonicalKey);
        if (row && !found.has(canonicalKey)) found.set(canonicalKey, { name: row.name, hits: row.hits });
      } else if (isPlausibleUnregisteredBrandName(brand) && !found.has(key)) {
        found.set(key, { name: brand.trim(), hits: 0 });
      }
    }
  }

  return [...found.values()]
    .sort((a, b) => b.hits - a.hits || a.name.localeCompare(b.name, "ko"))
    .map((row) => row.name)
    .join("; ");
}

// 브랜드 추적 설정 — brands/<slug>/brand_config.json (자사 명칭/경쟁사/대안).
// 브랜드 페이지에서 "무엇을 추적 중인지" 보여주는 용도. 스냅샷 무관, 항상 live config.
const BrandConfigSchema = z.object({
  brand_name: z.string().default(""),
  brand_name_en: z.string().optional(),
  brand_url: z.string().optional(),
  brand_keywords: z.array(z.string()).default([]),
  product_category: z.string().optional(),
  product_description: z.string().optional(),
  competitors: z
    .array(
      z
        .object({
          name: z.string(),
          keywords: z.array(z.string()).optional(),
          domains: z.array(z.string()).optional(),
        })
        .passthrough(),
    )
    .catch([]),
  alternatives: z.array(z.string()).catch([]),
  // intake 가 수집한 타깃 페르소나 — 콘텐츠 제작 근거 표시용 (db 백엔드엔 없음)
  personas: z
    .array(
      z
        .object({ id: z.string().optional(), desc: z.string().optional() })
        .passthrough(),
    )
    .catch([]),
  // 가치 축 — 정본은 Supabase brands.value_axes, 파일에는 export 결과가 실린다.
  // 형식 검증은 value-axes-contracts 가 담당하므로 여기서는 통과만 시킨다.
  value_axes: z.array(z.record(z.unknown())).catch([]),
  value_axis_weights: z.record(z.unknown()).catch({}),
  // 자사 공식몰 도메인 — 04_parse 의 owned 판정(_is_owned_url)과 동일 소스.
  official_domains: z.array(z.string()).catch([]),
});
export type BrandConfig = z.infer<typeof BrandConfigSchema>;

export async function loadBrandConfig(brand: string): Promise<BrandConfig | null> {
  if (isDbBackend()) {
    const brandRowPromise: Promise<{ name?: string; name_variants?: string[]; category?: string } | null> = (async () => {
      try {
        const { data } = await getServiceClient()
          .from("brands")
          .select("name, name_variants, category")
          .eq("slug", brand)
          .maybeSingle();
        return data as { name?: string; name_variants?: string[]; category?: string } | null;
      } catch {
        return null;
      }
    })();
    const [brandRow, competitors, settings, valueAxes] = await Promise.all([
      brandRowPromise,
      getCompetitors(brand),
      getBrandSettings(brand),
      getValueAxes(brand),
    ]);
    const fallbackKeywords = [brandRow?.name, ...(brandRow?.name_variants ?? [])].filter(
      (value): value is string => Boolean(value),
    );
    return {
      brand_name: brandRow?.name || brand,
      brand_name_en: undefined,
      personas: [],
      brand_url: settings.brand_url,
      brand_keywords: settings.brand_keywords.length
        ? settings.brand_keywords
        : fallbackKeywords,
      product_category: brandRow?.category || "",
      product_description: "",
      competitors: competitors.map((c) => ({
        name: c.name,
        keywords: c.keywords,
        domains: c.domains,
      })),
      alternatives: [],
      value_axes: valueAxes.brand_axes,
      value_axis_weights: valueAxes.universal_weights,
      official_domains: [],
    };
  }

  const dir = await brandDir(brand);
  if (!dir) return null;
  // dir = .../<slug>/results/dashboard → brand_config.json 는 두 단계 위.
  const p = path.join(dir, "..", "..", "brand_config.json");
  try {
    const raw = await readArtifactText(p);
    if (!raw) return null;
    const parsed = BrandConfigSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    // 경쟁자 정본은 Supabase(env 설정 시) — competitors 만 오버레이.
    // 미설정 시 getCompetitors 가 동일 JSON 으로 폴백하므로 결과 동일.
    const overlay = (await getCompetitors(brand)).map((c) => ({
      name: c.name,
      keywords: c.keywords,
      domains: c.domains,
    }));
    parsed.data.competitors = overlay as BrandConfig["competitors"];
    // 자사 도메인/추적 키워드도 정본은 Supabase(env 설정 시) — 오버레이.
    const settings = await getBrandSettings(brand);
    parsed.data.brand_url = settings.brand_url;
    parsed.data.brand_keywords = settings.brand_keywords;
    // 가치 축 — 동일하게 정본 오버레이 (미설정 시 파일값 그대로).
    const valueAxes = await getValueAxes(brand);
    if (valueAxes.brand_axes.length || Object.keys(valueAxes.universal_weights).length) {
      parsed.data.value_axes = valueAxes.brand_axes;
      parsed.data.value_axis_weights = valueAxes.universal_weights;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

// audit 응답에서 N회 이상 등장했지만 brand_config 에 미등록된 브랜드 = 추천 경쟁사.
export interface RecommendedCompetitor {
  name: string;
  hitCount: number;
  aliases: string[];
}

const MIN_RECOMMEND_HITS = 3;

// 가드레일 — 경쟁사가 아닌 마켓플레이스/플랫폼/유통/일반 엔티티는 자동 후보에서 제외.
// self-alias 오염과 함께 자동탐지 정밀도를 지키는 핵심 필터.
const NON_COMPETITOR_BLOCKLIST = new Set<string>(
  [
    "쿠팡", "coupang",
    "네이버", "naver", "네이버쇼핑", "스마트스토어",
    "11번가", "지마켓", "g마켓", "gmarket", "옥션", "auction",
    "위메프", "티몬", "tmon",
    "아마존", "amazon",
    "카카오", "kakao", "카카오쇼핑",
    "구글", "google",
    "유튜브", "youtube",
    "인스타그램", "instagram", "페이스북", "facebook",
    "올리브영", "oliveyoung",
    "세포라", "sephora", "clean at sephora",
  ].map((s) => s.toLowerCase()),
);

export function deriveRecommendedCompetitors(
  config: BrandConfig,
  rankings: (NeutralBrandRanking | null)[],
  options: { minHits?: number; dismissed?: string[] } = {},
): RecommendedCompetitor[] {
  const minHits = options.minHits ?? MIN_RECOMMEND_HITS;
  // 이미 추적 중인 명칭(자사 + 경쟁사 + 키워드) + 운영자가 무시한 후보는 추천에서 제외.
  const registered = new Set<string>(
    [
      config.brand_name,
      ...config.brand_keywords,
      ...config.competitors.flatMap((c) => [c.name, ...(c.keywords ?? [])]),
      ...(options.dismissed ?? []),
    ]
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );

  const merged = new Map<string, RecommendedCompetitor>();
  for (const ranking of rankings) {
    for (const row of ranking?.rows ?? []) {
      if (row.is_ours || row.is_known_competitor) continue;
      const key = row.brand.trim().toLowerCase();
      if (!key || registered.has(key)) continue;
      if (NON_COMPETITOR_BLOCKLIST.has(key)) continue; // 마켓플레이스·플랫폼 차단
      if (!isPlausibleUnregisteredBrandName(row.brand)) continue;
      if (row.aliases.some((a) => registered.has(a.trim().toLowerCase()))) continue;
      const existing = merged.get(key);
      if (existing) {
        existing.hitCount += row.hit_count;
        for (const a of row.aliases) if (!existing.aliases.includes(a)) existing.aliases.push(a);
      } else {
        merged.set(key, { name: row.brand, hitCount: row.hit_count, aliases: [...row.aliases] });
      }
    }
  }

  return [...merged.values()]
    .filter((r) => r.hitCount >= minHits)
    .sort((a, b) => b.hitCount - a.hitCount);
}

// 무시된 자동탐지 후보 — 정본은 Supabase(env 설정 시), 미설정 시 competitor_review.json.
// 무시된 후보는 다음 audit 에서도 추천에 다시 안 뜨도록 derive 단계에서 걸러짐.
export async function loadDismissedCompetitors(brand: string): Promise<string[]> {
  return getDismissed(brand);
}

async function readAuditMetadataFile(filePath: string): Promise<AuditMetadata | null> {
  try {
    const raw = await readArtifactText(filePath);
    if (!raw) return null;
    const parsed = AuditMetadataSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const loadResultsAuditMetadataForRequest = cacheForRequest(async (dashboardDir: string) =>
  readAuditMetadataFile(path.join(dashboardDir, "..", "audit_metadata.json")),
);

async function loadAuditMetadataUncached(dashboardDir: string): Promise<AuditMetadata | null> {
  const fromResults = await loadResultsAuditMetadataForRequest(dashboardDir);
  return fromResults ?? readAuditMetadataFile(path.join(dashboardDir, "audit_metadata.json"));
}

const loadAuditMetadata = cacheForRequest(loadAuditMetadataUncached);

export interface LoadBrandDataOptions {
  includeCitationSummary?: boolean;
  includeParsedEnrichment?: boolean;
}

export interface EngineMetricData {
  categoryCards: CategoryCard[];
}

const PublishedMetricPayloadSchema = z.object({
  summary: SummarySchema.optional(),
  csv: z
    .object({
      category_cards: z.array(z.unknown()).optional(),
      h2h_by_competitor: z.array(z.unknown()).optional(),
      comp_only_by_competitor: z.array(z.unknown()).optional(),
      by_prompt: z.array(z.unknown()).optional(),
      by_prompt_type: z.array(z.unknown()).optional(),
      neutral_by_subcategory: z.array(z.unknown()).optional(),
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
  source_dir: z.string().optional(),
});

type PublishedMetricPayload = z.infer<typeof PublishedMetricPayloadSchema>;

function parseRows<S extends z.ZodTypeAny>(rows: unknown[] | undefined, schema: S): z.infer<S>[] {
  const out: z.infer<S>[] = [];
  for (const row of rows ?? []) {
    const result = schema.safeParse(row);
    if (result.success) out.push(result.data);
  }
  return out;
}

function parsePayloadValue<S extends z.ZodTypeAny>(value: unknown, schema: S): z.infer<S> | null {
  if (value === undefined || value === null) return null;
  const result = schema.safeParse(value);
  return result.success ? result.data : null;
}

function parseCsvText<S extends z.ZodTypeAny>(raw: string | null, schema: S, label: string): z.infer<S>[] {
  if (!raw) return [];
  let text = raw;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const parsed = Papa.parse(text, {
    header: true,
    skipEmptyLines: true,
    dynamicTyping: false,
    transformHeader: (h) => h.trim(),
  });
  const rows = parsed.data as unknown[];
  const out: z.infer<S>[] = [];
  for (const row of rows) {
    const result = schema.safeParse(row);
    if (result.success) out.push(result.data);
    else console.warn(`[db] row failed validation in ${label}:`, result.error.flatten());
  }
  return out;
}

function parsedArtifactCandidates(selectionKey: string): string[] {
  if (selectionKey === "primary") return ["parsed_results.csv", "parsed_results_all.csv"];
  if (selectionKey === "all") return ["parsed_results_all.csv", "parsed_results.csv"];
  return [`parsed_results_${selectionKey}.csv`, "parsed_results_all.csv", "parsed_results.csv"];
}

function rawArtifactCandidates(selectionKey: string): string[] {
  if (selectionKey === "primary") return ["raw_responses.json", "raw_all.json"];
  if (selectionKey === "all") return ["raw_all.json", "raw_responses.json"];
  return [`raw_${selectionKey}.json`, "raw_all.json", "raw_responses.json"];
}

/** 질문→가치 축 맵 (v8 질문셋의 value_axis 태그) — 인용 요약의 축별 전장 집계 입력. */
function promptAxesFrom(
  rows: Array<{ prompt_id: string; value_axis?: string }> | null | undefined,
): Map<string, string> | undefined {
  const map = new Map<string, string>();
  for (const row of rows ?? []) {
    const axis = (row.value_axis ?? "").trim();
    if (axis) map.set(row.prompt_id, axis);
  }
  return map.size > 0 ? map : undefined;
}

async function firstRunArtifactText(
  brand: string,
  runId: string,
  candidates: string[],
): Promise<{ name: string; text: string | null }> {
  for (const name of candidates) {
    const text = await readRunArtifact(brand, runId, name);
    if (text) return { name, text };
  }
  return { name: candidates[candidates.length - 1] ?? "", text: null };
}

function parseRawJsonArrayText(raw: string | null, label: string): RawResponse[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .map((x) => RawResponseSchema.safeParse(x))
      .filter((r): r is z.SafeParseSuccess<RawResponse> => r.success)
      .map((r) => r.data);
  } catch {
    console.warn(`[db] raw json parse failed in ${label}`);
    return [];
  }
}

function parseRawJsonlText(raw: string | null, label: string): RawResponse[] {
  if (!raw) return [];
  const rows: RawResponse[] = [];
  for (const [idx, line] of raw.split(/\r?\n/).entries()) {
    const text = line.trim();
    if (!text) continue;
    try {
      const row = JSON.parse(text);
      if (row && typeof row === "object" && String(row.status ?? "success").toLowerCase() !== "success") {
        continue;
      }
      const parsed = RawResponseSchema.safeParse(row);
      if (parsed.success) rows.push(parsed.data);
    } catch {
      console.warn(`[db] raw jsonl parse failed in ${label}:${idx + 1}`);
    }
  }
  return rows;
}

async function resolvePublishedMetric(
  brand: string,
  snapshotTimestamp: string | null,
  requestedScope: string,
): Promise<{
  runId: string;
  publishedAt: string | null;
  metric: RunMetricRow;
  payload: PublishedMetricPayload;
  engines: EngineCode[];
} | null> {
  const bundle = await getPublishedRunBundle(brand, snapshotTimestamp);
  if (!bundle) return null;
  const runId = bundle.run.run_id;
  const metric = metricFromBundle(bundle, requestedScope);
  if (!metric || metric.brand_slug !== brand) return null;
  const parsed = PublishedMetricPayloadSchema.safeParse(metric.payload);
  if (!parsed.success) {
    console.warn(`[db] run_metrics.payload validation failed for ${brand}/${runId}/${metric.scope}:`, parsed.error.flatten());
    return null;
  }
  const declaredEngines = normalizeAvailableEngines(bundle.run.engines);
  const metricEngines = normalizeAvailableEngines(
    bundle.metrics.map((row) => row.scope),
  );
  const engines = declaredEngines.length
    ? metricEngines.filter((engine) => declaredEngines.includes(engine))
    : metricEngines;
  return {
    runId,
    publishedAt: bundle.run.published_at,
    metric,
    payload: parsed.data,
    engines,
  };
}

async function loadPublishedBrandData(
  brand: string,
  snapshotTimestamp: string | null,
  engine: string | null,
  options: LoadBrandDataOptions,
): Promise<BrandData | null> {
  const requestedScope = snapshotTimestamp ? "primary" : engineSelectionKey(engine);
  const selectedEngines = selectedEnginesForScope(engine, requestedScope);
  const metricState = await resolvePublishedMetric(brand, snapshotTimestamp, requestedScope);
  if (!metricState) return null;

  const { payload, runId, publishedAt, metric } = metricState;
  const summary = payload.summary ?? null;
  const categoryCards =
    summary?.category_cards?.length
      ? summary.category_cards
      : parseRows(payload.csv.category_cards, CategoryCardSchema);
  const h2hByCompetitor =
    summary?.h2h_by_competitor?.length
      ? summary.h2h_by_competitor
      : parseRows(payload.csv.h2h_by_competitor, H2HByCompetitorSchema);
  const compOnlyByCompetitor =
    summary?.comp_only_by_competitor?.length
      ? summary.comp_only_by_competitor
      : parseRows(payload.csv.comp_only_by_competitor, CompOnlyByCompetitorSchema);
  const byPrompt = await loadByPromptRowsForMetric(brand, metric);
  const neutralBrandRanking = sanitizeBrandRanking(
    parsePayloadValue(payload.json.neutral_brand_ranking, NeutralBrandRankingSchema),
  );
  const compOnlyBrandRanking = sanitizeBrandRanking(
    parsePayloadValue(payload.json.comp_only_brand_ranking, NeutralBrandRankingSchema),
  );

  const includeCitationSummary = options.includeCitationSummary ?? true;
  const includeParsedEnrichment = options.includeParsedEnrichment ?? true;
  const artifactScope = metric.scope || requestedScope;
  const liveCompetitors = includeCitationSummary ? await getCompetitors(brand) : [];
  let auditMetadata = summary?.audit_metadata ?? null;
  if (!auditMetadata) {
    try {
      const raw = await readRunArtifact(brand, runId, "audit_metadata.json");
      if (raw) {
        const parsed = AuditMetadataSchema.safeParse(JSON.parse(raw));
        if (parsed.success) auditMetadata = parsed.data;
      }
    } catch {
      // metadata 없으면 null 유지
    }
  }
  const parsedArtifact = includeParsedEnrichment
    ? await firstRunArtifactText(brand, runId, parsedArtifactCandidates(artifactScope))
    : { name: "", text: null };
  const parsedAll = includeParsedEnrichment
    ? parseCsvText(parsedArtifact.text, ParsedRunSchema, `${brand}/${runId}/${parsedArtifact.name}`).filter((row) =>
        rowMatchesSelectedEngine(row, selectedEngines, requestedScope),
      )
    : [];
  const rawArtifact = includeCitationSummary
    ? await firstRunArtifactText(brand, runId, rawArtifactCandidates(artifactScope))
    : { name: rawArtifactCandidates(artifactScope)[0], text: null };
  const citationSummary = includeCitationSummary
    ? await loadCitationSummary(
        dbDashboardDir(brand, runId, artifactScope),
        liveCompetitors,
        rawArtifact.name,
        parsedArtifact.name || parsedArtifactCandidates(artifactScope)[0],
        selectedEngines,
        promptAxesFrom(byPrompt),
      )
    : null;

  const auditEnd = auditMetadata?.audit_end || publishedAt;
  const parsedMtime = auditEnd ? Date.parse(auditEnd) : NaN;
  const mtime = Number.isFinite(parsedMtime) && parsedMtime > 0 ? parsedMtime : Date.now();

  const parsedByPromptId = new Map<string, ParsedRun[]>();
  for (const p of parsedAll) {
    if (!parsedByPromptId.has(p.prompt_id)) {
      parsedByPromptId.set(p.prompt_id, []);
    }
    parsedByPromptId.get(p.prompt_id)!.push(p);
  }

  const enrichedByPrompt = byPrompt.map((r) => {
    const runs = parsedByPromptId.get(r.prompt_id) ?? [];
    const allResponses = runs
      .map((run) => run.response_preview || "")
      .filter(Boolean)
      .join("\n\n");
    const allBrands = detectBrandsForPrompt(runs, [neutralBrandRanking, compOnlyBrandRanking]);
    return {
      ...r,
      all_responses: allResponses,
      all_mentioned_brands: allBrands,
    };
  });

  return {
    brand,
    dir: dbDashboardDir(brand, runId, metric.scope || requestedScope),
    mtime,
    categoryCards,
    h2hByCompetitor,
    compOnlyByCompetitor,
    byPrompt: enrichedByPrompt,
    summary,
    auditMetadata,
    neutralBrandRanking,
    compOnlyBrandRanking,
    citationSummary,
    snapshotTimestamp: snapshotTimestamp ?? null,
  };
}

export async function loadEngineMetricData(
  brand: string,
  engine: string,
): Promise<EngineMetricData | null> {
  if (isDbBackend()) {
    const metric = await resolvePublishedMetric(brand, null, engineSelectionKey(engine));
    if (!metric) return null;
    const summary = metric.payload.summary ?? null;
    const categoryCards =
      summary?.category_cards?.length
        ? summary.category_cards
        : parseRows(metric.payload.csv.category_cards, CategoryCardSchema);
    return { categoryCards };
  }
  const baseDir = await brandDir(brand);
  if (!baseDir) return null;
  const selectionKey = engineSelectionKey(engine);
  const available = await loadFileAvailableEngines(path.join(baseDir, ".."));
  if (isExactEngineScope(selectionKey) && !available.includes(selectionKey)) {
    return null;
  }
  const dir = await existingDashboardDir(baseDir, selectionKey);
  const categoryCards = await readCsv(path.join(dir, "category_cards.csv"), CategoryCardSchema);
  return { categoryCards: categoryCards ?? [] };
}

async function loadBrandDataInner(
  brand: string,
  snapshotTimestamp: string | null = null,
  engine: string | null = null,
  options: LoadBrandDataOptions = {},
): Promise<BrandData | null> {
  if (isDbBackend()) {
    return loadPublishedBrandData(brand, snapshotTimestamp, engine, options);
  }

  let dir = snapshotTimestamp
    ? await brandSnapshotDir(brand, snapshotTimestamp)
    : await brandDir(brand);
  if (!dir) return null;

  const selectionKey = engineSelectionKey(engine);
  const selectedEngines = selectedEnginesForScope(engine, selectionKey);
  const resultsDir = path.join(dir, "..");
  if (!snapshotTimestamp && isExactEngineScope(selectionKey)) {
    const available = await loadFileAvailableEngines(resultsDir);
    if (!available.includes(selectionKey)) return null;
  }
  if (!snapshotTimestamp) {
    dir = await existingDashboardDir(dir, selectionKey);
  }

  const categoryCardsPath = path.join(dir, "category_cards.csv");
  const h2hPath = path.join(dir, "h2h_by_competitor.csv");
  const compOnlyPath = path.join(dir, "comp_only_by_competitor.csv");
  const byPromptPath = path.join(dir, "by_prompt.csv");
  const summaryPath = path.join(dir, "summary.json");
  const neutralBrandRankingPath = path.join(dir, "neutral_brand_ranking.json");
  const compOnlyBrandRankingPath = path.join(dir, "comp_only_brand_ranking.json");

  // raw_responses.json 은 results/ (dashboard 디렉토리의 부모)에 있음
  const parsedRunsPath =
    selectionKey === "primary"
      ? await firstExistingPath([
          path.join(resultsDir, "parsed_results.csv"),
          path.join(resultsDir, "parsed_results_all.csv"),
        ])
      : selectionKey === "all"
        ? await firstExistingPath([
            path.join(resultsDir, "parsed_results_all.csv"),
            path.join(resultsDir, "parsed_results.csv"),
          ])
        : await firstExistingPath([
            path.join(resultsDir, `parsed_results_${selectionKey}.csv`),
            path.join(resultsDir, "parsed_results_all.csv"),
            path.join(resultsDir, "parsed_results.csv"),
          ]);
  const rawRunsPath =
    selectionKey === "primary"
      ? await firstExistingPath([
          path.join(resultsDir, "raw_responses.json"),
          path.join(resultsDir, "raw_all.json"),
        ])
      : selectionKey === "all"
        ? await firstExistingPath([
            path.join(resultsDir, "raw_all.json"),
            path.join(resultsDir, "raw_responses.json"),
          ])
        : await firstExistingPath([
            path.join(resultsDir, `raw_${selectionKey}.json`),
            path.join(resultsDir, "raw_all.json"),
            path.join(resultsDir, "raw_responses.json"),
          ]);
  const includeCitationSummary = options.includeCitationSummary ?? true;
  const includeParsedEnrichment = options.includeParsedEnrichment ?? true;

  // 라이브 경쟁사(Supabase 정본) — 인용 주체/경쟁사 비중 판정에 사용 (파일 stale 보정).
  const liveCompetitors = includeCitationSummary ? await getCompetitors(brand) : [];

  // by_prompt 는 인용 요약(축별 전장)의 입력이라 먼저 읽는다 (질문→가치 축 맵).
  const byPrompt = await readCsv(byPromptPath, ByPromptSchema);

  const [
    categoryCards,
    h2hByCompetitor,
    compOnlyByCompetitor,
    summary,
    mtimeRaw,
    auditMetadata,
    neutralBrandRanking,
    compOnlyBrandRanking,
    citationSummary,
    parsedAll,
  ] = await Promise.all([
    readCsv(categoryCardsPath, CategoryCardSchema),
    readCsv(h2hPath, H2HByCompetitorSchema),
    readCsv(compOnlyPath, CompOnlyByCompetitorSchema),
    readJson(summaryPath, SummarySchema),
    fileMtime(summaryPath),
    loadAuditMetadata(dir).then(async (fromFile) => {
      if (fromFile) return fromFile;
      // fallback — summary.json 안에 embed된 audit_metadata
      try {
        const raw = await readArtifactText(summaryPath);
        if (!raw) return null;
        const parsed = SummarySchema.safeParse(JSON.parse(raw));
        return parsed.success ? parsed.data.audit_metadata ?? null : null;
      } catch {
        return null;
      }
    }),
    readJson(neutralBrandRankingPath, NeutralBrandRankingSchema).then(sanitizeBrandRanking),
    readJson(compOnlyBrandRankingPath, NeutralBrandRankingSchema).then(sanitizeBrandRanking),
    includeCitationSummary
      ? loadCitationSummary(
          resultsDir,
          liveCompetitors,
          path.basename(rawRunsPath),
          path.basename(parsedRunsPath),
          selectedEngines,
          promptAxesFrom(byPrompt),
        )
      : Promise.resolve(null),
    includeParsedEnrichment
      ? readCsv(parsedRunsPath, ParsedRunSchema).then((rows) =>
          (rows ?? []).filter((row) => rowMatchesSelectedEngine(row, selectedEngines, selectionKey)),
        )
      : Promise.resolve([] as ParsedRun[]),
  ]);

  let mtime = mtimeRaw;
  const auditEnd = auditMetadata?.audit_end;
  if (auditEnd) {
    const parsed = Date.parse(auditEnd);
    if (Number.isFinite(parsed) && parsed > 0) mtime = parsed;
  }

  let effectiveMtime = mtime;
  if (snapshotTimestamp) {
    const y = Number(snapshotTimestamp.slice(0, 4));
    const mo = Number(snapshotTimestamp.slice(4, 6)) - 1;
    const d = Number(snapshotTimestamp.slice(6, 8));
    const h = Number(snapshotTimestamp.slice(9, 11));
    const mi = Number(snapshotTimestamp.slice(11, 13));
    const s = Number(snapshotTimestamp.slice(13, 15));
    const parsed = new Date(y, mo, d, h, mi, s).getTime();
    if (Number.isFinite(parsed) && parsed > 0) effectiveMtime = parsed;
  }

  const parsedByPromptId = new Map<string, ParsedRun[]>();
  for (const p of parsedAll ?? []) {
    if (!parsedByPromptId.has(p.prompt_id)) {
      parsedByPromptId.set(p.prompt_id, []);
    }
    parsedByPromptId.get(p.prompt_id)!.push(p);
  }

  const enrichedByPrompt = (byPrompt ?? []).map((r) => {
    const runs = parsedByPromptId.get(r.prompt_id) ?? [];
    const allResponses = runs
      .map((run) => run.response_preview || "")
      .filter(Boolean)
      .join("\n\n");
    const allBrands = detectBrandsForPrompt(runs, [neutralBrandRanking, compOnlyBrandRanking]);
    return {
      ...r,
      all_responses: allResponses,
      all_mentioned_brands: allBrands,
    };
  });

  return {
    brand,
    dir,
    mtime: effectiveMtime,
    categoryCards: categoryCards ?? [],
    h2hByCompetitor: h2hByCompetitor ?? [],
    compOnlyByCompetitor: compOnlyByCompetitor ?? [],
    byPrompt: enrichedByPrompt,
    summary,
    auditMetadata,
    neutralBrandRanking,
    compOnlyBrandRanking,
    citationSummary,
    snapshotTimestamp,
  };
}

const loadBrandDataForRequest = cacheForRequest(async (
  brand: string,
  snapshotTimestamp: string | null,
  engine: string | null,
  includeCitationSummary: boolean,
  includeParsedEnrichment: boolean,
): Promise<BrandData | null> => {
  return loadBrandDataInner(brand, snapshotTimestamp, engine, {
    includeCitationSummary,
    includeParsedEnrichment,
  });
});

export async function loadBrandData(
  brand: string,
  snapshotTimestamp: string | null = null,
  engine: string | null = null,
  options: LoadBrandDataOptions = {},
): Promise<BrandData | null> {
  return loadBrandDataForRequest(
    brand,
    snapshotTimestamp,
    engine,
    options.includeCitationSummary ?? true,
    options.includeParsedEnrichment ?? true,
  );
}

async function loadBrandShellDataUncached(
  brand: string,
  snapshotTimestamp: string | null,
  engine: string | null,
): Promise<BrandShellData | null> {
  if (isDbBackend()) {
    const requestedScope = snapshotTimestamp ? "primary" : engineSelectionKey(engine);
    const metricState = await resolvePublishedMetric(brand, snapshotTimestamp, requestedScope);
    if (!metricState) return null;
    const summary = metricState.payload.summary ?? null;
    let auditMetadata = summary?.audit_metadata ?? null;
    if (!auditMetadata) {
      try {
        const raw = await readRunArtifact(brand, metricState.runId, "audit_metadata.json");
        if (raw) {
          const parsed = AuditMetadataSchema.safeParse(JSON.parse(raw));
          if (parsed.success) auditMetadata = parsed.data;
        }
      } catch {
        // audit metadata가 없으면 null 유지
      }
    }
    return {
      brand,
      dir: dbDashboardDir(brand, metricState.runId, metricState.metric.scope || requestedScope),
      summary,
      auditMetadata,
      availableEngines: metricState.engines,
      snapshotTimestamp,
    };
  }

  let dir = snapshotTimestamp
    ? await brandSnapshotDir(brand, snapshotTimestamp)
    : await brandDir(brand);
  if (!dir) return null;
  const availableEngines = snapshotTimestamp
    ? []
    : await loadFileAvailableEngines(path.join(dir, ".."));
  const selectionKey = engineSelectionKey(engine);
  if (
    !snapshotTimestamp &&
    isExactEngineScope(selectionKey) &&
    !availableEngines.includes(selectionKey)
  ) {
    return null;
  }
  if (!snapshotTimestamp) {
    dir = await existingDashboardDir(dir, selectionKey);
  }
  const summaryPath = path.join(dir, "summary.json");
  const summary = await readJson(summaryPath, SummarySchema);
  const auditMetadata = summary?.audit_metadata ?? await loadResultsAuditMetadataForRequest(dir);
  return {
    brand,
    dir,
    summary,
    auditMetadata,
    availableEngines,
    snapshotTimestamp,
  };
}

const loadBrandShellDataForRequest = cacheForRequest(loadBrandShellDataUncached);

/** Data the persistent dashboard shell needs; keeps page-only report data out of the layout. */
export async function loadBrandShellData(
  brand: string,
  snapshotTimestamp: string | null = null,
  engine: string | null = null,
): Promise<BrandShellData | null> {
  return loadBrandShellDataForRequest(brand, snapshotTimestamp, engine);
}

export interface PromptRunRow {
  key: string;
  engine: string;
  run_number: number;
  parsed: ParsedRun | null;
  raw: RawResponse | null;
}

// 한 prompt에 대한 모든 run의 분류 결과 + 원본 응답을 조인.
// 수동 검증·spot check 용도.
export async function loadPromptRuns(
  brand: string,
  promptId: string,
  snapshotTimestamp: string | null = null,
  engine: string | null = null,
): Promise<PromptRunRow[] | null> {
  if (isDbBackend()) {
    const bundle = await getPublishedRunBundle(brand, snapshotTimestamp);
    if (!bundle) return null;
    const runId = bundle.run.run_id;

    const requestedScope = snapshotTimestamp ? "primary" : engineSelectionKey(engine);
    const metric = metricFromBundle(bundle, requestedScope);
    if (!metric || metric.brand_slug !== brand) return null;
    const artifactScope = metric.scope || requestedScope;
    const selectedEngines = selectedEnginesForScope(engine, requestedScope);
    const inferredEngine = selectedEngines.length === 1 ? selectedEngines[0] : "";

    const parsedArtifact = await firstRunArtifactText(brand, runId, parsedArtifactCandidates(artifactScope));
    const parsedAll = parseCsvText(
      parsedArtifact.text,
      ParsedRunSchema,
      `${brand}/${runId}/${parsedArtifact.name}`,
    ).map((r) => ({ ...r, engine: r.engine || inferredEngine }));
    const parsed = parsedAll.filter(
      (r) =>
        r.prompt_id === promptId &&
        rowMatchesSelectedEngine(r, selectedEngines, requestedScope, inferredEngine),
    );

    const rawJsonl = await readRunArtifact(brand, runId, "responses.jsonl");
    const rawArtifact = await firstRunArtifactText(brand, runId, rawArtifactCandidates(artifactScope));
    const rawSourceRows = parseRawJsonlText(rawJsonl, `${brand}/${runId}/responses.jsonl`);
    const fallbackRawRows = parseRawJsonArrayText(
      rawArtifact.text,
      `${brand}/${runId}/${rawArtifact.name}`,
    );
    const rawAll = (rawSourceRows.length > 0 ? rawSourceRows : fallbackRawRows)
      .map((r) => ({ ...r, engine: r.engine || inferredEngine }))
      .filter((r) => rowMatchesSelectedEngine(r, selectedEngines, requestedScope, inferredEngine));
    const raw = rawAll.filter((r) => r.prompt_id === promptId);

    const keys = new Set<string>();
    const keyOf = (engineValue: string, runNumber: number) =>
      `${engineValue || "primary"}::${runNumber}`;
    parsed.forEach((p) => keys.add(keyOf(p.engine || inferredEngine, p.run_number)));
    raw.forEach((r) => keys.add(keyOf(r.engine || inferredEngine, r.run_number)));

    return Array.from(keys)
      .sort((a, b) => {
        const [ae, ar] = a.split("::");
        const [be, br] = b.split("::");
        const ai = ENGINE_ORDER.indexOf(ae as EngineCode);
        const bi = ENGINE_ORDER.indexOf(be as EngineCode);
        const ao = ai >= 0 ? ai : ENGINE_ORDER.length;
        const bo = bi >= 0 ? bi : ENGINE_ORDER.length;
        return ao - bo || Number(ar) - Number(br);
      })
      .map((key) => {
        const [engineValue, run] = key.split("::");
        const runNumber = Number(run);
        const normalizedEngine = engineValue === "primary" ? "" : engineValue;
        return {
          key,
          engine: normalizedEngine ? engineLabel(normalizedEngine) : "",
          run_number: runNumber,
          parsed:
            parsed.find((p) => keyOf(p.engine || inferredEngine, p.run_number) === key) ?? null,
          raw:
            raw.find((r) => keyOf(r.engine || inferredEngine, r.run_number) === key) ?? null,
        };
      });
  }

  const dir = snapshotTimestamp
    ? await brandSnapshotDir(brand, snapshotTimestamp)
    : await brandDir(brand);
  if (!dir) return null;

  // brand results 디렉토리 = dashboard 디렉토리의 부모
  const resultsDir = path.join(dir, "..");

  const selectionKey = engineSelectionKey(engine);
  const selectedEngines = selectedEnginesForScope(engine, selectionKey);
  if (!snapshotTimestamp && isExactEngineScope(selectionKey)) {
    const available = await loadFileAvailableEngines(resultsDir);
    if (!available.includes(selectionKey)) return null;
  }
  const inferredEngine = selectedEngines.length === 1 ? selectedEngines[0] : "";
  const parsedPath = await firstExistingPath(
    parsedArtifactCandidates(selectionKey).map((name) => path.join(resultsDir, name)),
  );
  const rawPath = await firstExistingPath(
    rawArtifactCandidates(selectionKey).map((name) => path.join(resultsDir, name)),
  );

  const parsedAll = ((await readCsv(parsedPath, ParsedRunSchema)) ?? []).map((r) => ({
    ...r,
    engine: r.engine || inferredEngine,
  }));
  const parsed = parsedAll.filter(
    (r) =>
      r.prompt_id === promptId &&
      rowMatchesSelectedEngine(r, selectedEngines, selectionKey, inferredEngine),
  );

  let rawAll: RawResponse[] = [];
  try {
    const text = await readArtifactText(rawPath);
    if (!text) throw new Error("raw response file not found");
    const arr = JSON.parse(text);
    if (Array.isArray(arr)) {
      rawAll = arr
        .map((x) => RawResponseSchema.safeParse(x))
        .filter((r): r is z.SafeParseSuccess<RawResponse> => r.success)
        .map((r) => ({ ...r.data, engine: r.data.engine || inferredEngine }))
        .filter((r) => rowMatchesSelectedEngine(r, selectedEngines, selectionKey, inferredEngine));
    }
  } catch {
    // raw 없으면 parsed만으로 진행
  }
  const raw = rawAll.filter((r) => r.prompt_id === promptId);

  // run_number 기준 outer join
  const keys = new Set<string>();
  const keyOf = (engineValue: string, runNumber: number) =>
    `${engineValue || "primary"}::${runNumber}`;
  parsed.forEach((p) => keys.add(keyOf(p.engine || inferredEngine, p.run_number)));
  raw.forEach((r) => keys.add(keyOf(r.engine || inferredEngine, r.run_number)));

  return Array.from(keys)
    .sort((a, b) => {
      const [ae, ar] = a.split("::");
      const [be, br] = b.split("::");
      const ai = ENGINE_ORDER.indexOf(ae as EngineCode);
      const bi = ENGINE_ORDER.indexOf(be as EngineCode);
      const ao = ai >= 0 ? ai : ENGINE_ORDER.length;
      const bo = bi >= 0 ? bi : ENGINE_ORDER.length;
      return ao - bo || Number(ar) - Number(br);
    })
    .map((key) => {
      const [engineValue, run] = key.split("::");
      const runNumber = Number(run);
      const normalizedEngine = engineValue === "primary" ? "" : engineValue;
      return {
        key,
        engine: normalizedEngine ? engineLabel(normalizedEngine) : "",
        run_number: runNumber,
        parsed:
          parsed.find((p) => keyOf(p.engine || inferredEngine, p.run_number) === key) ?? null,
        raw:
          raw.find((r) => keyOf(r.engine || inferredEngine, r.run_number) === key) ?? null,
      };
    });
}

export interface ReviewFlag {
  prompt_id: string;
  run_number: number;
  flagged: boolean;
  note: string;
  updated_at: string;
}

// review_flags.json — 사용자가 spot-check 중 표시한 의심·메모.
// 단순 파일 저장 (per-brand). 페이지 로드 시 서버에서 같이 읽어 props로 내려줌.
export async function loadReviewFlags(
  brand: string,
): Promise<ReviewFlag[]> {
  const dir = await brandDir(brand);
  if (!dir) return [];
  const p = path.join(dir, "..", "review_flags.json");
  try {
    const text = await readArtifactText(p);
    if (!text) return [];
    const data = JSON.parse(text);
    return Array.isArray(data?.flags) ? data.flags : [];
  } catch {
    return [];
  }
}
