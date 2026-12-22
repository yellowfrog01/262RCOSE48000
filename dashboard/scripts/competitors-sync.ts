#!/usr/bin/env tsx
/**
 * 경쟁자 정본(Supabase) ↔ brand_config.json 양방향 동기화.
 *
 *   tsx scripts/competitors-sync.ts --import example_clinic   # 파일 → Supabase (최초 1회 시드)
 *   tsx scripts/competitors-sync.ts --import all
 *   tsx scripts/competitors-sync.ts --export example_clinic   # Supabase → 파일 (감사 실행 전)
 *   tsx scripts/competitors-sync.ts --export all
 *
 * --import: brand_config.json 의 competitors[] + competitor_review.json 의 dismissed[]
 *           를 Supabase 테이블로 upsert. 마이그레이션 직후 1회 실행.
 * --export: Supabase 의 최신 경쟁자/무시목록을 brand_config.json 과
 *           competitor_review.json 으로 기록. 파이썬 파이프라인(02/04)이 읽기 전 호출.
 *           Phase 5 이후 전체 brand_config 캐시 재생성은
 *           pipeline/tools/export_brand_config.py 가 후속 대체 경로다.
 *
 * 환경변수 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 필요.
 * dashboard/.env.local 이 있으면 자동 로드(아래 loadDotEnv).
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
import { supabaseEnabled } from "../lib/supabase";
import {
  addCompetitor,
  dismissCompetitor,
  exportCompetitorsToConfig,
  readCompetitorsFromFile,
  readDismissedFromFile,
} from "../lib/brands/competitors";
import {
  exportBrandSettingsToConfig,
  getBrandSettings,
  readBrandSettingsFromFile,
  updateBrandSettings,
} from "../lib/brands/settings";
import { exportValueAxesToConfig } from "../lib/value-axes";

function fail(msg: string): never {
  console.error("✗", msg);
  process.exit(1);
}

// brand_config.json 을 가진 슬러그 목록 (첫 번째 존재하는 brands 루트 기준).
async function listBrands(): Promise<string[]> {
  for (const root of brandsRoots()) {
    if (!fs.existsSync(root)) continue;
    const entries = await fsp.readdir(root, { withFileTypes: true });
    const slugs: string[] = [];
    for (const e of entries) {
      if (!e.isDirectory() || !isValidSlug(e.name)) continue;
      if (fs.existsSync(path.join(root, e.name, "brand_config.json"))) slugs.push(e.name);
    }
    if (slugs.length) return slugs;
  }
  return [];
}

async function importBrand(brand: string) {
  const competitors = await readCompetitorsFromFile(brand);
  const dismissed = await readDismissedFromFile(brand);
  let added = 0;
  for (const c of competitors) {
    const r = await addCompetitor(brand, c.name, c.keywords, "seed", c.domains);
    if (r.added) added++;
  }
  for (const name of dismissed) {
    await dismissCompetitor(brand, name);
  }
  // 자사 설정(도메인 + 추적 키워드) 시드: 파일 → Supabase.
  // Phase 6 이후 brands-seed가 기본 경로다. 여기서는 레거시 호환을 위해 비어 있는 컬럼만 보강한다.
  const settings = await readBrandSettingsFromFile(brand);
  const current = await getBrandSettings(brand);
  const patch: { brand_url?: string; brand_keywords?: string[] } = {};
  if (!current.brand_url && settings.brand_url) patch.brand_url = settings.brand_url;
  if (current.brand_keywords.length === 0 && settings.brand_keywords.length) {
    patch.brand_keywords = settings.brand_keywords;
  }
  if ("brand_url" in patch || "brand_keywords" in patch) {
    await updateBrandSettings(brand, patch);
  }
  console.log(
    `  ✓ ${brand}: 경쟁자 ${added}/${competitors.length} 신규, 무시 ${dismissed.length}건, 자사 키워드 ${settings.brand_keywords.length}개`,
  );
}

async function exportBrand(brand: string) {
  const r = await exportCompetitorsToConfig(brand);
  const s = await exportBrandSettingsToConfig(brand);
  const axes = await exportValueAxesToConfig(brand);
  console.log(
    `  ✓ ${brand}: 경쟁자 ${r.competitors} → brand_config.json, 무시 ${r.dismissed}건, 자사 도메인 ${s.brand_url ?? "-"} / 키워드 ${s.brand_keywords}개, 브랜드 축 ${axes.brand_axes}개`,
  );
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
