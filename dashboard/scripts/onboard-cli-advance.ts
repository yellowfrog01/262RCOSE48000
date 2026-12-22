#!/usr/bin/env tsx
/**
 * 온보딩 CLI 전이 — 고객 답변이 대시보드 폼이 아니라 오프라인(메일·메신저)으로
 * 온 경우, 운영자가 답변·측정설계 JSON 을 만들어 정식 상태 흐름을 CLI 로 태운다.
 * (research 에는 이미 정정이 병합돼 있어도, submitted→generating 전이와
 * customer_answers/measurement_design 기록은 이 스크립트로 남긴다.)
 *
 *   tsx scripts/onboard-cli-advance.ts --brand <slug> --stage pre \
 *       --answers <customer_answers.json> --design <measurement_design.json>
 *   tsx scripts/onboard-cli-advance.ts --brand <slug> --stage post
 *
 * pre : awaiting_customer → submitted(답변 기록) → generating(설계 기록,
 *       confirmed_by=admin 계정). onboard-generate 의 운영자 확정 UI 대체.
 * post: 팩트북 초안 생성(brands 시드 이후!) + generating → prompts_review
 *       (고객 질문 확인 대기). onboard-generate 의 5·6단계와 동일 —
 *       brand_config 를 수기본으로 유지하고 싶을 때 2~4단계는 셸로 직접 실행.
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
import {
  CustomerAnswersSchema,
  MeasurementDesignSchema,
  getOnboardingState,
  transitionOnboarding,
} from "../lib/onboarding";
import { buildFactbookPayload } from "../lib/onboarding/generate";
import { loadFactbook, saveFactbook, factbookEntryCount } from "../lib/brands/factbook";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function fail(msg: string): never {
  console.error("✗", msg);
  process.exit(1);
}

async function adminAccountId(): Promise<string> {
  const { data, error } = await getServiceClient()
    .from("accounts")
    .select("id, email")
    .eq("is_admin", true)
    .limit(1);
  if (error || !data?.length) fail(`admin 계정 조회 실패: ${error?.message ?? "없음"}`);
  console.log(`• confirmed_by = admin(${data[0].email})`);
  return data[0].id as string;
}

async function main() {
  if (!supabaseEnabled()) fail("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 미설정");
  const slug = (arg("brand") || "").trim();
  const stage = arg("stage");
  if (!slug || !isValidSlug(slug)) fail("--brand <slug> 필요");
  const state = await getOnboardingState(slug);
  if (!state) fail(`온보딩 행 없음: ${slug}`);

  if (stage === "pre") {
    const answersPath = arg("answers");
    const designPath = arg("design");
    if (!answersPath || !designPath) fail("--answers, --design JSON 경로 필요");
    const answers = CustomerAnswersSchema.parse(
      JSON.parse(fs.readFileSync(answersPath, "utf8")),
    );
    const design = MeasurementDesignSchema.parse(
      JSON.parse(fs.readFileSync(designPath, "utf8")),
    );

    let current = state;
    if (current.status === "awaiting_customer") {
      current = await transitionOnboarding(slug, ["awaiting_customer"], "submitted", current.version, {
        customer_answers: answers,
        submitted_at: new Date().toISOString(),
      });
      console.log("✓ submitted 전이 (customer_answers 기록)");
    }
    if (current.status === "submitted" || current.status === "operator_confirming") {
      await transitionOnboarding(
        slug,
        ["submitted", "operator_confirming"],
        "generating",
        current.version,
        {
          measurement_design: design,
          confirmed_by: await adminAccountId(),
          confirmed_at: new Date().toISOString(),
        },
      );
      console.log("✓ generating 전이 (measurement_design 기록)");
    } else {
      fail(`전이 불가 상태: ${current.status}`);
    }
    return;
  }

  if (stage === "post") {
    if (state.status !== "generating") fail(`generating 상태가 아님 (현재: ${state.status})`);
    const existing = await loadFactbook(slug);
    if (!existing.availability) {
      console.log("⚠️ 팩트북 저장소 미적용 — 초안 생성 건너뜀");
    } else if (factbookEntryCount(existing.factbook.payload) > 0) {
      console.log("• 팩트북에 이미 내용 있음 — 초안 생성 건너뜀");
    } else {
      const payload = buildFactbookPayload(state);
      await saveFactbook(slug, await adminAccountId(), payload, existing.factbook.version);
      console.log(`✓ 팩트북 초안 생성 (${factbookEntryCount(payload)}개 항목)`);
    }
    await transitionOnboarding(slug, ["generating"], "prompts_review", state.version, {
      prompts_review_started_at: new Date().toISOString(),
      prompts_approval_mode: null,
      prompts_approved_at: null,
    });
    console.log("✓ prompts_review 전이 (고객 질문 확인 대기)");
    return;
  }

  fail("--stage pre|post 필요");
}

main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
