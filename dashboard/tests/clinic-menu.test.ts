import assert from "node:assert/strict";
import test from "node:test";
import { brandFromPath, canAccessBrand, canUseBrandCapability } from "../lib/access";
import {
  CUSTOMER_HIDDEN_SEGMENTS,
  customerNav,
  customerRedirect,
  isCustomerHiddenPath,
} from "../lib/clinic/menu";

const clinicA = { admin: false, brand: "clinic-a", brands: [] as string[] };
const admin = { admin: true, brand: null, brands: [] as string[] };
const HIDDEN = [
  "run",
  "trace",
  "history",
  "method",
  "plan",
  "print",
  "review",
  "competitor-review",
  "factbook",
  "content-opportunities",
  "brands",
  "raw",
  "fact-watch",
];

test("customer nav has exactly five items in order", () => {
  const items = customerNav("/clinic-a").flatMap((g) => g.items);
  assert.deepEqual(
    items.map((i) => [i.label, i.href]),
    [
      ["홈", "/clinic-a"],
      ["AI 진단", "/clinic-a/diagnosis"],
      ["콘텐츠", "/clinic-a/content"],
      ["홈페이지 수정", "/clinic-a/site-audit"],
      ["병원 정보", "/clinic-a/onboarding"],
    ],
  );
  for (const i of items) assert.equal(typeof i.icon, "string");
});

test("hidden segment list matches the spec", () => {
  assert.deepEqual([...CUSTOMER_HIDDEN_SEGMENTS].sort(), [...HIDDEN, "onboarding/confirm"].sort());
});

test("no nav item points at a hidden or expert page", () => {
  for (const item of customerNav("/clinic-a").flatMap((g) => g.items)) {
    assert.equal(isCustomerHiddenPath(item.href), false, item.href);
    assert.doesNotMatch(item.href, /\/(prompts|sources)(\/|$)/);
  }
});

test("customer is redirected home from each hidden path and sub-path", () => {
  for (const seg of HIDDEN) {
    for (const p of [`/clinic-a/${seg}`, `/clinic-a/${seg}/`, `/clinic-a/${seg}/x/y`]) {
      assert.equal(isCustomerHiddenPath(p), true, p);
      assert.equal(customerRedirect(p, clinicA), "/clinic-a", p);
    }
  }
  assert.equal(customerRedirect("/clinic-a/history/20261105-010101", clinicA), "/clinic-a");
  assert.equal(customerRedirect("/clinic-a/onboarding/confirm", clinicA), "/clinic-a");
  assert.equal(customerRedirect("/clinic-a/onboarding/confirm/x", clinicA), "/clinic-a");
});

test("encoded and malformed variants of hidden paths are still hidden", () => {
  assert.equal(customerRedirect("/clinic-a/%72un", clinicA), "/clinic-a");
  assert.equal(customerRedirect("/clinic-a//run", clinicA), "/clinic-a");
  assert.equal(isCustomerHiddenPath("/clinic-a/%E0%A4%A"), false);
});

test("segment match is exact, not prefix", () => {
  for (const p of [
    "/clinic-a",
    "/clinic-a/content",
    "/clinic-a/content/123",
    "/clinic-a/contentx",
    "/clinic-a/runs",
    "/clinic-a/history2",
    "/clinic-a/plans",
    "/clinic-a/onboarding",
    "/clinic-a/onboarding/other",
    "/clinic-a/diagnosis",
    "/clinic-a/site-audit",
  ]) {
    assert.equal(isCustomerHiddenPath(p), false, p);
    assert.equal(customerRedirect(p, clinicA), null, p);
  }
  assert.equal(isCustomerHiddenPath("/clinic-a/content-opportunities"), true);
});

test("expert pages are reachable but not in nav", () => {
  const nav = customerNav("/clinic-a").flatMap((g) => g.items.map((i) => i.href));
  for (const p of [
    "/clinic-a/prompts",
    "/clinic-a/prompts/p1",
    "/clinic-a/sources",
    "/clinic-a/sources/example.com",
  ]) {
    assert.equal(nav.includes(p), false, p);
    assert.equal(canAccessBrand(clinicA, brandFromPath(p)!), true, p);
    assert.equal(canUseBrandCapability(clinicA, "clinic-a", "read"), true);
    assert.equal(isCustomerHiddenPath(p), false, p);
    assert.equal(customerRedirect(p, clinicA), null, p);
  }
});

test("admin can open hidden paths", () => {
  for (const seg of HIDDEN) assert.equal(customerRedirect(`/clinic-a/${seg}`, admin), null);
  assert.equal(customerRedirect("/clinic-a/onboarding/confirm", admin), null);
});

test("api paths are never redirected by the page rule", () => {
  assert.equal(customerRedirect("/api/brands/clinic-a/competitors", clinicA), null);
  assert.equal(isCustomerHiddenPath("/api/brands/clinic-a/run"), false);
  assert.equal(isCustomerHiddenPath("/"), false);
});

test("clinic A cannot open clinic B pages or apis", () => {
  for (const p of [
    "/clinic-b",
    "/clinic-b/diagnosis",
    "/clinic-b/prompts/p1",
    "/api/brands/clinic-b/prompts",
    "/api/brands/clinic-b/sources/example.com",
  ]) {
    assert.equal(canAccessBrand(clinicA, brandFromPath(p)!), false, p);
  }
  assert.equal(canAccessBrand(clinicA, "clinic-a"), true);
});

test("customer gets 403 on measurement-defining writes and raw download", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const cap of ["brand:configure", "review:write"] as const) {
    assert.equal(canUseBrandCapability(clinicA, "clinic-a", cap), false, cap);
    assert.equal(canUseBrandCapability(admin, "clinic-a", cap), true, cap);
  }
  const routes: [string, RegExp][] = [
    ["app/api/brands/[brand]/config/route.ts", /POST[\s\S]*authorizeBrand\(params\.brand, "brand:configure"\)/],
    ["app/api/brands/[brand]/competitors/route.ts", /POST[\s\S]*authorizeBrand\(params\.brand, "brand:configure"\)/],
    ["app/api/brands/[brand]/value-axes/route.ts", /PUT[\s\S]*authorizeBrand\(params\.brand, "brand:configure"\)/],
    ["app/[brand]/raw/route.ts", /authorizeBrand\(slug, "review:write"\)/],
  ];
  for (const [file, re] of routes) {
    const src = await readFile(new URL(`../${file}`, import.meta.url), "utf8");
    assert.match(src, re, file);
  }
});
