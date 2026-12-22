import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  onboardingCheckingMessage,
  onboardingShowsPrompts,
  ONBOARDING_STATUS_LABELS,
  ONBOARDING_STATUSES,
} from "../lib/onboarding/contracts";
import {
  onboardingHomePath,
  onboardingPathAllowed,
} from "../components/onboarding/OnboardingShell";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("gate·held 는 온보딩 상태이고 라벨이 있다", () => {
  for (const status of ["gate", "held"] as const) {
    assert.ok(ONBOARDING_STATUSES.includes(status));
    assert.ok(ONBOARDING_STATUS_LABELS[status]);
    assert.ok(onboardingShowsPrompts(status));
  }
});

test("첫 결과를 점검·보류 중인 병원은 같은 문구를 본다", () => {
  assert.equal(onboardingCheckingMessage("gate"), "결과를 확인하고 있습니다");
  assert.equal(onboardingCheckingMessage("held"), "결과를 확인하고 있습니다");
  assert.equal(onboardingCheckingMessage("auditing"), null);
  assert.equal(onboardingCheckingMessage("live"), null);
  // 고객 라벨로도 보류 여부가 드러나지 않는다.
  assert.equal(ONBOARDING_STATUS_LABELS.held, ONBOARDING_STATUS_LABELS.gate);
});

test("gate·held 병원은 질문 화면으로 안내되고 다른 탭은 잠긴다", () => {
  for (const status of ["gate", "held"] as const) {
    assert.equal(onboardingHomePath("acme", status), "/acme/prompts");
    assert.equal(onboardingPathAllowed("/acme/prompts", "acme", status, false), true);
    assert.equal(onboardingPathAllowed("/acme/overview", "acme", status, false), false);
  }
});

test("보류 사유는 고객 화면에 닿지 않는다", () => {
  for (const file of [
    "components/onboarding/PromptApprovalBanner.tsx",
    "components/onboarding/OnboardingProgress.tsx",
    "lib/onboarding/contracts.ts",
    "lib/onboarding/index.ts",
    "app/[brand]/layout.tsx",
    "app/[brand]/prompts/page.tsx",
  ]) {
    assert.ok(!readFileSync(join(root, file), "utf8").includes("held_reason"), file);
  }
});
