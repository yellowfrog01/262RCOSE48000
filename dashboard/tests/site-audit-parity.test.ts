import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { BlogAuditSchema, TechAuditSchema } from "../lib/site-audit/contracts";
import { evaluateTechAudit } from "../lib/site-audit/judge-tech";
import { evaluateBlogAudit } from "../lib/site-audit/judge-blog";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const PYTHON_EVALUATOR = String.raw`
import json
import sys

from blog_audit.judge import evaluate as evaluate_blog
from tech_audit.judge import evaluate as evaluate_tech

payload = json.load(sys.stdin)
print(json.dumps({
    "tech": [
        [row.check_id, row.level]
        for row in evaluate_tech(payload["tech"])
    ],
    "blog": [
        [row.metric, row.level]
        for row in evaluate_blog(payload["blog"])
    ],
    "blog_inconsistent": [
        [row.metric, row.level]
        for row in evaluate_blog(payload["blog_inconsistent"])
    ],
}, ensure_ascii=False))
`;

const TECH_FIXTURE = {
  generated_at: "2026-07-24T00:00:00Z",
  inputs: { site_url: "https://example.com", platform: "test" },
  host_checks: [
    {
      id: "hsts",
      category: "security",
      status: "ok_observed",
      observed: { present: true, max_age: 31_536_000, include_subdomains: true },
    },
    {
      id: "sitemap_valid_xml",
      category: "crawlability",
      status: "error",
      observed: { valid_xml: false },
    },
    {
      id: "csp",
      category: "security",
      status: "error",
      observed: { measurement_error: "timeout" },
    },
    {
      id: "sitemap_index_resolves",
      category: "crawlability",
      status: "ok_observed",
      observed: {
        is_index: true,
        child_urls_found: 12,
        resolution_status: "partial",
        confirmed_failure_count: 1,
      },
    },
    {
      id: "ai_search_crawler_access",
      category: "crawlability",
      status: "ok_observed",
      observed: {
        agents: ["OAI-SearchBot", "ClaudeBot"],
        blocked_all_agents: ["OAI-SearchBot", "ClaudeBot"],
        partial_restriction_agents: [],
      },
    },
  ],
  sampled_pages: [
    {
      url: "https://example.com/product/1",
      page_type: "pdp",
      status_code: 404,
      checks: [
        {
          id: "response_status",
          category: "page",
          status: "ok_observed",
          observed: { status_code: 404 },
        },
        {
          id: "jsonld_present",
          category: "page",
          status: "not_present",
          observed: { present: false },
        },
        {
          id: "images_alt_coverage",
          category: "page",
          status: "ok_observed",
          observed: { total: 4, with_alt: 2, coverage_pct: 50 },
        },
      ],
    },
  ],
};

const BLOG_FIXTURE = {
  generated_at: "2026-07-24T00:00:00Z",
  blog: {
    url: "https://example.com/blog",
    platform: "wordpress",
    posts_attempted: 4,
    posts_crawled: 3,
    posts_failed: 1,
  },
  frequency: { posts_per_week: 0.5, last_post_age_days: 91 },
  length: { avg_chars: 1_000 },
  keyword_coverage: [
    { term: "우리브랜드", type: "brand", coverage_pct: 20 },
    { term: "경쟁사", type: "competitor", coverage_pct: 80 },
  ],
  duplicates: { exact_groups: [], near_dup_pairs: [] },
  h1_pattern: { zero_h1: 2, single_h1: 1, multi_h1: 0 },
  meta_status: [
    { meta_desc_present: true },
    { meta_desc_present: false },
  ],
  internal_link_graph: { nodes: ["a", "b"], orphans: ["b"] },
};

const BLOG_INCONSISTENT_COUNTS_FIXTURE = {
  ...BLOG_FIXTURE,
  blog: {
    ...BLOG_FIXTURE.blog,
    posts_attempted: 4,
    posts_crawled: 3,
    posts_failed: 0,
  },
};

test("Python과 TypeScript 판정기는 동일 fixture의 id/level 계약이 일치한다", () => {
  const completed = spawnSync("python3", ["-c", PYTHON_EVALUATOR], {
    cwd: REPO_ROOT,
    input: JSON.stringify({
      tech: TECH_FIXTURE,
      blog: BLOG_FIXTURE,
      blog_inconsistent: BLOG_INCONSISTENT_COUNTS_FIXTURE,
    }),
    encoding: "utf8",
  });
  assert.equal(completed.status, 0, completed.stderr);
  const python = JSON.parse(completed.stdout) as {
    tech: Array<[string, string]>;
    blog: Array<[string, string]>;
    blog_inconsistent: Array<[string, string]>;
  };

  const techReport = evaluateTechAudit(TechAuditSchema.parse(TECH_FIXTURE));
  const tsTech = [
    ...techReport.hostFindings.map((row) => [row.id, row.level]),
    ...techReport.pages.flatMap((page) =>
      page.findings.map((row) => [row.id, row.level]),
    ),
  ];
  const blogReport = evaluateBlogAudit(BlogAuditSchema.parse(BLOG_FIXTURE));
  const tsBlog = blogReport.metrics.map((row) => [row.id, row.level]);
  const inconsistentReport = evaluateBlogAudit(
    BlogAuditSchema.parse(BLOG_INCONSISTENT_COUNTS_FIXTURE),
  );
  const tsInconsistentBlog = inconsistentReport.metrics.map((row) => [
    row.id,
    row.level,
  ]);

  assert.deepEqual(tsTech, python.tech);
  assert.deepEqual(tsBlog, python.blog);
  assert.deepEqual(tsInconsistentBlog, python.blog_inconsistent);
  assert.equal(
    inconsistentReport.metrics.find(
      (row) => row.id === "post_fetch_success_rate",
    )?.level,
    "problem",
  );
});
