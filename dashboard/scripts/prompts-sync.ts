#!/usr/bin/env tsx
/**
 * 프롬프트 시나리오(Supabase) ↔ prompts.csv 양방향 동기화.
 *
 *   tsx scripts/prompts-sync.ts --import example_clinic   # 파일 → Supabase (최초 1회 시드)
 *   tsx scripts/prompts-sync.ts --import all
 *   tsx scripts/prompts-sync.ts --export example_clinic   # Supabase → 파일 (감사 실행 전)
 *   tsx scripts/prompts-sync.ts --export all
 *
 * 환경변수 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 필요.
 * dashboard/.env.local 이 있으면 자동 로드.
 *
 * 운영 규칙: CSV → Supabase import 는 신규 브랜드 온보딩 직후 최초 1회만 수행한다.
 * 이후 프롬프트 편집/중단(active=false)은 Supabase prompts 테이블에서 관리하고,
 * prompts.csv 는 감사 실행 직전 DB에서 생성되는 캐시다.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

// tsx 는 .env 를 자동 로드하지 않음 — dashboard/.env.local 을 직접 읽어 주입.
function loadDotEnv() {
  const p = path.join(process.cwd(), ".env.local");
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadDotEnv();

import { brandsRoots, isValidSlug } from "../lib/paths";
import { supabaseEnabled, getServiceClient } from "../lib/supabase";
import { readPromptsFromFile, exportPromptsToConfig, promptTextKoSupported, promptUpsertRow } from "../lib/prompts";

function fail(msg: string): never {
  console.error("✗", msg);
  process.exit(1);
}

async function assertPromptsTable() {
  const { error } = await getServiceClient()
    .from("prompts")
    .select("id,intent_id,intent_source,source_volume,is_longtail,lang,value_axis")
    .limit(1);
  if (error) {
    throw new Error(
      `prompts 테이블 계약 확인 실패: ${error.message}. dashboard/supabase/migrations/0005_prompts.sql 및 0012_prompt_intent_contract.sql 적용 후 재실행하세요.`,
    );
  }
}

// prompts.csv 를 가진 슬러그 목록
async function listBrands(): Promise<string[]> {
  for (const root of brandsRoots()) {
    if (!fs.existsSync(root)) continue;
    const entries = await fsp.readdir(root, { withFileTypes: true });
    const slugs: string[] = [];
    for (const e of entries) {
      if (!e.isDirectory() || !isValidSlug(e.name)) continue;
      if (fs.existsSync(path.join(root, e.name, "prompts.csv"))) slugs.push(e.name);
    }
    if (slugs.length) return slugs;
  }
  return [];
}

async function importBrand(brand: string) {
  const prompts = await readPromptsFromFile(brand);
  const sb = getServiceClient();
  const withKo = await promptTextKoSupported();
  let added = 0;
  for (const pr of prompts) {
    const { error } = await sb.from("prompts").upsert(
      promptUpsertRow(brand, pr, withKo),
      { onConflict: "brand_slug,prompt_id" }
    );
    if (!error) {
      added++;
    } else {
      throw new Error(`prompt ${pr.prompt_id} upsert 실패: ${error.message}`);
    }
  }
  console.log(`  ✓ ${brand}: 프롬프트 ${added}/${prompts.length} Supabase 시드 완료`);
}

async function exportBrand(brand: string) {
  const count = await exportPromptsToConfig(brand);
  console.log(`  ✓ ${brand}: 활성 프롬프트 ${count}개 → prompts.csv 내보내기 완료`);
}

async function main() {
  const argv = process.argv.slice(2);
  const importIdx = argv.indexOf("--import");
  const exportIdx = argv.indexOf("--export");
  const mode = importIdx >= 0 ? "import" : exportIdx >= 0 ? "export" : null;
  const target = (importIdx >= 0 ? argv[importIdx + 1] : argv[exportIdx + 1]) ?? "";

  if (!mode || !target) {
    fail("사용법: --import <brand|all> | --export <brand|all>");
  }
  if (!supabaseEnabled()) {
    fail("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 미설정 (dashboard/.env.local 또는 환경변수)");
  }
  await assertPromptsTable();

  const brands = target === "all" ? await listBrands() : [target];
  if (target !== "all" && !isValidSlug(target)) fail(`invalid brand slug: ${target}`);
  if (brands.length === 0) fail("대상 브랜드 없음");

  console.log(`▶ ${mode === "import" ? "파일 → Supabase 시드" : "Supabase → 파일 내보내기"} (${brands.length}개 브랜드)`);
  for (const brand of brands) {
    try {
      if (mode === "import") await importBrand(brand);
      else await exportBrand(brand);
    } catch (e) {
      console.error(`  ✗ ${brand}: ${e instanceof Error ? e.message : e}`);
    }
  }
  console.log("완료.");
}

main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
