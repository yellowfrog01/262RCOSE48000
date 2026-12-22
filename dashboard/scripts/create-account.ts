#!/usr/bin/env tsx
/**
 * 고객/관리자 계정 발급 (Supabase accounts 테이블).
 *
 *   tsx scripts/create-account.ts --email cust@x.com --password '비번' --brand example_clinic
 *   tsx scripts/create-account.ts --email me@co.com --password '비번' --admin
 *
 * 이메일(소문자) 기준 upsert — 같은 이메일 재실행 시 비번/브랜드/권한 갱신.
 * 비번은 bcrypt 해시로만 저장. SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 필요
 * (dashboard/.env.local 자동 로드).
 */
import fs from "node:fs";
import path from "node:path";
import bcrypt from "bcryptjs";

// tsx 는 .env 자동 로드 안 함 — dashboard/.env.local 직접 주입.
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
  const password = arg("password") || "";
  const brand = (arg("brand") || "").trim();
  const isAdmin = process.argv.includes("--admin");

  if (!email || !password) fail("사용법: --email <이메일> --password <비번> [--brand <slug> | --admin]");
  if (!isAdmin && !brand) fail("고객 계정은 --brand <slug> 필요 (admin 은 --admin)");
  if (brand && !isValidSlug(brand)) fail(`invalid brand slug: ${brand}`);
  if (password.length < 8) fail("비밀번호는 8자 이상 권장 (최소 8자)");
  if (!supabaseEnabled()) fail("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 미설정");

  const password_hash = await bcrypt.hash(password, 10);
  const sb = getServiceClient();

  // 이메일 존재 시 update, 없으면 insert (lower(email) unique).
  const { data: existing } = await sb.from("accounts").select("id").ilike("email", email).limit(1);
  const row = {
    email,
    password_hash,
    brand_slug: isAdmin ? null : brand,
    is_admin: isAdmin,
  };

  if (existing && existing.length > 0) {
    const { error } = await sb.from("accounts").update(row).eq("id", existing[0].id);
    if (error) fail(error.message);
    console.log(`✓ 계정 갱신: ${email} ${isAdmin ? "(admin)" : `→ ${brand}`}`);
  } else {
    const { error } = await sb.from("accounts").insert(row);
    if (error) fail(error.message);
    console.log(`✓ 계정 생성: ${email} ${isAdmin ? "(admin)" : `→ ${brand}`}`);
  }
}

main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
