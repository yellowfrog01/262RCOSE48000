#!/usr/bin/env tsx
/**
 * 수동 리서치 결과를 온보딩 플로우에 탑재 — onboard.ts 의 자동 리서치를 건너뛴다.
 *
 * 운영자(Claude 세션 등)가 intake/research.py 없이 직접 조사해
 * brands/<slug>/intake/research_*.json (ResearchPayloadSchema 의 payload 형태)을
 * 만들어 둔 경우, 이 스크립트가 정식 상태 흐름을 태운다:
 *
 *   brand_onboarding 행 생성(created, 없으면) → research payload 검증·탑재
 *   → awaiting_customer 전이 (고객 정보확인 탭 입력 대기)
 *
 *   tsx scripts/onboard-seed-research.ts --brand example_clinic --name "예시골프" \
 *       --research ../brands/example_clinic/intake/research_2026-09-01.json
 *
 * --force: 이미 awaiting_customer 인 행도 고객이 아직 아무것도 제출하지 않았으면
 *   (submitted_at 없음 + customer_answers 비어 있음) 리서치를 새 판으로 교체한다.
 *   고객 답변이 한 줄이라도 있으면 force 여도 거부 — 답변과 항목 key 가 어긋나기 때문.
 *
 * 관용 처리: differentiator_candidates 가 문자열 배열이면
 * {label, evidence:"", source} 객체로 승격한다 (수기 JSON 편의).
 * 계정 발급은 별도: tsx scripts/create-account.ts --email <slug> --password <pw> --brand <slug>
 * 이후 흐름(고객 답변 → submitted → generating)은 onboard-cli-advance.ts / 대시보드가 담당.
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
import { ResearchPayloadSchema } from "../lib/onboarding/contracts";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function fail(msg: string): never {
  console.error("✗", msg);
  process.exit(1);
}

async function main() {
  if (!supabaseEnabled()) fail("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 미설정");
  const slug = (arg("brand") || "").trim();
  const name = (arg("name") || "").trim();
  const researchPath = (arg("research") || "").trim();
  if (!slug || !name || !researchPath) {
    fail("사용법: --brand <slug> --name <표시명> --research <payload JSON 경로>");
  }
  if (!isValidSlug(slug)) fail(`invalid slug: ${slug}`);
  if (!fs.existsSync(researchPath)) fail(`파일 없음: ${researchPath}`);

  const raw = JSON.parse(fs.readFileSync(researchPath, "utf8"));
  if (Array.isArray(raw.differentiator_candidates)) {
    raw.differentiator_candidates = raw.differentiator_candidates.map((d: unknown) =>
      typeof d === "string"
        ? { label: d.slice(0, 200), evidence: "", source: "수동 리서치" }
        : d,
    );
  }
  const parsed = ResearchPayloadSchema.safeParse(raw);
  if (!parsed.success) {
    fail(`ResearchPayloadSchema 검증 실패:\n${JSON.stringify(parsed.error.issues, null, 1)}`);
  }
  const payload = parsed.data;
  const force = process.argv.includes("--force");

  const sb = getServiceClient();
  const { data: existing, error: readErr } = await sb
    .from("brand_onboarding")
    .select("brand_slug, status, version, submitted_at, customer_answers")
    .eq("brand_slug", slug)
    .maybeSingle();
  if (readErr) fail(`brand_onboarding 조회 실패: ${readErr.message}`);
  const reseedable = ["created", "research_failed"];
  if (existing && existing.status === "awaiting_customer" && force) {
    const answers = existing.customer_answers as Record<string, unknown> | null;
    const untouched =
      !existing.submitted_at && (!answers || Object.keys(answers).length === 0);
    if (!untouched) {
      fail(`고객 답변이 이미 있어 --force 로도 교체하지 않는다: ${slug}`);
    }
    reseedable.push("awaiting_customer");
    console.log(`… ${slug}: awaiting_customer(고객 미제출) 리서치 교체 (--force)`);
  }
  if (existing && !reseedable.includes(existing.status)) {
    fail(`이미 온보딩 진행 중: ${slug} (${existing.status}) — 덮어쓰지 않는다`);
  }
  if (!existing) {
    const { error } = await sb
      .from("brand_onboarding")
      .insert({ brand_slug: slug, display_name: name, status: "created" });
    if (error) fail(`brand_onboarding 생성 실패: ${error.message}`);
    console.log(`✓ 온보딩 행 생성: ${slug} (created)`);
  }

  const { data: upd, error: updErr } = await sb
    .from("brand_onboarding")
    .update({
      status: "awaiting_customer",
      business_type: payload.business_type,
      research: payload,
      research_error: null,
      research_started_at: new Date().toISOString(),
    })
    .eq("brand_slug", slug)
    .in("status", reseedable)
    .select("brand_slug, status, version")
    .maybeSingle();
  if (updErr || !upd) fail(`상태 전이 실패: ${updErr?.message ?? "0행 갱신 (동시 실행 충돌?)"}`);

  const confirmed = payload.items.filter((i) => i.status === "confirmed").length;
  console.log(
    `✓ ${slug}: awaiting_customer v${upd.version} — 항목 ${payload.items.length}개 (확인 ${confirmed})`,
  );
  console.log(`  다음: tsx scripts/create-account.ts --email ${slug} --password <비번> --brand ${slug}`);
}

main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
