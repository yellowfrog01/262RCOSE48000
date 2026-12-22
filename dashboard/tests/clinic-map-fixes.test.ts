import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import * as React from "react";
import { MapAuditSchema, type MapAuditReport } from "../lib/site-audit/contracts";
import { loadMapAuditReport } from "../lib/site-audit";
import {
  buildSiteFixList,
  computeSiteFixes,
  mapStatusLine,
  openVerifiedCount,
  renderVendorBrief,
  type SiteFix,
  type SiteFixRow,
} from "../lib/clinic/site-fixes";
import { allFixCopyStrings } from "../lib/clinic/site-fix-copy";
import { checkMedicalRules } from "../lib/clinic/medical-rules";
import { loadSiteFixView } from "../lib/clinic/site-fixes-store";
import { SiteFixList } from "../components/clinic/SiteFixList";
import { createMigratedDb } from "./fixtures/pglite-db";

(globalThis as typeof globalThis & { React: typeof React }).React = React;
const { createElement } = React;

const AUDIT_OK = { ok: true, checkedAt: "2026-11-01T00:00:00Z", kind: "tech" as const };
const PLACE = { place_name: "튼튼피부과의원", address: null, road_address: "서울 강남구 테헤란로 123", phone: "02-123-9999", url: null };

function report(over: Partial<MapAuditReport> = {}): MapAuditReport {
  return MapAuditSchema.parse({
    version: 1,
    checked_at: "2026-11-16T01:00:00+00:00",
    platforms: {
      naver: { state: "ok", place: PLACE, checked_fields: ["name", "address", "phone"] },
      kakao: { state: "no_key" },
      google: { state: "budget" },
    },
    findings: [
      { platform: "naver", field: "phone", verdict: "wrong", severity: 1, kind: "phone_wrong", claimed: "02-123-9999", reference: "02-123-4567", finding_key: "aaaaaaaaaaaaaaaa", summary: "x" },
      { platform: "naver", field: "name", verdict: "match", severity: null, kind: null, claimed: "튼튼피부과의원", reference: "튼튼피부과의원" },
    ],
    ...over,
  });
}

const byKey = (fixes: SiteFix[], key: string) => fixes.find((f) => f.issueKey === key);
const mapKeys = (fixes: SiteFix[]) => fixes.map((f) => f.issueKey).filter((k) => k.startsWith("map:")).sort();

test("wrong map value becomes a high-priority clinic item with both values shown", () => {
  const fixes = buildSiteFixList(null, null, {}, "tech", report());
  const fix = byKey(fixes, "map:naver:phone");
  assert.ok(fix);
  assert.equal(fix.priority, "P0");
  assert.equal(fix.unverified, false);
  assert.equal(fix.forVendor, false);
  assert.equal(fix.title, "네이버 지도의 전화번호가 병원 정보와 다릅니다");
  assert.match(fix.how, /네이버 스마트플레이스에서 병원 정보를 수정합니다/);
  assert.match(fix.why, /전화/);
  assert.deepEqual(fix.examples, ["지도: 02-123-9999 / 병원 정보: 02-123-4567"]);
  assert.deepEqual(mapKeys(fixes), ["map:naver:phone"]); // match·미확인 플랫폼은 항목 없음
  assert.ok(openVerifiedCount(fixes) >= 1);
});

test("needs_check, not_found and ambiguous are unverified", () => {
  const map = report({
    platforms: {
      naver: { state: "ok", place: PLACE, checked_fields: ["phone"] },
      kakao: { state: "not_found" },
      google: {
        state: "ambiguous",
        candidates: [
          { ...PLACE, road_address: "서울 강남구 테헤란로 123" },
          { ...PLACE, road_address: "서울 강남구 논현로 5" },
        ],
      },
    },
    findings: [
      { platform: "naver", field: "phone", verdict: "needs_check", severity: 3, kind: "partial", claimed: "0507-1234-5678", reference: "02-123-4567" },
    ],
  });
  const fixes = buildSiteFixList(null, null, {}, "tech", map);
  const phone = byKey(fixes, "map:naver:phone")!;
  assert.equal(phone.unverified, true);
  assert.equal(phone.priority, "P1");
  assert.equal(phone.title, "네이버 지도의 전화번호를 확인해 주세요");
  const missing = byKey(fixes, "map:kakao:missing")!;
  assert.equal(missing.unverified, true);
  assert.match(missing.how, /카카오맵 매장관리/);
  const amb = byKey(fixes, "map:google:ambiguous")!;
  assert.equal(amb.unverified, true);
  assert.match(amb.how, /구글 비즈니스 프로필/);
  assert.deepEqual(amb.examples, [
    "지도 후보: 튼튼피부과의원 (서울 강남구 테헤란로 123)",
    "지도 후보: 튼튼피부과의원 (서울 강남구 논현로 5)",
  ]);
  for (const f of fixes.filter((x) => x.issueKey.startsWith("map:"))) assert.equal(f.forVendor, false);
});

test("unchecked platforms make no items and never auto-close existing ones", () => {
  const rows: SiteFixRow[] = [
    { issue_key: "map:kakao:phone", status: "open", updated_at: "2026-10-01T00:00:00Z" },
    { issue_key: "map:google:address", status: "open", updated_at: "2026-10-01T00:00:00Z" },
  ];
  for (const state of ["no_key", "error", "budget", "no_reference"] as const) {
    const map = report({ platforms: { naver: { state: "no_key" }, kakao: { state }, google: { state } }, findings: [] });
    const fixes = computeSiteFixes(null, null, rows, AUDIT_OK, map);
    assert.deepEqual(mapKeys(fixes), [], state);
    assert.ok(!fixes.some((f) => f.autoClosed && f.issueKey.startsWith("map:")), state);
  }
  // 보고서가 없으면 지도 항목만 빠지고 나머지는 그대로다
  const without = computeSiteFixes(null, null, rows, AUDIT_OK, null);
  assert.deepEqual(mapKeys(without), []);
  assert.ok(byKey(without, "clinic:facts"));
});

test("checked platform with the problem gone auto-closes; unchecked field stays", () => {
  const rows: SiteFixRow[] = [
    { issue_key: "map:naver:address", status: "open", updated_at: "2026-10-01T00:00:00Z" },
    { issue_key: "map:naver:missing", status: "open", updated_at: "2026-10-01T00:00:00Z" },
    { issue_key: "map:naver:phone", status: "open", updated_at: "2026-10-01T00:00:00Z" },
  ];
  const map = report({
    platforms: { naver: { state: "ok", place: PLACE, checked_fields: ["name", "address"] } },
    findings: [],
  });
  const fixes = computeSiteFixes(null, null, rows, { ok: false, checkedAt: null, kind: null }, map);
  assert.equal(byKey(fixes, "map:naver:address")?.autoClosed, true);
  assert.equal(byKey(fixes, "map:naver:address")?.status, "done");
  assert.equal(byKey(fixes, "map:naver:missing")?.autoClosed, true);
  assert.equal(byKey(fixes, "map:naver:phone"), undefined); // 전화는 비교하지 못했다 — 닫지 않는다
});

test("done wrong item reopens only when a later map check finds it again", () => {
  const map = report();
  const early: SiteFixRow[] = [{ issue_key: "map:naver:phone", status: "done", updated_at: "2026-11-01T00:00:00Z" }];
  assert.equal(byKey(computeSiteFixes(null, null, early, AUDIT_OK, map), "map:naver:phone")?.status, "open");
  const late: SiteFixRow[] = [{ issue_key: "map:naver:phone", status: "done", updated_at: "2026-11-20T00:00:00Z" }];
  assert.equal(byKey(computeSiteFixes(null, null, late, AUDIT_OK, map), "map:naver:phone")?.status, "done");
});

test("map items never go into the web vendor brief", () => {
  const fixes = buildSiteFixList(null, null, {}, "tech", report());
  const brief = renderVendorBrief(fixes, "튼튼피부과의원");
  assert.ok(!brief.includes("지도"));
});

test("status line shows only when at least one platform was checked", () => {
  assert.equal(mapStatusLine(report()), "지도 정보 점검: 네이버 확인 · 카카오 확인 못 함 · 구글 확인 못 함");
  assert.equal(
    mapStatusLine(report({ platforms: { naver: { state: "not_found" }, kakao: { state: "ambiguous" }, google: { state: "error" } } })),
    "지도 정보 점검: 네이버 확인 · 카카오 확인 · 구글 확인 못 함",
  );
  assert.equal(mapStatusLine(report({ platforms: { naver: { state: "no_key" }, kakao: { state: "error" } } })), null);
  assert.equal(mapStatusLine(null), null);

  const fixes = buildSiteFixList(null, null, {}, "tech", report());
  const props = {
    brand: "c_map1",
    clinicName: "튼튼피부과의원",
    siteUrl: "",
    initialFixes: fixes,
    audit: { state: "ok" as const, checkedAt: null },
    readOnly: false,
    persistenceAvailable: true,
  };
  const shown = renderToStaticMarkup(createElement(SiteFixList, { ...props, mapStatus: mapStatusLine(report()) }));
  assert.match(shown, /지도 정보 점검: 네이버 확인/);
  const hidden = renderToStaticMarkup(createElement(SiteFixList, { ...props, mapStatus: null }));
  assert.ok(!hidden.includes("data-map-status"));
});

// 작업 F(F3): 이번에 확인 못 한 플랫폼은 직전 보고서의 마지막 확인 결과를 이어받는다(map_audit/collect.py carry_forward).
const CARRIED = {
  state: "ok" as const,
  place: PLACE,
  checked_fields: ["name", "address", "phone"],
  carried: true,
  carried_checked_at: "2026-10-16T01:00:00+00:00",
  last_attempt_state: "error",
};

test("carried platform items stay visible but are not used to auto-close or reopen", () => {
  const map = report({
    platforms: { naver: CARRIED, kakao: { state: "error" }, google: { state: "budget" } },
  });
  const parsedBlock = map.platforms.naver!;
  assert.equal(parsedBlock.carried, true);
  assert.equal(parsedBlock.carried_checked_at, "2026-10-16T01:00:00+00:00");
  assert.equal(parsedBlock.last_attempt_state, "error");
  // 항목은 그대로 보인다
  const fixes = buildSiteFixList(null, null, {}, "tech", map);
  assert.equal(byKey(fixes, "map:naver:phone")?.priority, "P0");
  // 이어받은 플랫폼에서 사라진 항목은 자동으로 닫지 않는다
  const rows: SiteFixRow[] = [
    { issue_key: "map:naver:address", status: "open", updated_at: "2026-10-01T00:00:00Z" },
    { issue_key: "map:naver:missing", status: "open", updated_at: "2026-10-01T00:00:00Z" },
  ];
  const computed = computeSiteFixes(null, null, rows, AUDIT_OK, map);
  assert.ok(!computed.some((f) => f.autoClosed && f.issueKey.startsWith("map:")));
  // 완료한 항목을 이어받은 결과로 다시 열지 않는다(보고서 시각이 완료보다 늦어도)
  const done: SiteFixRow[] = [{ issue_key: "map:naver:phone", status: "done", updated_at: "2026-11-01T00:00:00Z" }];
  assert.equal(byKey(computeSiteFixes(null, null, done, AUDIT_OK, map), "map:naver:phone")?.status, "done");
});

test("status line separates carried platforms and shows even when only carried ones exist", () => {
  assert.equal(
    mapStatusLine(report({ platforms: { naver: { state: "ok", place: PLACE }, kakao: CARRIED, google: { state: "error" } } })),
    "지도 정보 점검: 네이버 확인 · 카카오 확인 못 함(지난 점검 결과 표시) · 구글 확인 못 함",
  );
  assert.equal(
    mapStatusLine(report({ platforms: { naver: CARRIED, kakao: { state: "no_key" }, google: { state: "budget" } } })),
    "지도 정보 점검: 네이버 확인 못 함(지난 점검 결과 표시) · 카카오 확인 못 함 · 구글 확인 못 함",
  );
});

test("old report without carry fields still parses", () => {
  const map = report();
  assert.equal(map.platforms.naver?.carried, undefined);
  assert.equal(mapStatusLine(map), "지도 정보 점검: 네이버 확인 · 카카오 확인 못 함 · 구글 확인 못 함");
});

test("map values are rendered as text, not markup", () => {
  const map = report({
    findings: [{ platform: "naver", field: "name", verdict: "needs_check", severity: 3, kind: "partial", claimed: "<img src=x onerror=alert(1)>", reference: "튼튼피부과의원" }],
  });
  const fixes = buildSiteFixList(null, null, {}, "tech", map);
  const html = renderToStaticMarkup(
    createElement(SiteFixList, {
      brand: "c_map1",
      clinicName: "튼튼피부과의원",
      siteUrl: "",
      initialFixes: fixes.filter((f) => f.issueKey.startsWith("map:")),
      audit: { state: "ok" as const, checkedAt: null },
      readOnly: false,
      persistenceAvailable: true,
    }),
  );
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes("&lt;img"));
});

test("map copy passes the medical advertising rules", () => {
  const texts = allFixCopyStrings().filter((t) => /지도|스마트플레이스|매장관리|비즈니스 프로필/.test(t));
  assert.ok(texts.length >= 10);
  for (const text of texts) {
    assert.deepEqual(checkMedicalRules(text), [], text);
    assert.ok(!/반드시|확실히|보장|무조건|100%|순위|상위 노출/.test(text), text);
  }
});

// ── 보고서 읽기 ──────────────────────────────────────────────────────

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "map-fixes-"));
const prevRoot = process.env.GEO_BRANDS_DIR;
after(() => {
  if (prevRoot === undefined) delete process.env.GEO_BRANDS_DIR;
  else process.env.GEO_BRANDS_DIR = prevRoot;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeMap(brand: string, name: string, body: string) {
  const dir = path.join(tmp, brand, "map_audit");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), body);
}

test("loader picks the latest report; broken or missing report drops only map items", async () => {
  process.env.GEO_BRANDS_DIR = tmp;
  writeMap("c_mapok1", "map_audit_20261101T000000.000000Z.json", JSON.stringify(report({ findings: [] })));
  writeMap("c_mapok1", "map_audit_20261116T010000.000000Z.json", JSON.stringify(report()));
  const loaded = await loadMapAuditReport("c_mapok1");
  assert.equal(loaded?.findings.length, 2);
  const view = await loadSiteFixView("c_mapok1");
  assert.ok(byKey(view.fixes, "map:naver:phone"));
  assert.equal(view.mapStatus, "지도 정보 점검: 네이버 확인 · 카카오 확인 못 함 · 구글 확인 못 함");

  writeMap("c_mapbad1", "map_audit_20261116T010000.000000Z.json", "{not json");
  assert.equal(await loadMapAuditReport("c_mapbad1"), null);
  const bad = await loadSiteFixView("c_mapbad1");
  assert.deepEqual(mapKeys(bad.fixes), []);
  assert.ok(byKey(bad.fixes, "clinic:facts"));
  assert.equal(bad.mapStatus, null);

  writeMap("c_mapbad2", "map_audit_20261116T010000.000000Z.json", JSON.stringify({ version: 1, platforms: "x" }));
  assert.equal(await loadMapAuditReport("c_mapbad2"), null);
  assert.equal(await loadMapAuditReport("c_none00"), null);
});

test("sync script uploads map_audit next to tech and blog audits", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "scripts", "site-audit-sync.ts"), "utf8");
  assert.match(src, /KINDS = \["tech_audit", "blog_audit", "map_audit"\]/);
});

// ── 마이그레이션 0029 ─────────────────────────────────────────────────

test("0029 adds brand_ops.last_map_check_at, idempotently, without new grants", async () => {
  const before = await createMigratedDb({ before: "0029" });
  const col = `select 1 from information_schema.columns where table_schema='public' and table_name='brand_ops' and column_name='last_map_check_at'`;
  assert.equal((await before.query(col)).rows.length, 0);
  await before.close();

  const db = await createMigratedDb();
  assert.equal((await db.query(col)).rows.length, 1);
  const sql = fs.readFileSync(path.join(__dirname, "..", "supabase", "migrations", "0029_map_check.sql"), "utf8");
  await db.exec("reset role");
  await db.exec(sql); // 다시 실행해도 된다
  assert.ok(!/\bgrant\b/i.test(sql.replace(/--.*$/gm, "")));
  assert.ok(!/create\s+(or\s+replace\s+)?function/i.test(sql));
  const rls = await db.query<{ relrowsecurity: boolean }>(
    `select relrowsecurity from pg_class where relname = 'brand_ops' and relnamespace = 'public'::regnamespace`,
  );
  assert.equal(rls.rows[0]?.relrowsecurity, true);
  const privs = await db.query(
    `select 1 from information_schema.role_table_grants where table_name='brand_ops' and grantee in ('anon','authenticated')`,
  );
  assert.equal(privs.rows.length, 0);
  await db.close();
});
