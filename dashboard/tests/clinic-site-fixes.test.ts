import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import type { PGlite } from "@electric-sql/pglite";
import { renderToStaticMarkup } from "react-dom/server";
import * as React from "react";
import { canUseBrandCapability } from "../lib/access";
import type { Session } from "../lib/auth";
import { checkMedicalRules } from "../lib/clinic/medical-rules";
import type { AuditIssue, BlogAuditReport, TechAuditReport } from "../lib/site-audit/contracts";
import { TECH_CHECK_TITLES } from "../lib/site-audit/contracts";
import {
  buildSiteFixList,
  computeSiteFixes,
  openVerifiedCount,
  renderVendorBrief,
  type SiteFix,
  type SiteFixRow,
} from "../lib/clinic/site-fixes";
import { allFixCopyStrings, BLOG_FIX_COPY, TECH_FIX_COPY, blogCopyKey } from "../lib/clinic/site-fix-copy";
import { handleSiteFixUpdate, loadSiteFixRows, type SiteFixDeps } from "../lib/clinic/site-fixes-store";
import { collectTodoCounts } from "../lib/clinic/todo-counts";
import { SiteFixList } from "../components/clinic/SiteFixList";
import { createMigratedDb, supabaseOver } from "./fixtures/pglite-db";

(globalThis as typeof globalThis & { React: typeof React }).React = React;
const { createElement } = React;

const BRAND = "c_sitefix1";
const OTHER = "c_sitefix2";
let db: PGlite;

function issue(id: string, over: Partial<AuditIssue> = {}): AuditIssue {
  return {
    id,
    title: id,
    level: "problem",
    priority: "P1",
    action: "",
    evidence: "",
    targets: [],
    geoImpact: true,
    ...over,
  };
}

function tech(issues: AuditIssue[], findings: Array<{ id: string; evidence: string; level?: string }> = []): TechAuditReport {
  return {
    siteUrl: "https://clinic.example",
    issues,
    pages: [
      {
        url: "https://clinic.example/",
        pageType: "home",
        statusCode: 200,
        counts: {},
        findings: findings.map((f) => ({ id: f.id, title: f.id, level: f.level ?? "ok", evidence: f.evidence })),
      },
    ],
  } as unknown as TechAuditReport;
}

function blog(issues: AuditIssue[]): BlogAuditReport {
  return { blogUrl: "https://blog.naver.com/clinic", issues } as unknown as BlogAuditReport;
}

const byKey = (fixes: SiteFix[], key: string) => fixes.find((f) => f.issueKey === key);

test("sorted by priority", () => {
  const fixes = buildSiteFixList(
    tech([
      issue("title_present", { priority: "P2", level: "warning" }),
      issue("robots_blocks_all", { priority: "P0" }),
      issue("canonical_present", { priority: "P1" }),
    ]),
    null,
    {},
  );
  const order = fixes.map((f) => f.priority);
  assert.deepEqual(order, [...order].sort());
  assert.equal(fixes[0].issueKey, "tech:robots_blocks_all");
});

test("same issue between runs keeps its key; query and text do not matter", () => {
  const a = buildSiteFixList(tech([issue("meta_description_present", { targets: ["https://clinic.example/a?utm=1"], evidence: "없음" })]), null, {});
  const b = buildSiteFixList(tech([issue("meta_description_present", { targets: ["https://clinic.example/b"], evidence: "길이 0자", title: "다른 제목" })]), null, {});
  assert.equal(byKey(a, "tech:meta_description_present")?.issueKey, byKey(b, "tech:meta_description_present")?.issueKey);
  const x = buildSiteFixList(null, blog([issue("keyword.brand.임플란트", { level: "warning" })]), {});
  const y = buildSiteFixList(null, blog([issue("keyword.brand.치아교정", { level: "problem" })]), {});
  assert.deepEqual(x.filter((f) => f.issueKey.startsWith("blog:")).map((f) => f.issueKey), y.filter((f) => f.issueKey.startsWith("blog:")).map((f) => f.issueKey));
});

test("many pages with one check collapse into one item with at most 5 examples", () => {
  const targets = Array.from({ length: 9 }, (_, i) => `https://clinic.example/p${i}?x=${i}#top`);
  const fixes = buildSiteFixList(tech([issue("title_present", { targets })]), null, {});
  const items = fixes.filter((f) => f.issueKey === "tech:title_present");
  assert.equal(items.length, 1);
  assert.equal(items[0].examples.length, 5);
  assert.equal(items[0].affectedCount, 9);
  assert.ok(items[0].examples.every((e) => !e.includes("?") && !e.includes("#")));
});

test("security header checks collapse into one low-priority item", () => {
  const fixes = buildSiteFixList(tech([issue("hsts", { priority: "P1" }), issue("csp", { priority: "P1" }), issue("x_frame_options", { priority: "P1" })]), null, {});
  const sec = fixes.filter((f) => f.issueKey === "tech:security");
  assert.equal(sec.length, 1);
  assert.equal(sec[0].priority, "P2");
});

const AUDIT_OK = { ok: true, checkedAt: "2026-11-10T03:00:00Z", kind: "tech" } as const;
const AUDIT_BLOG = { ok: true, checkedAt: "2026-11-10T03:00:00Z", kind: "blog" } as const;

test("audit no longer finding issue closes it automatically", () => {
  const rows: SiteFixRow[] = [{ issue_key: "tech:canonical_present", status: "open", updated_at: "2026-11-01T00:00:00Z" }];
  const fixes = computeSiteFixes(tech([]), null, rows, AUDIT_OK);
  const closed = byKey(fixes, "tech:canonical_present");
  assert.equal(closed?.status, "done");
  assert.equal(closed?.autoClosed, true);
  assert.equal(fixes.filter((f) => f.status === "open" && f.issueKey === "tech:canonical_present").length, 0);
});

test("manually done issue found again reopens only after a later audit", () => {
  const found = tech([issue("canonical_present")]);
  const done = (updated: string): SiteFixRow[] => [{ issue_key: "tech:canonical_present", status: "done", updated_at: updated }];
  assert.equal(byKey(computeSiteFixes(found, null, done("2026-11-01T00:00:00Z"), AUDIT_OK), "tech:canonical_present")?.status, "open");
  assert.equal(byKey(computeSiteFixes(found, null, done("2026-11-12T00:00:00Z"), AUDIT_OK), "tech:canonical_present")?.status, "done");
});

test("when the audit is not ok nothing closes or reopens", () => {
  const rows: SiteFixRow[] = [
    { issue_key: "tech:canonical_present", status: "done", updated_at: "2026-11-01T00:00:00Z" },
    { issue_key: "tech:title_present", status: "open", updated_at: "2026-11-01T00:00:00Z" },
  ];
  const fixes = computeSiteFixes(tech([issue("canonical_present")]), null, rows, { ok: false, checkedAt: "2026-11-10T03:00:00Z" });
  assert.equal(byKey(fixes, "tech:canonical_present")?.status, "done");
  assert.equal(byKey(fixes, "tech:title_present"), undefined);
});

test("auto close only covers the report kind the audit actually read", () => {
  const rows: SiteFixRow[] = [
    { issue_key: "tech:canonical_present", status: "open", updated_at: "2026-11-01T00:00:00Z" },
    { issue_key: "clinic:structured-data", status: "open", updated_at: "2026-11-01T00:00:00Z" },
    { issue_key: "blog:length.avg_chars", status: "open", updated_at: "2026-11-01T00:00:00Z" },
  ];
  // 상태는 ok 인데 홈페이지 보고서를 못 읽음: tech:* 는 닫히지 않고, 병원 구조화 항목도 유지된다.
  const noTech = computeSiteFixes(null, blog([]), rows, AUDIT_OK);
  assert.ok(!noTech.some((f) => f.autoClosed), "nothing auto-closed without the tech report");
  assert.equal(byKey(noTech, "clinic:structured-data")?.unverified, true, "homepage clinic is not blog-only");
  assert.ok(!noTech.some((f) => f.issueKey === "tech:canonical_present"));
  // 홈페이지 점검: 블로그 항목은 건드리지 않는다.
  const techRun = computeSiteFixes(tech([]), blog([issue("length.avg_chars", { level: "warning" })]), rows, AUDIT_OK);
  assert.equal(byKey(techRun, "tech:canonical_present")?.autoClosed, true);
  assert.equal(byKey(techRun, "blog:length.avg_chars")?.autoClosed, false, "blog item still found, untouched");
  const blogGone = computeSiteFixes(tech([]), blog([]), rows, AUDIT_OK);
  assert.equal(byKey(blogGone, "blog:length.avg_chars"), undefined, "tech run does not close blog rows");
});

test("blog audit run closes blog items only; blog-only follows status kind", () => {
  const rows: SiteFixRow[] = [
    { issue_key: "blog:length.avg_chars", status: "open", updated_at: "2026-11-01T00:00:00Z" },
    { issue_key: "tech:canonical_present", status: "open", updated_at: "2026-11-01T00:00:00Z" },
  ];
  const fixes = computeSiteFixes(null, blog([]), rows, AUDIT_BLOG);
  assert.equal(byKey(fixes, "blog:length.avg_chars")?.autoClosed, true);
  assert.equal(byKey(fixes, "tech:canonical_present"), undefined);
  assert.equal(byKey(fixes, "clinic:structured-data"), undefined, "blog-only has no server items");
  // 블로그 보고서를 못 읽은 경우에는 닫지 않는다.
  assert.ok(!computeSiteFixes(null, null, rows, AUDIT_BLOG).some((f) => f.autoClosed));
});

test("reopen uses the checked_at of the matching kind only", () => {
  const rows: SiteFixRow[] = [{ issue_key: "blog:length.avg_chars", status: "done", updated_at: "2026-11-01T00:00:00Z" }];
  const found = blog([issue("length.avg_chars", { level: "warning" })]);
  assert.equal(byKey(computeSiteFixes(tech([]), found, rows, AUDIT_OK), "blog:length.avg_chars")?.status, "done");
  assert.equal(byKey(computeSiteFixes(null, found, rows, AUDIT_BLOG), "blog:length.avg_chars")?.status, "open");
});

test("clinic facts and links, once done, never reopen", () => {
  const rows: SiteFixRow[] = [
    { issue_key: "clinic:facts", status: "done", updated_at: "2026-11-01T00:00:00Z" },
    { issue_key: "clinic:content-links", status: "done", updated_at: "2026-11-01T00:00:00Z" },
  ];
  const fixes = computeSiteFixes(tech([]), null, rows, AUDIT_OK);
  assert.equal(byKey(fixes, "clinic:facts")?.status, "done");
  assert.equal(byKey(fixes, "clinic:content-links")?.status, "done");
});

test("home count excludes unverified items but the list keeps them", () => {
  const fixes = computeSiteFixes(tech([issue("canonical_present")]), null, [], AUDIT_OK);
  assert.ok(fixes.some((f) => f.unverified && f.status === "open"));
  assert.equal(openVerifiedCount(fixes), 1);
  assert.equal(openVerifiedCount(computeSiteFixes(tech([]), null, [], AUDIT_OK)), 0);
});

test("vendor brief uses vendor-addressed work text, not customer guidance", () => {
  const fixes = buildSiteFixList(tech([issue("robots_blocks_all", { priority: "P0" }), issue("jsonld_present")]), null, {});
  const text = renderVendorBrief(fixes, "시험의원");
  assert.ok(text.includes(TECH_FIX_COPY.robots_blocks_all.vendorHow!));
  assert.ok(!/웹 업체에|요청하세요|달라고|문의하세요|병원에서 직접/.test(text), text);
  for (const [id, c] of Object.entries(TECH_FIX_COPY)) {
    if (c.forVendor && !c.group) assert.ok(c.vendorHow, `vendorHow missing for ${id}`);
  }
});

test("naver blog clinics get blog items, no server items", () => {
  const fixes = buildSiteFixList(
    null,
    blog([issue("frequency.posts_per_week", { level: "warning", priority: "P1" }), issue("length.avg_chars", { level: "warning", priority: "P2" })]),
    {},
  );
  assert.ok(fixes.some((f) => f.issueKey === "blog:frequency.posts_per_week"));
  assert.ok(fixes.every((f) => !f.forVendor));
  assert.ok(fixes.every((f) => !f.issueKey.startsWith("tech:") && f.issueKey !== "clinic:structured-data"));
});

test("includes clinic facts page and structured data items", () => {
  const none = buildSiteFixList(tech([]), null, {});
  const facts = byKey(none, "clinic:facts");
  const links = byKey(none, "clinic:content-links");
  assert.ok(facts && links);
  assert.equal(facts.unverified, true);
  assert.equal(facts.forVendor, false);
  const sd = byKey(none, "clinic:structured-data");
  assert.equal(sd?.unverified, true);
  assert.equal(sd?.forVendor, true);

  const flagged = buildSiteFixList(tech([issue("jsonld_present", { level: "warning", targets: ["https://clinic.example/"] })]), null, {});
  assert.equal(byKey(flagged, "clinic:structured-data")?.unverified, false);
  assert.equal(flagged.filter((f) => f.issueKey === "clinic:structured-data").length, 1);
  assert.equal(byKey(flagged, "tech:jsonld_present"), undefined);

  const met = buildSiteFixList(tech([], [{ id: "jsonld_types", evidence: "types: [\"MedicalClinic\"]" }]), null, {});
  assert.equal(byKey(met, "clinic:structured-data"), undefined);
});

test("statuses map marks items done", () => {
  const fixes = buildSiteFixList(tech([issue("title_present")]), null, { "tech:title_present": "done", "clinic:facts": "done" });
  assert.equal(byKey(fixes, "tech:title_present")?.status, "done");
  assert.equal(byKey(fixes, "clinic:facts")?.status, "done");
});

test("vendor brief lists only open vendor items", () => {
  const fixes = buildSiteFixList(
    tech([issue("canonical_present", { targets: ["https://clinic.example/a"] }), issue("title_present"), issue("robots_blocks_all", { priority: "P0" })]),
    blog([issue("length.avg_chars", { level: "warning" })]),
    { "tech:title_present": "done" },
  );
  const text = renderVendorBrief(fixes, "시험의원", { siteUrl: "https://clinic.example", checkedAt: "2026-11-10T03:00:00Z" });
  assert.match(text, /시험의원/);
  assert.match(text, /https:\/\/clinic\.example/);
  assert.match(text, /2026-11-10/);
  assert.match(text, /^1\. /m);
  assert.ok(text.includes(TECH_FIX_COPY.canonical_present.title));
  assert.ok(text.includes("https://clinic.example/a"));
  assert.ok(!text.includes(TECH_FIX_COPY.title_present.title), "done item omitted");
  assert.ok(!text.includes(BLOG_FIX_COPY["length.avg_chars"].title), "non-vendor item omitted");
  assert.ok(!text.includes(byKey(fixes, "clinic:facts")!.title), "clinic staff item omitted");
  assert.ok(!/tech:|clinic:|blog:|issueKey|P0|P1|P2/.test(text), "no internal terms");
  assert.match(renderVendorBrief([], "시험의원"), /요청할 항목이 없습니다/);
});

test("fixed copy: every emitted check is mapped", () => {
  const root = path.join(__dirname, "..", "lib", "site-audit");
  const techSrc = fs.readFileSync(path.join(root, "judge-tech.ts"), "utf8");
  const emittedTech = new Set<string>(Object.keys(TECH_CHECK_TITLES));
  for (const m of techSrc.matchAll(/case "([a-z0-9_]+)"/g)) emittedTech.add(m[1]);
  const unmappedTech = [...emittedTech].filter((id) => !TECH_FIX_COPY[id]);
  assert.deepEqual(unmappedTech, [], `tech checks without copy: ${unmappedTech.join(", ")}`);

  const blogSrc = fs.readFileSync(path.join(root, "judge-blog.ts"), "utf8");
  const emittedBlog = new Set<string>();
  for (const m of blogSrc.matchAll(/metric: "([^"]+)"/g)) emittedBlog.add(m[1]);
  emittedBlog.add("keyword.brand.x");
  emittedBlog.add("keyword.category.x");
  const unmappedBlog = [...emittedBlog].filter((id) => !BLOG_FIX_COPY[blogCopyKey(id)]);
  assert.deepEqual(unmappedBlog, [], `blog metrics without copy: ${unmappedBlog.join(", ")}`);
});

test("unknown checks fall back to generic text", () => {
  const fixes = buildSiteFixList(tech([issue("brand_new_check")]), blog([issue("brand_new_metric", { level: "warning" })]), {});
  const t = byKey(fixes, "tech:brand_new_check");
  const b = byKey(fixes, "blog:brand_new_metric");
  assert.ok(t && t.title.length > 0 && t.how.length > 0);
  assert.ok(b && b.forVendor === false);
});

test("fixed copy passes the medical advertising rules and promises nothing", () => {
  const strings = allFixCopyStrings();
  assert.ok(strings.length > 100);
  for (const text of strings) {
    const findings = checkMedicalRules(text);
    assert.deepEqual(findings, [], `medical rule hit in: ${text}`);
    assert.ok(!/반드시|확실히|보장|무조건|100%|순위가 오|상위 노출|후기|전후|Before|비포/i.test(text), `forbidden phrase in: ${text}`);
  }
});

test("audit failure shows not checked instead of no problems", () => {
  const html = renderToStaticMarkup(
    createElement(SiteFixList, {
      brand: BRAND,
      clinicName: "시험의원",
      siteUrl: "https://clinic.example",
      initialFixes: [],
      audit: { state: "needs_check", checkedAt: "2026-11-10T03:00:00Z" },
      readOnly: false,
      persistenceAvailable: true,
    }),
  );
  assert.match(html, /확인 못 함/);
  assert.ok(!/문제 없음|문제가 없|이상 없음/.test(html));
  const unknown = renderToStaticMarkup(
    createElement(SiteFixList, { brand: BRAND, clinicName: "시험의원", siteUrl: "", initialFixes: [], audit: { state: "unknown", checkedAt: null }, readOnly: false, persistenceAvailable: true }),
  );
  assert.match(unknown, /확인 못 함/);
  assert.ok(!/문제 없음|문제가 없|이상 없음/.test(unknown));
});

test("list renders vendor and clinic sections with copy button and mobile-safe wrapping", () => {
  const fixes = buildSiteFixList(tech([issue("canonical_present", { targets: ["https://clinic.example/a"] })]), null, {});
  const html = renderToStaticMarkup(
    createElement(SiteFixList, {
      brand: BRAND, clinicName: "시험의원", siteUrl: "https://clinic.example", initialFixes: fixes,
      audit: { state: "ok", checkedAt: "2026-11-10T03:00:00Z" }, readOnly: false, persistenceAvailable: true,
    }),
  );
  assert.match(html, /업체에 요청/);
  assert.match(html, /직접 확인 필요/);
  assert.match(html, /data-copy/);
  assert.ok(!html.includes("overflow-x-scroll"));
});

// ------------------------------------------------------------ 저장소·라우트

const customer = (brand: string): Session => ({ sub: "u1", email: "u1@example.com", brand, admin: false, brands: [] });
const adminSession: Session = { sub: "a1", email: "a@example.com", brand: null, admin: true, brands: [] };

function deps(who: Session | null, keys: string[]): SiteFixDeps {
  return {
    authorize: async (brand, capability) => {
      if (!who) return { ok: false, status: 401 };
      if (!canUseBrandCapability(who, brand, capability)) return { ok: false, status: 403 };
      return { ok: true, session: who };
    },
    client: () => supabaseOver(db),
    currentKeys: async () => keys,
    now: () => new Date("2026-11-11T00:00:00Z"),
  };
}

const post = (body: unknown) =>
  new Request("http://localhost/api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

before(async () => {
  db = await createMigratedDb();
  for (const [slug, name] of [[BRAND, "시험의원"], [OTHER, "다른의원"]]) {
    await db.query(`insert into public.brands (slug, name) values ($1, $2)`, [slug, name]);
  }
});
after(async () => {
  await db.close();
});

test("capability site-fixes:update is open to the clinic's own account only", () => {
  assert.equal(canUseBrandCapability(customer(BRAND), BRAND, "site-fixes:update"), true);
  assert.equal(canUseBrandCapability(customer(BRAND), OTHER, "site-fixes:update"), false);
});

test("route: marks an existing item done and reads it back", async () => {
  const res = await handleSiteFixUpdate(post({ issueKey: "tech:title_present", status: "done" }), { brand: BRAND }, deps(customer(BRAND), ["tech:title_present"]));
  assert.equal(res.status, 200);
  const rows = await loadSiteFixRows(BRAND, supabaseOver(db));
  assert.equal(rows.find((r) => r.issue_key === "tech:title_present")?.status, "done");
  assert.equal(rows.find((r) => r.issue_key === "tech:title_present")?.updated_at.slice(0, 10), "2026-11-11");
  const again = await handleSiteFixUpdate(post({ issueKey: "tech:title_present", status: "open" }), { brand: BRAND }, deps(customer(BRAND), ["tech:title_present"]));
  assert.equal(again.status, 200);
  const rows2 = await loadSiteFixRows(BRAND, supabaseOver(db));
  assert.equal(rows2.filter((r) => r.issue_key === "tech:title_present").length, 1);
  assert.equal(rows2.find((r) => r.issue_key === "tech:title_present")?.status, "open");
});

test("route: unknown key is 404 and leaves no row", async () => {
  const res = await handleSiteFixUpdate(post({ issueKey: "tech:made_up", status: "done" }), { brand: BRAND }, deps(customer(BRAND), ["tech:title_present"]));
  assert.equal(res.status, 404);
  const rows = await loadSiteFixRows(BRAND, supabaseOver(db));
  assert.ok(!rows.some((r) => r.issue_key === "tech:made_up"));
});

test("route: other clinic is 403, anonymous 401, bad body 400", async () => {
  assert.equal((await handleSiteFixUpdate(post({ issueKey: "a", status: "done" }), { brand: OTHER }, deps(customer(BRAND), ["a"]))).status, 403);
  assert.equal((await handleSiteFixUpdate(post({ issueKey: "a", status: "done" }), { brand: BRAND }, deps(null, ["a"]))).status, 401);
  assert.equal((await handleSiteFixUpdate(post({ issueKey: "a", status: "weird" }), { brand: BRAND }, deps(customer(BRAND), ["a"]))).status, 400);
  assert.equal((await handleSiteFixUpdate(post({ status: "done" }), { brand: BRAND }, deps(customer(BRAND), ["a"]))).status, 400);
  assert.equal((await handleSiteFixUpdate(post({ issueKey: "a", status: "done" }), { brand: "../x" }, deps(adminSession, ["a"]))).status, 400);
});

test("db rejects junk statuses", async () => {
  await assert.rejects(db.query(`insert into public.site_fix_status (brand_slug, issue_key, status) values ($1, 'k', 'weird')`, [BRAND]));
});

test("home todo counts: site fixes and confirm are filled, null when unknown", async () => {
  const filled = await collectTodoCounts("c_x", {
    contentToPost: async () => 2,
    siteFixesOpen: async () => 3,
    needsConfirm: async () => true,
  });
  assert.deepEqual(filled, { contentToPost: 2, siteFixesOpen: 3, needsConfirm: true });
  const unknown = await collectTodoCounts("c_x", {
    contentToPost: async () => null,
    siteFixesOpen: async () => null,
    needsConfirm: async () => null,
  });
  assert.equal(unknown, null);
});
