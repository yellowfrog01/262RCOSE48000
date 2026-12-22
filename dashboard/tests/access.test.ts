import assert from "node:assert/strict";
import test from "node:test";
import {
  brandFromPath,
  brandRestriction,
  canAccessBrand,
  canUseBrandCapability,
  fallbackBrand,
  isPublicPath,
  loginBrand,
} from "../lib/access";

test("explicit grants restrict admins as well as customers", () => {
  const scope = { admin: true, brand: null, brands: ["beta", "alpha", "alpha"] };
  assert.deepEqual(brandRestriction(scope), ["alpha", "beta"]);
  assert.equal(canAccessBrand(scope, "alpha"), true);
  assert.equal(canAccessBrand(scope, "gamma"), false);
  assert.equal(fallbackBrand(scope), "alpha");
});

test("admin without grants is unrestricted", () => {
  const scope = { admin: true, brand: null, brands: [] };
  assert.equal(brandRestriction(scope), null);
  assert.equal(canAccessBrand(scope, "any-brand"), true);
  assert.equal(fallbackBrand(scope), null);
  assert.equal(loginBrand(scope), null);
});

test("legacy customer remains restricted to brand_slug", () => {
  const scope = { admin: false, brand: "legacy", brands: [] };
  assert.deepEqual(brandRestriction(scope), ["legacy"]);
  assert.equal(canAccessBrand(scope, "other"), false);
  assert.equal(loginBrand(scope), "legacy");
  assert.equal(canUseBrandCapability(scope, "legacy", "read"), true);
  assert.equal(canUseBrandCapability(scope, "legacy", "brand:configure"), false);
  assert.equal(canUseBrandCapability(scope, "legacy", "content:write"), false);
  assert.equal(canUseBrandCapability(scope, "legacy", "audit:run"), false);
});

test("operator capabilities require admin and still honor explicit grants", () => {
  const admin = { admin: true, brand: null, brands: ["alpha"] };
  assert.equal(canUseBrandCapability(admin, "alpha", "audit:run"), true);
  assert.equal(canUseBrandCapability(admin, "beta", "audit:run"), false);
  assert.equal(canUseBrandCapability(admin, "alpha", "review:write"), true);
  assert.equal(canUseBrandCapability(admin, "alpha", "content:write"), true);
  assert.equal(canUseBrandCapability(admin, "beta", "content:write"), false);
});

test("multi-brand login uses chooser while a single grant redirects directly", () => {
  assert.equal(
    loginBrand({ admin: false, brand: "legacy", brands: ["alpha", "beta"] }),
    "legacy",
  );
  assert.equal(
    loginBrand({ admin: true, brand: null, brands: ["alpha"] }),
    "alpha",
  );
});

test("API routes never become public merely because they end in .json", () => {
  assert.equal(isPublicPath("/logo.png"), true);
  assert.equal(isPublicPath("/login"), true);
  assert.equal(isPublicPath("/api/auth/login"), true);
  assert.equal(isPublicPath("/terms"), true, "가입 전에 약관을 읽는다");
  assert.equal(isPublicPath("/privacy"), true);
  assert.equal(isPublicPath("/unlisted-static.svg"), false);
  assert.equal(isPublicPath("/api/brands/acme/export.json"), false);
});

test("brand path extraction handles page, API, and malformed encodings", () => {
  assert.equal(brandFromPath("/alpha/prompts"), "alpha");
  assert.equal(brandFromPath("/api/brands/beta/prompts"), "beta");
  assert.equal(brandFromPath("/api/auth/logout"), null);
  assert.equal(brandFromPath("/api/brands/%E0%A4%A/prompts"), "%E0%A4%A");
});
