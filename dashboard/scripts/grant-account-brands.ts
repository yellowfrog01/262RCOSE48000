#!/usr/bin/env tsx
/**
 * 계정에 다중 브랜드 접근 권한을 부여한다.
 *
 *   tsx scripts/grant-account-brands.ts --email campusceo@korea.ac.kr --brands sparta_club,hbvc
 *
 * account_brand_access 에 등록된 브랜드가 있으면 앱은 해당 계정을 그 목록으로 제한한다.
 */
import fs from "node:fs";
import path from "node:path";

function loadDotEnv() {
  const p = path.join(process.cwd(), ".env.local");
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (!(m[1] in process.env)) process.env[m[1]] = v;
  }
}
loadDotEnv();

import { isValidSlug } from "../lib/paths";
import { supabaseEnabled, getServiceClient } from "../lib/supabase";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function fail(msg: string): never {
  console.error("✗", msg);
  process.exit(1);
}

async function main() {
  const email = (arg("email") || "").trim().toLowerCase();
  const brands = (arg("brands") || "")
    .split(",")
    .map((brand) => brand.trim())
    .filter(Boolean);

  if (!email || brands.length === 0) {
    fail("사용법: --email <이메일> --brands <brand1,brand2>");
  }
  for (const brand of brands) {
    if (!isValidSlug(brand)) fail(`invalid brand slug: ${brand}`);
  }
  if (!supabaseEnabled()) fail("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 미설정");

  const sb = getServiceClient();
  const { data: account, error: accountError } = await sb
    .from("accounts")
    .select("id, email")
    .ilike("email", email)
    .limit(1)
    .maybeSingle();
  if (accountError) fail(accountError.message);
  if (!account) fail(`계정을 찾을 수 없음: ${email}`);

  const { data: brandRows, error: brandError } = await sb
    .from("brands")
    .select("slug")
    .in("slug", brands);
  if (brandError) fail(brandError.message);
  const existingBrands = new Set((brandRows ?? []).map((row) => String(row.slug)));
  const missingBrands = brands.filter((brand) => !existingBrands.has(brand));
  if (missingBrands.length > 0) fail(`brands 테이블에 없음: ${missingBrands.join(", ")}`);

  const accountId = String(account.id);
  const desired = Array.from(new Set(brands)).sort();
  const { data: currentRows, error: currentError } = await sb
    .from("account_brand_access")
    .select("brand_slug")
    .eq("account_id", accountId);
  if (currentError) fail(currentError.message);
  const current = new Set((currentRows ?? []).map((row) => String(row.brand_slug)));
  const additions = desired.filter((brand) => !current.has(brand));
  const removals = [...current].filter((brand) => !desired.includes(brand));

  // Add first so a failed insert can never erase every restriction and turn a
  // restricted admin into an unrestricted admin.
  if (additions.length > 0) {
    const { error: insertError } = await sb.from("account_brand_access").insert(
      additions.map((brand) => ({ account_id: accountId, brand_slug: brand })),
    );
    if (insertError) fail(insertError.message);
  }
  if (removals.length > 0) {
    const { error: deleteError } = await sb
      .from("account_brand_access")
      .delete()
      .eq("account_id", accountId)
      .in("brand_slug", removals);
    if (deleteError) fail(deleteError.message);
  }

  const { data: verifiedRows, error: verifyError } = await sb
    .from("account_brand_access")
    .select("brand_slug")
    .eq("account_id", accountId);
  if (verifyError) fail(verifyError.message);
  const verified = (verifiedRows ?? []).map((row) => String(row.brand_slug)).sort();
  if (JSON.stringify(verified) !== JSON.stringify(desired)) {
    fail(`권한 교체 검증 실패: expected=${desired.join(",")} actual=${verified.join(",")}`);
  }

  console.log(`✓ ${email} 접근 브랜드: ${desired.join(", ")}`);
}

main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
