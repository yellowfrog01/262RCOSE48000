#!/usr/bin/env tsx
/**
 * 사이트 진단 산출물(tech_audit/blog_audit/map_audit 최신 JSON)을 Supabase Storage로 업로드.
 * 배포 대시보드의 lib/site-audit/index.ts 가 brands/<slug>/<kind>/latest.json 키로 읽는다.
 *
 *   tsx scripts/site-audit-sync.ts --brand breezm
 *   tsx scripts/site-audit-sync.ts --brand all
 */
import fs from "node:fs";
import path from "node:path";

function loadDotEnv() {
  const p = path.join(process.cwd(), ".env.local");
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m) continue;
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(m[1] in process.env)) process.env[m[1]] = val;
  }
}
loadDotEnv();

import { artifactBucketName } from "../lib/runs/artifacts";
import { brandsRoots, isValidSlug } from "../lib/paths";
import { getServiceClient, supabaseEnabled } from "../lib/supabase";

// map_audit: 지도 정보 점검(map_audit/collect.py) → brands/<slug>/map_audit/latest.json
const KINDS = ["tech_audit", "blog_audit", "map_audit"] as const;

function stampKey(name: string): string {
  return name.replace(/\D/g, "").padEnd(20, "0");
}

// 병원 작업 폴더(CLINIC_DATA_DIR)를 따른다. 예전처럼 ../brands 를 박아 두면 운영 폴더를 못 본다.
function latestLocalJson(brand: string, kind: string): string | null {
  let best: { key: string; path: string } | null = null;
  for (const root of brandsRoots()) {
    const dir = path.join(root, brand, kind);
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.startsWith(`${kind}_`) || !n.endsWith(".json")) continue;
      const key = stampKey(n);
      if (!best || key > best.key) best = { key, path: path.join(dir, n) };
    }
  }
  return best?.path ?? null;
}

function localStatusFile(brand: string): string | null {
  for (const root of brandsRoots()) {
    const p = path.join(root, brand, "site_audit_status.json");
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function syncBrand(brand: string): Promise<boolean> {
  let uploaded = false;
  for (const kind of KINDS) {
    const filePath = latestLocalJson(brand, kind);
    if (!filePath) continue;
    const body = fs.readFileSync(filePath);
    const key = path.posix.join("brands", brand, kind, "latest.json");
    const { error } = await getServiceClient()
      .storage.from(artifactBucketName()!)
      .upload(key, body, { contentType: "application/json", upsert: true });
    if (error) {
      console.error(`✗ ${brand} ${kind}: ${error.message}`);
      process.exitCode = 1;
      continue;
    }
    console.log(`✓ ${brand} ${kind}: ${path.basename(filePath)} -> ${key}`);
    uploaded = true;
  }
  // 진단 상태(ok/unknown/needs_check). 실패한 달에도 올려서 지난달 리포트가 최신처럼 보이지 않게 한다.
  const statusPath = localStatusFile(brand);
  if (statusPath) {
    const key = path.posix.join("brands", brand, "site_audit_status.json");
    const { error } = await getServiceClient()
      .storage.from(artifactBucketName()!)
      .upload(key, fs.readFileSync(statusPath), { contentType: "application/json", upsert: true });
    if (error) {
      console.error(`✗ ${brand} status: ${error.message}`);
      process.exitCode = 1;
    } else {
      console.log(`✓ ${brand} status -> ${key}`);
      uploaded = true;
    }
  }
  return uploaded;
}

async function main() {
  if (!supabaseEnabled() || !artifactBucketName()) {
    console.error("✗ SUPABASE_URL / SERVICE_ROLE_KEY / bucket 미설정");
    process.exit(1);
  }
  const idx = process.argv.indexOf("--brand");
  const target = idx >= 0 ? process.argv[idx + 1] : process.argv[2];
  if (!target) {
    console.error("사용법: tsx scripts/site-audit-sync.ts --brand <slug|all>");
    process.exit(1);
  }

  const brands =
    target === "all"
      ? Array.from(
          new Set(
            brandsRoots().flatMap((root) => {
              try {
                return fs
                  .readdirSync(root, { withFileTypes: true })
                  .filter((e) => e.isDirectory() && isValidSlug(e.name) && !e.name.startsWith("_"))
                  .map((e) => e.name);
              } catch {
                return [];
              }
            }),
          ),
        )
      : [target];

  let count = 0;
  for (const brand of brands) {
    if (!isValidSlug(brand)) {
      console.error(`✗ 잘못된 slug: ${brand}`);
      continue;
    }
    if (await syncBrand(brand)) count += 1;
  }
  console.log(`완료: ${count}개 브랜드 업로드`);
}

main();
