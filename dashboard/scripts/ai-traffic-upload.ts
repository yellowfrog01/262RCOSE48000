#!/usr/bin/env tsx
/**
 * GA4 AI 유입 데이터(results/ai_traffic.json)를 Supabase Storage 에 올린다.
 *
 *   tsx scripts/ai-traffic-upload.ts clinic_alpha
 *   tsx scripts/ai-traffic-upload.ts clinic_alpha example_clinic
 *
 * 업로드 키 = brands/<brand>/results/ai_traffic.json — 배포(DB 백엔드)의
 * lib/ai-traffic/index.ts 가 이 키를 직접 읽는다. GA4 데이터는 감사 run 과 무관하게
 * 갱신되므로 run 아티팩트(07_publish)가 아니라 브랜드 단위로 upsert 한다.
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
import { artifactBucketName, artifactPrefixRoot } from "../lib/runs/artifacts";
import { AiTrafficSchema } from "../lib/ai-traffic/contracts";

async function main() {
  const brands = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
  if (brands.length === 0) {
    console.error("사용법: tsx scripts/ai-traffic-upload.ts <brand> [brand...]");
    process.exit(1);
  }
  if (!supabaseEnabled()) {
    console.error("✗ SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 미설정");
    process.exit(1);
  }
  const bucket = artifactBucketName();
  if (!bucket) {
    console.error("✗ SUPABASE_ARTIFACT_BUCKET 미설정");
    process.exit(1);
  }
  const storage = getServiceClient().storage.from(bucket);

  let failed = 0;
  for (const brand of brands) {
    if (!isValidSlug(brand)) {
      console.error(`✗ ${brand}: invalid slug`);
      failed++;
      continue;
    }
    const filePath = path.resolve(process.cwd(), "..", "brands", brand, "results", "ai_traffic.json");
    if (!fs.existsSync(filePath)) {
      console.error(`✗ ${brand}: ${filePath} 없음`);
      failed++;
      continue;
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = AiTrafficSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      console.error(`✗ ${brand}: 스키마 불일치 — 업로드 중단`, parsed.error.flatten().fieldErrors);
      failed++;
      continue;
    }
    const key = path.posix.join(artifactPrefixRoot(), brand, "results", "ai_traffic.json");
    const { error } = await storage.upload(key, raw, {
      contentType: "application/json",
      upsert: true,
    });
    if (error) {
      console.error(`✗ ${brand}: 업로드 실패 — ${error.message}`);
      failed++;
      continue;
    }
    console.log(`✓ ${brand} → ${bucket}/${key} (updated_at=${parsed.data.updated_at ?? "?"})`);
  }
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error("✗", error);
  process.exit(1);
});
