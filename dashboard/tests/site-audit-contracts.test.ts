import assert from "node:assert/strict";
import test from "node:test";
import {
  BlogAuditSchema,
  BLOG_VERDICT_VERSION,
  TechAuditSchema,
  TECH_VERDICT_VERSION,
} from "../lib/site-audit/contracts";
import { emptyCounts, scoreFromCounts } from "../lib/site-audit/judge-common";
import { evaluateTechAudit, evaluateTechCheck, techPriority } from "../lib/site-audit/judge-tech";
import { blogPriority, evaluateBlogAudit } from "../lib/site-audit/judge-blog";

function techCheck(
  id: string,
  status: string,
  observed: Record<string, unknown>,
  category = "security",
) {
  return { id, category, target_url: "https://example.com/", status, observed };
}

// ---------------------------------------------------------------------------
// 점수 환산

test("scoreFromCounts: OK 1점·경고 0.5점·문제 0점, na/error 분모 제외", () => {
  assert.equal(scoreFromCounts({ ...emptyCounts(), ok: 4 }), 100);
  assert.equal(scoreFromCounts({ ...emptyCounts(), ok: 2, warning: 2 }), 75);
  assert.equal(scoreFromCounts({ ...emptyCounts(), ok: 1, warning: 1, problem: 2 }), 38);
  assert.equal(scoreFromCounts({ ...emptyCounts(), na: 3, error: 2 }), null);
});

// ---------------------------------------------------------------------------
// Tech 판정 임계값 (tech-verdict-v1과 동일해야 한다)

test("evaluateTechCheck: HSTS 강도별 ok/warning/problem", () => {
  const strong = techCheck("hsts", "ok_observed", {
    present: true,
    max_age: 31536000,
    include_subdomains: true,
  });
  assert.equal(evaluateTechCheck(strong).level, "ok");

  const weak = techCheck("hsts", "ok_observed", { present: true, max_age: 300 });
  assert.equal(evaluateTechCheck(weak).level, "warning");

  const absent = techCheck("hsts", "not_present", { present: false });
  assert.equal(evaluateTechCheck(absent).level, "problem");
});

test("evaluateTechCheck: cookie_flags — 쿠키 없으면 na, 일부 적용 warning, 전무 problem", () => {
  assert.equal(
    evaluateTechCheck(techCheck("cookie_flags", "ok_observed", { has_set_cookie: false })).level,
    "na",
  );
  assert.equal(
    evaluateTechCheck(
      techCheck("cookie_flags", "ok_observed", {
        has_set_cookie: true,
        secure: true,
        httponly: false,
        samesite: false,
      }),
    ).level,
    "warning",
  );
  assert.equal(
    evaluateTechCheck(
      techCheck("cookie_flags", "ok_observed", { has_set_cookie: true }),
    ).level,
    "problem",
  );
});

test("evaluateTechCheck: title 길이 경계 10~60자", () => {
  const at = (length: number) =>
    evaluateTechCheck(
      techCheck("title_present", "ok_observed", { present: true, length }, "page"),
    ).level;
  assert.equal(at(10), "ok");
  assert.equal(at(60), "ok");
  assert.equal(at(9), "warning");
  assert.equal(at(61), "warning");
  assert.equal(
    evaluateTechCheck(
      techCheck("title_present", "not_present", { present: false }, "page"),
    ).level,
    "problem",
  );
});

test("evaluateTechCheck: PDP는 JSON-LD 부재·Product 누락이 problem", () => {
  const missing = techCheck("jsonld_present", "not_present", { present: false }, "page");
  assert.equal(evaluateTechCheck(missing, "pdp").level, "problem");
  assert.equal(evaluateTechCheck(missing, "main").level, "warning");

  const noProduct = techCheck(
    "jsonld_types",
    "ok_observed",
    { types: ["Organization"], has_product: false },
    "page",
  );
  assert.equal(evaluateTechCheck(noProduct, "pdp").level, "problem");
  assert.equal(evaluateTechCheck(noProduct, "main").level, "ok");
});

test("evaluateTechCheck: 수집 오류는 error, 관측된 구문 오류는 problem", () => {
  const transport = techCheck("csp", "error", {});
  assert.equal(evaluateTechCheck(transport).level, "error");

  // 구문 오류는 성공적으로 관측된 사이트 문제 — 측정실패로 빠지면 안 된다.
  const badXml = techCheck("sitemap_valid_xml", "error", { valid_xml: false }, "crawlability");
  assert.equal(evaluateTechCheck(badXml).level, "problem");
});

test("evaluateTechCheck: 규칙 없는 체크는 not_present만 warning", () => {
  assert.equal(
    evaluateTechCheck(techCheck("twitter_card", "not_present", { present: false }, "page")).level,
    "warning",
  );
  assert.equal(
    evaluateTechCheck(
      techCheck("page_weight_html", "ok_observed", { html_bytes: 12345 }, "page"),
    ).level,
    "ok",
  );
});

test("techPriority: 크리티컬 체크의 problem만 P0", () => {
  assert.equal(techPriority("https_enabled", "problem"), "P0");
  assert.equal(techPriority("noindex_meta", "problem"), "P0");
  assert.equal(techPriority("og_tags", "problem"), "P1");
  assert.equal(techPriority("https_enabled", "warning"), "P2");
});

test("techPriority: GEO 레버리지가 큰 warning(llms.txt·AI 크롤러 접근)은 P2가 아니라 P1", () => {
  assert.equal(techPriority("llms_txt_present", "warning"), "P1");
  assert.equal(techPriority("ai_search_crawler_access", "warning"), "P1");
  // 보안 헤더 warning은 여전히 P2 — GEO와 무관하므로 우선순위를 올리지 않는다
  assert.equal(techPriority("hsts", "warning"), "P2");
});

test("evaluateTechCheck: HSTS 근거 문자열은 warning 사유(유효기간·하위도메인)를 담는다", () => {
  const weak = evaluateTechCheck(
    techCheck("hsts", "ok_observed", { present: true, max_age: 300, include_subdomains: false }),
  );
  assert.equal(weak.level, "warning");
  assert.match(weak.evidence, /유효기간 1년 미만/);
  assert.match(weak.evidence, /하위도메인 미포함/);
});

// ---------------------------------------------------------------------------
// Tech 리포트 합성

const TECH_FIXTURE = {
  schema_version: "1.0",
  run_id: "20260724T010203.456789Z",
  as_of: "2026-07-24T01:02:03.456789Z",
  provenance: {
    collector: { name: "tech_audit.collect", version: "tech-collector-v2" },
    protocol: {
      raw_version: "tech-audit-raw-v2",
      mode: "static_http",
      javascript_rendering: false,
    },
  },
  brand_name: "테스트",
  brand_slug: "test_brand",
  generated_at: "2026-07-04T13:53:26",
  inputs: { site_url: "https://example.com", platform: "cafe24", url_source: "cli" },
  sitemap_url_count: 12,
  sample_coverage: {
    mode: "representative",
    discovered_url_count: 12,
    eligible_url_count: 10,
    sampled_page_count: 2,
    excluded_by_robots_count: 2,
    truncated: false,
    sitemap_discovery_truncated: false,
    sitemap_discovery_max_urls: 2000,
    counts_by_type: {
      main: { discovered: 1, eligible: 1, sampled: 1, excluded_by_robots: 0 },
      pdp: { discovered: 8, eligible: 7, sampled: 1, excluded_by_robots: 1 },
      category: { discovered: 3, eligible: 2, sampled: 0, excluded_by_robots: 1 },
    },
  },
  host_checks: [
    techCheck("https_enabled", "ok_observed", { https: true, status_code: 200 }),
    techCheck("hsts", "not_present", { present: false }),
    techCheck("sitemap_present", "ok_observed", { present: true, url_count: 12 }, "crawlability"),
  ],
  sampled_pages: [
    {
      url: "https://example.com/",
      page_type: "main",
      status_code: 200,
      checks: [
        techCheck("title_present", "ok_observed", { present: true, length: 30 }, "page"),
        techCheck("og_tags", "not_present", { present: false }, "page"),
      ],
    },
    {
      url: "https://example.com/product",
      page_type: "pdp",
      status_code: 200,
      checks: [
        techCheck("og_tags", "not_present", { present: false }, "page"),
        techCheck("jsonld_present", "not_present", { present: false }, "page"),
      ],
    },
  ],
  blog_discovery: {
    found: true,
    blog_targets: [{ url: "https://blog.naver.com/test", platform_guess: "naver_blog" }],
  },
  errors: [],
};

test("evaluateTechAudit: 같은 체크는 페이지를 묶어 한 개선 항목으로 만든다", () => {
  const parsed = TechAuditSchema.parse(TECH_FIXTURE);
  const report = evaluateTechAudit(parsed);

  const ogIssue = report.issues.find((issue) => issue.id === "og_tags");
  assert.ok(ogIssue);
  assert.equal(ogIssue.level, "problem");
  assert.equal(ogIssue.priority, "P1");
  assert.equal(ogIssue.targets.length, 2);

  const jsonldIssue = report.issues.find((issue) => issue.id === "jsonld_present");
  assert.ok(jsonldIssue);
  assert.equal(jsonldIssue.priority, "P1");
  assert.deepEqual(jsonldIssue.targets, ["https://example.com/product"]);

  // 정렬: 우선순위(P0→P2)가 뒤로 갈수록 낮아지지 않는다
  const order = { P0: 0, P1: 1, P2: 2 } as const;
  for (let i = 1; i < report.issues.length; i++) {
    assert.ok(order[report.issues[i - 1].priority] <= order[report.issues[i].priority]);
  }

  assert.equal(report.counts.ok, 3);
  assert.equal(report.counts.problem, 4); // hsts + og_tags×2 + jsonld_present(pdp)
  assert.equal(report.score, scoreFromCounts(report.counts));
  assert.equal(report.schemaVersion, "1.0");
  assert.equal(report.verdictVersion, TECH_VERDICT_VERSION);
  assert.equal(report.execution.runId, "20260724T010203.456789Z");
  assert.equal(report.execution.asOf, "2026-07-24T01:02:03.456789Z");
  assert.equal(report.execution.protocolVersion, "tech-audit-raw-v2");
  assert.equal(report.execution.collectorVersion, "tech-collector-v2");
  assert.equal(report.execution.collectionMode, "static_http");
  assert.equal(report.execution.javascriptRendering, false);
  assert.equal(report.coverage.mode, "representative");
  assert.equal(report.coverage.discoveredUrlCount, 12);
  assert.equal(report.coverage.eligibleUrlCount, 10);
  assert.equal(report.coverage.sampledPageCount, 2);
  assert.equal(report.coverage.excludedByRobotsCount, 2);
  assert.equal(report.coverage.sitemapDiscoveryTruncated, false);
  assert.equal(report.coverage.sitemapDiscoveryMaxUrls, 2000);
  assert.deepEqual(report.coverage.countsByType.pdp, {
    discovered: 8,
    eligible: 7,
    sampled: 1,
  });
  assert.equal(report.blogDetected, "https://blog.naver.com/test");
  assert.equal(report.pages.length, 2);
  assert.deepEqual(
    report.categories.map((cat) => cat.key),
    ["security", "crawlability", "page"],
  );
  assert.deepEqual(evaluateTechAudit(parsed), report);
});

test("evaluateTechAudit: GEO 점수는 AI 발견·인용 관련 체크만으로 계산되고, 헤드라인·geoImpact가 채워진다", () => {
  const parsed = TechAuditSchema.parse(TECH_FIXTURE);
  const report = evaluateTechAudit(parsed);

  // GEO 대상: sitemap_present(ok) · title_present(ok) · og_tags×2(problem) · jsonld_present(problem)
  assert.deepEqual(report.geo.counts, { ok: 2, warning: 0, problem: 3, error: 0, na: 0 });
  assert.equal(report.geo.score, 40);
  // hsts(problem)는 보안 헤더라 GEO 점수에 들어가지 않는다
  assert.notEqual(report.counts.problem, report.geo.counts.problem);

  assert.ok(report.headline.length > 0);
  assert.match(report.headline, /AI 검색엔진/);

  const ogIssue = report.issues.find((issue) => issue.id === "og_tags");
  assert.equal(ogIssue?.geoImpact, true);
  const hstsIssue = report.issues.find((issue) => issue.id === "hsts");
  assert.equal(hstsIssue?.geoImpact, false);
});

test("TechAuditSchema: 낯선 필드·누락 필드에도 파싱이 깨지지 않는다", () => {
  const parsed = TechAuditSchema.parse({
    generated_at: "2026-07-12T00:00:00",
    host_checks: [{ id: "https_enabled", status: "ok_observed", extra_field: 1 }],
    sitemap_urls: ["https://example.com/a"],
    sampled_pages: [],
  });
  assert.equal(parsed.host_checks.length, 1);
  const report = evaluateTechAudit(parsed);
  assert.equal(report.pages.length, 0);
  assert.equal(report.blogDetected, null);
  assert.equal(report.execution.runId, null);
  assert.equal(report.execution.protocolVersion, "legacy-unversioned");
  assert.equal(report.coverage.mode, "unknown");
  assert.equal(report.coverage.discoveredUrlCount, null);
  assert.equal(report.coverage.sampledPageCount, 0);
});

test("TechAuditSchema: capped_full과 전환기 coverage alias를 정규화한다", () => {
  const report = evaluateTechAudit(
    TechAuditSchema.parse({
      protocol_version: "tech-top-level-v2",
      generated_at: "2026-07-24T00:00:00Z",
      sitemap_url_count: 4,
      sample_coverage: {
        mode: "capped_full",
        discovered_count: 4,
        eligible_count: 3,
        sampled_count: 3,
        excluded_robots_count: 1,
        truncated: true,
        discovered_by_type: { main: 1, pdp: 3 },
        eligible_by_type: { main: 1, pdp: 2 },
        sampled_by_type: { main: 1, pdp: 2 },
      },
      host_checks: [],
      sampled_pages: [],
    }),
  );

  assert.equal(report.execution.protocolVersion, "tech-top-level-v2");
  assert.equal(report.coverage.mode, "capped_full");
  assert.equal(report.coverage.truncated, true);
  assert.equal(report.coverage.discoveredUrlCount, 4);
  assert.deepEqual(report.coverage.countsByType.main, {
    discovered: 1,
    eligible: 1,
    sampled: 1,
  });
});

test("TechAuditSchema: 상세 점검 상한과 sitemap 발견 상한을 구분한다", () => {
  const report = evaluateTechAudit(
    TechAuditSchema.parse({
      generated_at: "2026-07-24T00:00:00Z",
      sample_coverage: {
        mode: "capped_full",
        discovered_url_count: 2000,
        eligible_url_count: 2000,
        sampled_page_count: 2000,
        truncated: false,
        sitemap_discovery_truncated: true,
        sitemap_discovery_max_urls: 2000,
      },
      sitemap_collection: {
        truncated: true,
        limits: { max_urls: 2000 },
      },
      host_checks: [],
      sampled_pages: [],
    }),
  );

  assert.equal(report.coverage.truncated, false);
  assert.equal(report.coverage.sitemapDiscoveryTruncated, true);
  assert.equal(report.coverage.sitemapDiscoveryMaxUrls, 2000);
});

// ---------------------------------------------------------------------------
// Blog 판정 (blog-verdict-v1과 동일해야 한다)

const BLOG_FIXTURE = {
  schema_version: "1.0",
  protocol_version: "blog-audit-protocol-v2",
  run_id: "20260724T020304.567890Z",
  as_of: "2026-07-24T02:03:04.567890Z",
  provenance: {
    collector: { name: "blog_audit.collect", version: "blog-collector-v2" },
    protocol: { version: "blog-audit-protocol-v2" },
    extractor: {
      protocol_version: "blog-extractor-v2",
      strategy: "trafilatura_then_lxml",
    },
  },
  brand_name: "테스트",
  brand_slug: "test_brand",
  generated_at: "2026-07-12T00:00:00",
  blog: {
    url: "https://blog.naver.com/test",
    platform: "naver_blog",
    crawl_strategy: "rss",
    crawl_notes: "",
    posts_crawled: 20,
  },
  frequency: { posts_per_week: 1.2, last_post_age_days: 45 },
  length: { avg_chars: 800 },
  keyword_coverage: [
    { term: "테스트브랜드", type: "brand", posts_hit: 12, coverage_pct: 60 },
    { term: "카테고리어", type: "category", posts_hit: 1, coverage_pct: 5 },
    { term: "경쟁사", type: "competitor", posts_hit: 3, coverage_pct: 15 },
  ],
  duplicates: { exact_groups: [], near_dup_pairs: [{ a: "u1", b: "u2", similarity: 0.9 }] },
  h1_pattern: { zero_h1: 2, single_h1: 15, multi_h1: 3, h1_matches_title: 10 },
  content_depth: { below_min_h2: 6, at_or_above_min_h2: 14, below_min_h2_pct: 30, min_h2: 3 },
  meta_status: Array.from({ length: 20 }, (_, i) => ({
    url: `https://blog.naver.com/test/${i}`,
    meta_desc_present: i < 12,
  })),
  internal_link_graph: { nodes: ["a", "b", "c", "d"], edges: [["a", "b"]], orphans: ["c", "d"] },
};

test("evaluateBlogAudit: 지표별 임계값 판정", () => {
  const report = evaluateBlogAudit(BlogAuditSchema.parse(BLOG_FIXTURE));
  const level = (metric: string) => report.metrics.find((m) => m.id === metric)?.level;

  assert.equal(level("frequency.posts_per_week"), "ok"); // 1.2 ≥ 1.0
  assert.equal(level("frequency.last_post_age_days"), "warning"); // 30 < 45 ≤ 90
  assert.equal(level("length.avg_chars"), "warning"); // 500 ≤ 800 < 1000
  assert.equal(level("keyword.brand.테스트브랜드"), "ok"); // 60 ≥ 50
  assert.equal(level("keyword.category.카테고리어"), "problem"); // 5 < 10
  assert.equal(level("keyword.competitor.경쟁사"), "na");
  assert.equal(level("duplicates"), "warning"); // exact 0, near 1 ≤ 2
  assert.equal(level("h1_pattern"), "ok"); // single 15 > bad 5
  assert.equal(level("content_depth.below_min_h2_pct"), "warning"); // 20 < 30 ≤ 50
  assert.equal(level("meta_description_coverage"), "warning"); // 60%
  assert.equal(level("internal_link_orphan_rate"), "warning"); // 50%

  // 경쟁사 키워드(na)는 개선 항목에 나타나지 않는다
  assert.ok(!report.issues.some((issue) => issue.id.startsWith("keyword.competitor")));
  assert.equal(report.score, scoreFromCounts(report.counts));
  assert.equal(report.schemaVersion, "1.0");
  assert.equal(report.verdictVersion, BLOG_VERDICT_VERSION);
  assert.equal(report.execution.runId, "20260724T020304.567890Z");
  assert.equal(report.execution.asOf, "2026-07-24T02:03:04.567890Z");
  assert.equal(report.execution.protocolVersion, "blog-audit-protocol-v2");
  assert.equal(report.execution.collectorVersion, "blog-collector-v2");
  assert.equal(report.execution.extractorVersion, "blog-extractor-v2");
  assert.equal(report.execution.extractorStrategy, "trafilatura_then_lxml");
  assert.equal(report.execution.javascriptRendering, false);
  assert.ok(report.limitations.some((line) => line.includes("네이버")));
  assert.deepEqual(evaluateBlogAudit(BlogAuditSchema.parse(BLOG_FIXTURE)), report);
});

test("evaluateBlogAudit: 글 0개면 측정실패, 점수 없음", () => {
  const report = evaluateBlogAudit(
    BlogAuditSchema.parse({
      generated_at: "2026-07-12T00:00:00",
      blog: { url: "https://blog.example.com", platform: "generic", posts_crawled: 0 },
    }),
  );
  assert.equal(report.score, null);
  assert.equal(report.counts.error, 1);
  assert.equal(report.measurementFailures.length, 1);
  assert.equal(report.issues.length, 0);
  assert.equal(report.execution.runId, null);
  assert.equal(report.execution.protocolVersion, "legacy-unversioned");
});

test("evaluateBlogAudit: 표본 3개 이하면 sample_size 경고 추가", () => {
  const report = evaluateBlogAudit(
    BlogAuditSchema.parse({
      ...BLOG_FIXTURE,
      blog: { ...BLOG_FIXTURE.blog, posts_crawled: 3 },
    }),
  );
  const sample = report.metrics.find((m) => m.id === "sample_size");
  assert.ok(sample);
  assert.equal(sample.level, "warning");
  assert.ok(report.limitations.some((line) => line.includes("표본")));
});

test("blogPriority: 발행 중단·수집 실패 problem만 P0", () => {
  assert.equal(blogPriority("frequency.last_post_age_days", "problem"), "P0");
  assert.equal(blogPriority("posts_crawled", "problem"), "P0");
  assert.equal(blogPriority("length.avg_chars", "problem"), "P1");
  assert.equal(blogPriority("duplicates", "warning"), "P2");
});
