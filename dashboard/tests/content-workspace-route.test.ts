import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

const source = (relativePath: string) =>
  readFile(new URL(`../${relativePath}`, import.meta.url), "utf8");

// ContentWorkspace 는 components/content/workspace/* 로 분할돼 있다 — 진입 파일과
// 하위 모듈 전체를 하나의 소스로 보고 검사한다.
async function workspaceSource(): Promise<string> {
  const dir = "components/content/workspace";
  const names = (await readdir(new URL(`../${dir}`, import.meta.url))).filter((name) =>
    /\.tsx?$/.test(name),
  );
  const parts = await Promise.all([
    source("components/content/ContentWorkspace.tsx"),
    ...names.sort().map((name) => source(`${dir}/${name}`)),
  ]);
  return parts.join("\n");
}

test("content navigation is visible to customers as well as admins", async () => {
  const sidebar = await source("components/shell/Sidebar.tsx");
  const menu = await source("lib/clinic/menu.ts");

  // 역할별 IA: admin 분기는 Sidebar, 고객 분기는 lib/clinic/menu.ts(customerNav) 에 있다.
  assert.match(sidebar, /customerNav\(base\)/);
  assert.match(sidebar, /label: "콘텐츠", href: `\$\{base\}\/content`/);
  assert.match(menu, /label: "콘텐츠", href: `\$\{base\}\/content`/);
  // 분석가 전용 화면은 admin 분기에만 존재한다.
  assert.match(sidebar, /label: "콘텐츠 기회"/);
  assert.doesNotMatch(menu, /콘텐츠 기회|호출 추적/);
  // 인용 출처·브랜드·팩트북은 고객 메뉴에 없다(전문가 화면은 링크로만 접근).
  assert.doesNotMatch(menu, /label: "(인용 출처|브랜드|팩트북)"/);
});

test("topbar distinguishes the content workspace from analyst opportunities", async () => {
  const topbar = await source("components/shell/Topbar.tsx");
  const opportunities = topbar.indexOf("`${base}/content-opportunities`");
  const workspace = topbar.indexOf("pathname === `${base}/content`");

  assert.ok(opportunities >= 0);
  assert.ok(workspace >= 0);
  assert.ok(
    opportunities < workspace,
    "the more specific content-opportunities route must be checked before content",
  );
  assert.match(topbar, /title: "콘텐츠", sub: "작성된 초안과 발행 진행 상태를 관리합니다"/);
  assert.match(topbar, /title: "브랜드", sub: "추적 중인 자사 명칭과 경쟁사"/);
});

test("content page loads brand-scoped work and recommendations without an admin page gate", async () => {
  const [page, loader] = await Promise.all([
    source("app/[brand]/content/page.tsx"),
    source("lib/content/topic-recommendation-loader.ts"),
  ]);

  assert.match(page, /isValidSlug\(params\.brand\)/);
  assert.match(page, /getSession\(\)/);
  assert.match(page, /loadBrandConfig\(params\.brand\)/);
  assert.match(page, /loadContentState\(params\.brand\)/);
  assert.match(page, /loadBrandData\(params\.brand, null, engine/);
  assert.match(page, /loadTopicRecommendations\(\{/);
  // 추천 근거 조립은 공유 로더로 이동 (사장님 홈과 공용).
  assert.match(loader, /loadContentOpportunities\(/);
  assert.match(loader, /loadContentKnowledge\(args\.brand\)/);
  assert.match(loader, /buildTopicRecommendations\(/);
  assert.match(loader, /citationSummary: args\.brandData\.citationSummary/);
  assert.match(loader, /existingContent: args\.contentItems/);
  assert.match(page, /<ContentWorkspace/);
  assert.match(page, /brand=\{params\.brand\}/);
  assert.match(page, /canManage=\{/);
  assert.doesNotMatch(page, /if \(!session\?\.admin\) redirect/);
});

test("content opportunities remains an analyst-only page", async () => {
  const page = await source("app/[brand]/content-opportunities/page.tsx");

  assert.match(page, /const session = await getSession\(\)/);
  assert.match(page, /if \(!session\?\.admin\) redirect\(`/);
  assert.match(page, /<ContentOpportunityView/);
});

test("content workspace keeps writes tenant-scoped and renders markdown without raw HTML", async () => {
  const workspace = await workspaceSource();

  assert.match(
    workspace,
    /fetch\(`\/api\/brands\/\$\{encodeURIComponent\(brand\)\}\/content`/,
  );
  assert.match(workspace, /method: \"POST\" \| \"PATCH\"/);
  assert.match(workspace, /canManage/);
  assert.match(workspace, /<SafeMarkdown markdown=\{item\.body_markdown\}/);
  assert.doesNotMatch(workspace, /dangerouslySetInnerHTML/);
  assert.doesNotMatch(workspace, /\/api\/generate-draft/);
  assert.doesNotMatch(workspace, /GITHUB_TOKEN|ANTHROPIC_API_KEY/);
});

test("content storage enforces tenant helpers, result-only customer views, and RLS", async () => {
  const [storage, route, page, migration] = await Promise.all([
    source("lib/content/index.ts"),
    source("app/api/brands/[brand]/content/route.ts"),
    source("app/[brand]/content/page.tsx"),
    source("supabase/migrations/0013_content_workflow.sql"),
  ]);

  assert.match(storage, /scopeContentBrandQuery\(query, brand\)/);
  assert.match(storage, /scopeContentItemQuery\([\s\S]*readQuery,[\s\S]*brand,[\s\S]*id/);
  assert.match(storage, /scopeContentVersionedQuery\([\s\S]*updateQuery,[\s\S]*brand,[\s\S]*id,[\s\S]*version/);
  assert.match(route, /isContentVisibleToCustomer/);
  assert.match(route, /toContentViewItem\(item, includeInternal\)/);
  assert.match(page, /loadContentState\(params\.brand\)/);
  assert.match(page, /const recommendations =\s+canManage && brandData/);
  assert.match(migration, /enable row level security/);
  assert.match(migration, /revoke all on table public\.content_items from anon, authenticated/);
  assert.match(migration, /grant all on table public\.content_items to service_role/);
  assert.match(migration, /content_items_review_body_check/);
  assert.match(migration, /content_items_published_url_required_check/);
});
