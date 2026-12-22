// 사이트 진단(tech/blog audit) 계약 — 수집 JSON zod 스키마·리포트 타입·라벨만 담은 순수 모듈.
// 판정·점수 파생은 ./judge-{common,tech,blog}.ts (tech_audit/blog_audit judge.py 포팅).

import { z } from "zod";

export const TECH_VERDICT_VERSION = "tech-verdict-v2";
export const BLOG_VERDICT_VERSION = "blog-verdict-v2";

export type VerdictLevel = "ok" | "warning" | "problem" | "error" | "na";
export type Priority = "P0" | "P1" | "P2";

export const LEVEL_LABELS: Record<VerdictLevel, string> = {
  ok: "OK",
  warning: "경고",
  problem: "문제",
  error: "측정실패",
  na: "해당없음",
};

export interface LevelCounts {
  ok: number;
  warning: number;
  problem: number;
  error: number;
  na: number;
}

export interface CategoryScore {
  key: string;
  label: string;
  score: number | null;
  counts: LevelCounts;
}

export interface AuditIssue {
  id: string;
  title: string;
  level: "warning" | "problem";
  priority: Priority;
  action: string;
  evidence: string;
  /** 영향 받은 URL/페이지 목록 (호스트 체크는 빈 배열) */
  targets: string[];
  /** AI 검색엔진의 발견·인용 능력에 직접 영향을 주는 체크인지 */
  geoImpact: boolean;
}

export interface GeoVisibilityScore {
  score: number | null;
  counts: LevelCounts;
}

export interface AuditFinding {
  id: string;
  title: string;
  level: VerdictLevel;
  evidence: string;
}

export interface TechPageSummary {
  url: string;
  pageType: string;
  statusCode: number | null;
  counts: LevelCounts;
  findings: AuditFinding[];
}

export interface AuditExecutionMetadata {
  runId: string | null;
  asOf: string;
  protocolVersion: string;
  collectorVersion: string | null;
  collectionMode: string | null;
  javascriptRendering: boolean;
  extractorVersion: string | null;
  extractorStrategy: string | null;
}

export interface TechCoverageTypeCounts {
  discovered: number | null;
  eligible: number | null;
  sampled: number;
}

export interface TechAuditCoverage {
  mode: "representative" | "capped_full" | "unknown";
  discoveredUrlCount: number | null;
  eligibleUrlCount: number | null;
  sampledPageCount: number;
  excludedByRobotsCount: number | null;
  /** 상세 점검 표본/실행 상한으로 적격 URL 일부가 빠졌는지 */
  truncated: boolean;
  /** sitemap URL 발견 단계 자체가 수집기 상한에서 잘렸는지 */
  sitemapDiscoveryTruncated: boolean;
  sitemapDiscoveryMaxUrls: number | null;
  countsByType: Record<string, TechCoverageTypeCounts>;
}

export interface TechAuditReport {
  schemaVersion: string;
  verdictVersion: string;
  execution: AuditExecutionMetadata;
  coverage: TechAuditCoverage;
  generatedAt: string;
  siteUrl: string;
  platform: string;
  score: number | null;
  counts: LevelCounts;
  categories: CategoryScore[];
  issues: AuditIssue[];
  measurementFailures: AuditFinding[];
  hostFindings: Array<AuditFinding & { category: string }>;
  pages: TechPageSummary[];
  blogDetected: string | null;
  /** AI 검색엔진(ChatGPT/Perplexity 등)의 발견·인용 능력만 따로 뽑은 점수 */
  geo: GeoVisibilityScore;
  /** 비개발자가 한 줄로 읽을 수 있는 요약 문장 */
  headline: string;
}

export interface BlogMetricRow extends AuditFinding {
  category: string;
}

export interface BlogAuditReport {
  schemaVersion: string;
  verdictVersion: string;
  execution: AuditExecutionMetadata;
  generatedAt: string;
  blogUrl: string;
  platform: string;
  crawlStrategy: string;
  crawlNotes: string;
  postsCrawled: number;
  score: number | null;
  counts: LevelCounts;
  categories: CategoryScore[];
  issues: AuditIssue[];
  measurementFailures: AuditFinding[];
  metrics: BlogMetricRow[];
  limitations: string[];
}

// ---------------------------------------------------------------------------
// 수집 JSON 스키마 — 수집기 출력이 진화해도 페이지가 깨지지 않도록 느슨하게 정의.

export const ObservedSchema = z.record(z.unknown()).nullish();
export const OptionalCountSchema = z.number().finite().nonnegative().nullish().catch(null);

export const AuditProvenanceSchema = z
  .object({
    collector: z
      .object({
        name: z.string().nullish(),
        version: z.string().nullish(),
      })
      .partial()
      .passthrough()
      .nullish(),
    protocol: z
      .object({
        version: z.string().nullish(),
        raw_version: z.string().nullish(),
        mode: z.string().nullish(),
        javascript_rendering: z.boolean().nullish(),
      })
      .partial()
      .passthrough()
      .nullish(),
    extractor: z
      .object({
        protocol_version: z.string().nullish(),
        strategy: z.string().nullish(),
      })
      .partial()
      .passthrough()
      .nullish(),
  })
  .partial()
  .passthrough();

export const SampleCoverageSchema = z
  .object({
    mode: z.string().nullish(),
    discovered_url_count: OptionalCountSchema,
    eligible_url_count: OptionalCountSchema,
    sampled_page_count: OptionalCountSchema,
    excluded_by_robots_count: OptionalCountSchema,
    truncated: z.boolean().nullish().catch(null),
    sitemap_discovery_truncated: z.boolean().nullish().catch(null),
    sitemap_discovery_max_urls: OptionalCountSchema,
    counts_by_type: z.record(z.unknown()).catch({}),
    // 수집기 전환기의 상세 필드도 읽어 canonical report로 정규화한다.
    discovered_count: OptionalCountSchema,
    eligible_count: OptionalCountSchema,
    sampled_count: OptionalCountSchema,
    excluded_robots_count: OptionalCountSchema,
    discovered_by_type: z.record(z.number()).catch({}),
    eligible_by_type: z.record(z.number()).catch({}),
    sampled_by_type: z.record(z.number()).catch({}),
  })
  .partial()
  .passthrough();

export const TechCheckSchema = z.object({
  id: z.string(),
  category: z.string().catch("other"),
  target_url: z.string().nullish(),
  status: z.string().catch(""),
  observed: ObservedSchema,
});

export const TechPageSchema = z.object({
  url: z.string(),
  page_type: z.string().catch(""),
  status_code: z.number().nullish(),
  checks: z.array(TechCheckSchema).catch([]),
});

export const TechAuditSchema = z.object({
  schema_version: z.string().optional(),
  protocol_version: z.string().nullish(),
  run_id: z.string().nullish(),
  as_of: z.string().nullish(),
  provenance: AuditProvenanceSchema.nullish(),
  brand_name: z.string().nullish(),
  brand_slug: z.string().nullish(),
  generated_at: z.string().catch(""),
  inputs: z
    .object({
      site_url: z.string().nullish(),
      platform: z.string().nullish(),
    })
    .partial()
    .nullish(),
  host_checks: z.array(TechCheckSchema).catch([]),
  sitemap_url_count: OptionalCountSchema,
  sitemap_collection: z
    .object({
      truncated: z.boolean().nullish(),
      limits: z
        .object({
          max_urls: OptionalCountSchema,
        })
        .partial()
        .passthrough()
        .nullish(),
    })
    .partial()
    .passthrough()
    .nullish(),
  sample_coverage: SampleCoverageSchema.nullish(),
  sampled_pages: z.array(TechPageSchema).catch([]),
  blog_discovery: z
    .object({
      found: z.boolean().catch(false),
      blog_targets: z
        .array(z.object({ url: z.string().nullish() }).passthrough())
        .catch([]),
    })
    .nullish(),
});

export type TechAuditData = z.infer<typeof TechAuditSchema>;

export const BlogAuditSchema = z.object({
  schema_version: z.string().optional(),
  protocol_version: z.string().nullish(),
  run_id: z.string().nullish(),
  as_of: z.string().nullish(),
  provenance: AuditProvenanceSchema.nullish(),
  brand_name: z.string().nullish(),
  brand_slug: z.string().nullish(),
  generated_at: z.string().catch(""),
  blog: z
    .object({
      url: z.string().nullish(),
      platform: z.string().nullish(),
      crawl_strategy: z.string().nullish(),
      crawl_notes: z.string().nullish(),
      posts_attempted: z.number().nullish(),
      posts_crawled: z.number().nullish(),
      posts_failed: z.number().nullish(),
    })
    .partial()
    .nullish(),
  frequency: z.record(z.unknown()).nullish(),
  length: z.record(z.unknown()).nullish(),
  keyword_coverage: z
    .array(
      z.object({
        term: z.string().catch(""),
        type: z.string().catch(""),
        coverage_pct: z.number().nullish(),
      }),
    )
    .catch([]),
  duplicates: z
    .object({
      exact_groups: z.array(z.unknown()).catch([]),
      near_dup_pairs: z.array(z.unknown()).catch([]),
    })
    .partial()
    .nullish(),
  h1_pattern: z.record(z.unknown()).nullish(),
  content_depth: z.record(z.unknown()).nullish(),
  meta_status: z
    .array(z.object({ meta_desc_present: z.boolean().catch(false) }).passthrough())
    .catch([]),
  internal_link_graph: z
    .object({
      nodes: z.array(z.unknown()).catch([]),
      orphans: z.array(z.unknown()).catch([]),
    })
    .partial()
    .nullish(),
});

export type BlogAuditData = z.infer<typeof BlogAuditSchema>;
export const TECH_CHECK_TITLES: Record<string, string> = {
  https_enabled: "HTTPS 사용",
  http_to_https_redirect: "HTTP→HTTPS 리다이렉트",
  hsts: "HSTS 헤더",
  csp: "Content-Security-Policy",
  x_frame_options: "X-Frame-Options 헤더",
  x_content_type_options: "X-Content-Type-Options 헤더",
  referrer_policy: "Referrer-Policy 헤더",
  permissions_policy: "Permissions-Policy 헤더",
  server_header_leak: "서버 버전 정보 노출",
  cookie_flags: "쿠키 보안 속성",
  robots_present: "robots.txt 제공",
  robots_blocks_all: "전체 크롤 차단",
  robots_lists_sitemap: "robots.txt의 sitemap 안내",
  ai_search_crawler_access: "AI 검색 크롤러 접근",
  llms_txt_present: "llms.txt 제공",
  favicon_present: "파비콘",
  sitemap_present: "sitemap.xml 제공",
  sitemap_valid_xml: "sitemap XML 유효성",
  sitemap_index_resolves: "sitemap index 연결",
  response_status: "HTTP 응답 상태",
  page_weight_html: "HTML 용량",
  title_present: "title 태그",
  meta_description_present: "meta description",
  canonical_present: "canonical URL",
  h1_count: "H1 구조",
  og_tags: "Open Graph 메타",
  twitter_card: "Twitter Card 메타",
  jsonld_present: "JSON-LD 구조화 데이터",
  jsonld_valid: "JSON-LD 구문",
  jsonld_types: "JSON-LD 타입 적합성",
  hreflang_present: "hreflang",
  viewport_meta: "viewport 메타",
  charset_declared: "문자 인코딩 선언",
  html_lang: "html lang 속성",
  images_alt_coverage: "이미지 alt 커버리지",
  mixed_content: "혼합 콘텐츠(HTTP 리소스)",
  noindex_meta: "noindex 설정",
  ai_crawler_purpose_policy: "AI 크롤러 용도별 정책",
  soft_404: "soft-404 (없는 페이지 응답)",
  visible_text_volume: "JS 없이 보이는 본문량",
  sitemap_detail_coverage: "sitemap 상세 페이지 커버리지",
  sitemap_size_limit: "sitemap 규모 한도",
  jsonld_org_identity: "Organization @id 일관성",
};

export const TECH_CATEGORY_LABELS: Record<string, string> = {
  security: "보안",
  crawlability: "수집·크롤링",
  page: "페이지 품질",
  other: "기타",
};

export interface TechVerdict {
  id: string;
  category: string;
  level: VerdictLevel;
  evidence: string;
  action: string;
  url: string;
}

export const BLOG_CATEGORY_LABELS: Record<string, string> = {
  publishing: "발행 활동",
  quality: "콘텐츠 품질",
  structure: "구조·메타",
};

// ops/site_cycle.py 가 brands/<slug>/site_audit_status.json 으로 남기는 진단 상태.
// unknown/needs_check 는 "확인 못 함"이다 — 문제 0건으로 읽으면 안 된다.
export const SITE_AUDIT_STATES = ["ok", "unknown", "needs_check"] as const;
export type SiteAuditState = (typeof SITE_AUDIT_STATES)[number];

export const SiteAuditStatusSchema = z.object({
  kind: z.enum(["tech", "blog", "none"]),
  checked_at: z.string().min(1),
  state: z.enum(SITE_AUDIT_STATES),
  reason: z.string().default(""),
});
export type SiteAuditStatus = z.infer<typeof SiteAuditStatusSchema>;

// map_audit/collect.py 가 brands/<slug>/map_audit/map_audit_<stamp>.json 으로 남기는 지도 정보 점검 결과.
// state 중 ok·not_found·ambiguous 만 "확인함"이다. no_key·error·budget·no_reference 는 "확인 못 함"(항목을 만들지 않는다).
// carried=true 인 블록은 이번에 확인하지 못해 지난 확인 결과를 이어받은 것 — 항목은 보이되 '이번 확인'으로 세지 않는다.
export const MAP_PLATFORMS = ["naver", "kakao", "google"] as const;
export type MapPlatform = (typeof MAP_PLATFORMS)[number];
export const MAP_STATES = ["ok", "no_key", "error", "not_found", "ambiguous", "no_reference", "budget"] as const;
export type MapState = (typeof MAP_STATES)[number];
export const MAP_CHECKED_STATES: readonly MapState[] = ["ok", "not_found", "ambiguous"];
export const MAP_FIELDS = ["name", "address", "phone"] as const;
export type MapField = (typeof MAP_FIELDS)[number];

const nullableText = z.string().nullable().optional().transform((v) => v ?? null);

export const MapPlaceSchema = z.object({
  place_name: nullableText,
  address: nullableText,
  road_address: nullableText,
  phone: nullableText,
  url: nullableText,
});
export type MapPlace = z.infer<typeof MapPlaceSchema>;

export const MapPlatformResultSchema = z.object({
  state: z.enum(MAP_STATES),
  place: MapPlaceSchema.nullable().optional(),
  candidates: z.array(MapPlaceSchema).optional(),
  checked_fields: z.array(z.string()).optional(),
  // 이번 점검에서 확인하지 못해 직전 보고서의 마지막 확인 결과를 이어받은 블록(이전 형식의 보고서에는 없다).
  carried: z.boolean().optional().catch(undefined),
  carried_checked_at: z.string().nullable().optional().catch(undefined),
  last_attempt_state: z.string().nullable().optional().catch(undefined),
});
export type MapPlatformResult = z.infer<typeof MapPlatformResultSchema>;

export const MapFindingSchema = z.object({
  platform: z.enum(MAP_PLATFORMS),
  field: z.string(),
  verdict: z.enum(["match", "wrong", "needs_check", "no_reference"]),
  severity: z.number().int().nullable().optional(),
  kind: z.string().nullable().optional(),
  claimed: z.string().default(""),
  reference: z.string().default(""),
});
export type MapFinding = z.infer<typeof MapFindingSchema>;

export const MapAuditSchema = z.object({
  version: z.number().int(),
  checked_at: z.string().min(1),
  platforms: z.object({
    naver: MapPlatformResultSchema.optional(),
    kakao: MapPlatformResultSchema.optional(),
    google: MapPlatformResultSchema.optional(),
  }),
  findings: z.array(MapFindingSchema).default([]),
});
export type MapAuditReport = z.infer<typeof MapAuditSchema>;
