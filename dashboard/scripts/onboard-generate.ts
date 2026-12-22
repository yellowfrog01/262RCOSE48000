#!/usr/bin/env tsx
/**
 * 온보딩 생성 단계 — 고객 제출로 generating 이 되면 일꾼(ops.tick)이 실행한다.
 *
 *   tsx scripts/onboard-generate.ts --brand <slug> [--force] [--skip-02]
 *                                   [--budget-usd <n>] [--invocation-id <id>]
 *
 * 순서 (fail-fast, 각 단계 idempotent):
 *   1. 상태 가드 (generating; --force 로 prompts_review 재실행 허용)
 *   2. 팩트북 저장·확인 seedOnboardingFactbook (고객 제출이 곧 확인, 확인 후 고친 판은 건드리지 않음)
 *   3. brands/<slug>/brand_config.json 생성 (내용이 다른 기존 파일은 --force 없이는 보호)
 *   4. pipeline/02_generate_prompts.py 실행 → select_clinic_prompts 로 30개 선별
 *   5. brands-seed → competitors-sync --import → prompts-sync --import
 *   6. prompts_review 전이 + 검수 타이머 시작
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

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

import { brandsRoots, isValidSlug } from "../lib/paths";
import { supabaseEnabled } from "../lib/supabase";
import {
  getOnboardingState,
  transitionOnboarding,
  type OnboardingView,
} from "../lib/onboarding";
import { buildBrandConfig, buildFactbookPayload } from "../lib/onboarding/generate";
import { seedOnboardingFactbook } from "../lib/clinic/factbook-seed";

const REPO_ROOT = path.resolve(process.cwd(), "..");
const DEFAULT_GENERATE_BUDGET_USD = "2"; // ops/tick.py GENERATE_BUDGET_USD 와 같게 둔다

function fail(msg: string): never {
  console.error("✗", msg);
  process.exit(1);
}

function pythonBin(): string {
  const venv = path.join(REPO_ROOT, ".venv", "bin", "python");
  return fs.existsSync(venv) ? venv : "python3";
}

function run(label: string, command: string, argv: string[], cwd: string) {
  console.log(`\n▶ ${label}: ${command} ${argv.join(" ")}`);
  const result = spawnSync(command, argv, { cwd, stdio: "inherit" });
  if (result.status !== 0) fail(`${label} 실패 (exit ${result.status})`);
}

async function seedFactbookDraft(state: OnboardingView) {
  // confirmed_by 는 OnboardingView 에 없으므로 DB에서 확정자 uuid 를 직접 읽는다.
  const { getServiceClient } = await import("../lib/supabase");
  const { data } = await getServiceClient()
    .from("brand_onboarding")
    .select("confirmed_by")
    .eq("brand_slug", state.brand_slug)
    .maybeSingle();
  const actor = data?.confirmed_by;
  if (!actor) fail("confirmed_by 없음 — 운영자 확정을 먼저 수행하세요");
  const outcome = await seedOnboardingFactbook(state.brand_slug, actor, buildFactbookPayload(state));
  console.log(`• 팩트북: ${outcome}`);
}

async function main() {
  if (!supabaseEnabled()) fail("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 미설정");
  const i = process.argv.indexOf("--brand");
  const slug = i >= 0 ? (process.argv[i + 1] || "").trim() : "";
  const force = process.argv.includes("--force");
  const skip02 = process.argv.includes("--skip-02");
  const flag = (name: string) => {
    const at = process.argv.indexOf(name);
    return at >= 0 ? (process.argv[at + 1] || "").trim() : "";
  };
  const budgetUsd = flag("--budget-usd") || DEFAULT_GENERATE_BUDGET_USD;
  const invocationId = flag("--invocation-id") || `cli-${Date.now()}`;
  if (!slug || !isValidSlug(slug)) fail("사용법: --brand <slug> [--force] [--skip-02]");

  const state = await getOnboardingState(slug);
  if (!state) fail(`온보딩 행 없음: ${slug}`);
  if (state.status !== "generating" && !(force && state.status === "prompts_review")) {
    fail(`generating 상태가 아님 (현재: ${state.status}) — 운영자 확정을 먼저, 재실행은 --force`);
  }
  if (state.prompts_locked_at) fail("질문 확인이 끝나 잠겼습니다 — 재생성할 수 없습니다");
  if (state.status === "prompts_review" && !process.argv.includes("--discard-customer-edits")) {
    // 재생성은 prompts 를 다시 가져와 고객이 고친 질문을 덮어쓴다 — 버릴 때만 명시적으로 허용.
    fail("고객이 질문을 고쳤을 수 있습니다 — 버리고 재생성하려면 --force --discard-customer-edits");
  }
  if (!state.measurement_design) fail("measurement_design 없음 — 운영자 확정 화면에서 저장하세요");

  // 2) brand_config.json
  const brandDir = path.join(brandsRoots()[0], slug);
  const configPath = path.join(brandDir, "brand_config.json");
  const nextConfig = JSON.stringify(buildBrandConfig(state), null, 2) + "\n";
  // 같은 내용이면 지난 실패 뒤 재시도다. 다르면 손으로 고친 파일일 수 있어 보호한다.
  if (fs.existsSync(configPath) && !force && fs.readFileSync(configPath, "utf8") !== nextConfig) {
    fail(`brand_config.json 내용이 다름: ${configPath} — 덮어쓰려면 --force`);
  }
  fs.mkdirSync(brandDir, { recursive: true });
  fs.writeFileSync(configPath, nextConfig, "utf8");
  console.log(`✓ brand_config.json 생성 → ${path.relative(REPO_ROOT, configPath)}`);

  // 3) brands·경쟁사 DB 시드 — 02 는 경쟁사를 Supabase 정본에서 읽으므로
  //    (파일 폴백은 DB 행 부재 시에만) 02 실행 전에 반드시 import 되어야 한다.
  run("brands 시드", "npx", ["tsx", "scripts/brands-seed.ts", "--import", slug], process.cwd());
  run("경쟁사 import", "npx", ["tsx", "scripts/competitors-sync.ts", "--import", slug], process.cwd());

  // 4) 02 프롬프트 생성 → 생성분 DB import
  if (!skip02) {
    run(
      "02 프롬프트 생성",
      pythonBin(),
      [
        path.join("pipeline", "02_generate_prompts.py"),
        "--brand", configPath,
        "--budget-usd", budgetUsd,
        "--invocation-id", invocationId,
      ],
      REPO_ROOT,
    );
  }
  run(
    "질문 30개 선별",
    pythonBin(),
    [path.join("pipeline", "tools", "select_clinic_prompts.py"), "--brand", configPath],
    REPO_ROOT,
  );
  run("prompts import", "npx", ["tsx", "scripts/prompts-sync.ts", "--import", slug], process.cwd());

  // 5) 팩트북 초안 — brand_factbooks 는 brands(slug) FK 를 참조하므로
  //    brands 시드 이후에만 저장 가능하다 (E2E 에서 발견한 순서 제약).
  await seedFactbookDraft(state);

  // 6) prompts_review 전이 — 검수 시작 시각 기록.
  const latest = await getOnboardingState(slug);
  if (!latest) fail("온보딩 행이 사라짐");
  if (latest.status === "generating") {
    await transitionOnboarding(slug, ["generating"], "prompts_review", latest.version, {
      prompts_review_started_at: new Date().toISOString(),
      prompts_approval_mode: null,
      prompts_approved_at: null,
    });
    console.log("\n✓ 완료 — 상태: prompts_review (고객 질문 확인 대기)");
  } else {
    console.log(`\n✓ 완료 — 상태 유지: ${latest.status} (재실행 모드)`);
  }
}

main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
