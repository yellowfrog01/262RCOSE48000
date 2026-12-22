#!/usr/bin/env tsx
/**
 * 신규 고객 온보딩 시작 — 온보딩 행 생성 + 계정 발급 + 사전 조사 잡 실행.
 *
 *   tsx scripts/onboard.ts --brand example_clinic --name "법률사무소 X" \
 *       --url https://example.com --email cust@x.com --password '비번' \
 *       [--hint "마포 소재" --hint "형사 전문"]
 *   tsx scripts/onboard.ts --status example_clinic          # 상태 확인
 *   tsx scripts/onboard.ts --research-only example_clinic   # 조사 재시도 (research_failed)
 *
 * 리서치 잡(intake/research.py)은 detached 로 실행되고 로그는
 * brands/<slug>/intake/.research_log.txt 에 쌓인다. 상태 확정(awaiting_customer
 * / research_failed)은 research.py 가 직접 DB 에 쓴다 — 이 스크립트는 조사가
 * 끝나길 기다리지 않는다. 로컬 전용 (audit 실행과 동일).
 */
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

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
import { ONBOARDING_STATUS_LABELS, type OnboardingStatus } from "../lib/onboarding/contracts";

const REPO_ROOT = path.resolve(process.cwd(), "..");

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function args(name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === `--${name}` && process.argv[i + 1]) out.push(process.argv[i + 1]);
  }
  return out;
}
function fail(msg: string): never {
  console.error("✗", msg);
  process.exit(1);
}

async function readRow(slug: string) {
  const { data, error } = await getServiceClient()
    .from("brand_onboarding")
    .select("brand_slug, display_name, status, version, research_error, updated_at")
    .eq("brand_slug", slug)
    .maybeSingle();
  if (error) fail(`brand_onboarding 조회 실패 (0021 마이그레이션 적용 여부 확인): ${error.message}`);
  return data;
}

function pythonBin(): string {
  const venv = path.join(REPO_ROOT, ".venv", "bin", "python");
  return fs.existsSync(venv) ? venv : "python3";
}

function spawnResearch(slug: string, name: string, url: string, hints: string[]) {
  const logPath = path.join(REPO_ROOT, "brands", slug, "intake", ".research_log.txt");
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logFd = fs.openSync(logPath, "a");
  const cmd = ["-m", "intake.research", "--slug", slug, "--name", name];
  if (url) cmd.push("--url", url);
  for (const hint of hints) cmd.push("--hint", hint);
  const child = spawn(pythonBin(), cmd, {
    cwd: REPO_ROOT,
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
  child.unref();
  fs.closeSync(logFd);
  console.log(`▶ 사전 조사 잡 시작 (pid ${child.pid}) — 로그: ${path.relative(process.cwd(), logPath)}`);
  console.log(`  상태 확인: tsx scripts/onboard.ts --status ${slug}`);
}

async function setStatus(
  slug: string,
  from: OnboardingStatus[],
  to: OnboardingStatus,
  version: number,
  patch: Record<string, unknown> = {},
) {
  const { data, error } = await getServiceClient()
    .from("brand_onboarding")
    .update({ ...patch, status: to, version: version + 1 })
    .eq("brand_slug", slug)
    .eq("version", version)
    .in("status", from)
    .select("brand_slug")
    .maybeSingle();
  if (error) fail(error.message);
  if (!data) fail(`상태 전이 충돌 (${from.join("|")} → ${to}) — --status 로 현재 상태 확인`);
}

async function main() {
  if (!supabaseEnabled()) fail("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 미설정");

  const statusSlug = arg("status");
  if (statusSlug) {
    const row = await readRow(statusSlug);
    if (!row) fail(`온보딩 행 없음: ${statusSlug}`);
    const label = ONBOARDING_STATUS_LABELS[row.status as OnboardingStatus] ?? row.status;
    console.log(`${row.brand_slug}: ${row.status} (${label}) v${row.version} @ ${row.updated_at}`);
    if (row.research_error) console.log(`  research_error: ${row.research_error}`);
    return;
  }

  const retrySlug = arg("research-only");
  if (retrySlug) {
    if (!isValidSlug(retrySlug)) fail(`invalid slug: ${retrySlug}`);
    const row = await readRow(retrySlug);
    if (!row) fail(`온보딩 행 없음: ${retrySlug}`);
    if (row.status !== "research_failed" && row.status !== "created") {
      fail(`조사 재시도는 research_failed/created 상태에서만 (현재: ${row.status})`);
    }
    await setStatus(retrySlug, [row.status as OnboardingStatus], "researching", row.version, {
      research_started_at: new Date().toISOString(),
      research_error: null,
    });
    spawnResearch(retrySlug, row.display_name, arg("url") || "", args("hint"));
    return;
  }

  const slug = (arg("brand") || "").trim();
  const name = (arg("name") || "").trim();
  const url = (arg("url") || "").trim();
  const email = (arg("email") || "").trim().toLowerCase();
  const password = arg("password") || "";
  if (!slug || !name || !email || !password) {
    fail("사용법: --brand <slug> --name <이름> --email <이메일> --password <비번> [--url <URL>] [--hint ...]");
  }
  if (!isValidSlug(slug)) fail(`invalid slug: ${slug}`);

  // 1) 온보딩 행 upsert (created) — 이미 진행 중이면 중단해 상태를 보호한다.
  const existing = await readRow(slug);
  if (existing && existing.status !== "created" && existing.status !== "research_failed") {
    fail(`이미 온보딩 진행 중: ${slug} (${existing.status}) — --status 로 확인`);
  }
  if (!existing) {
    const { error } = await getServiceClient()
      .from("brand_onboarding")
      .insert({ brand_slug: slug, display_name: name, status: "created" });
    if (error) fail(`brand_onboarding 생성 실패 (0021 마이그레이션 적용 여부 확인): ${error.message}`);
    console.log(`✓ 온보딩 행 생성: ${slug}`);
  }

  // 2) 계정 발급 — 기존 스크립트 재사용 (계약 불변).
  const account = spawnSync(
    "npx",
    ["tsx", "scripts/create-account.ts", "--email", email, "--password", password, "--brand", slug],
    { cwd: process.cwd(), stdio: "inherit" },
  );
  if (account.status !== 0) fail("계정 발급 실패 — 위 create-account 출력 확인");

  // 3) researching 전이 후 조사 잡 detached 실행.
  const row = await readRow(slug);
  if (!row) fail("온보딩 행이 사라짐 — 동시 실행 충돌");
  await setStatus(slug, ["created", "research_failed"], "researching", row.version, {
    research_started_at: new Date().toISOString(),
    research_error: null,
  });
  spawnResearch(slug, name, url, args("hint"));
}

main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
