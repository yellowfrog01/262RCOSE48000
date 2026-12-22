import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  CLINIC_PROMPT_COUNT,
  approvePrompts,
  guardPromptMutation,
  validatePromptSet,
  type ApprovalDeps,
} from "../lib/onboarding/prompts-approval";
import type { OnboardingStatus, OnboardingView } from "../lib/onboarding/contracts";

type Prompt = { prompt_id: string; prompt_text: string; active: boolean };

function prompts(n = CLINIC_PROMPT_COUNT): Prompt[] {
  return Array.from({ length: n }, (_, i) => ({
    prompt_id: `P${i + 1}`,
    prompt_text: `강남 피부과 추천 질문 ${i + 1}`,
    active: true,
  }));
}

/** 낙관 잠금 전이를 흉내 내는 인메모리 저장소. read 와 write 사이에 await 가 있어 경쟁이 실제로 생긴다. */
function store(initial: Partial<OnboardingView> = {}, list: Prompt[] = prompts()) {
  const state = {
    row: {
      brand_slug: "c_ab12cd34",
      display_name: "예시의원",
      status: "prompts_review" as OnboardingStatus,
      version: 3,
      prompts_review_started_at: "2026-11-01T00:00:00.000Z",
      prompts_approval_mode: null,
      prompts_approved_at: null,
      prompts_locked_at: null,
      ...initial,
    } as unknown as OnboardingView,
    transitions: 0,
  };
  const deps: ApprovalDeps = {
    read: async () => {
      await Promise.resolve();
      return { ...state.row };
    },
    listPrompts: async () => list as never,
    transition: async (_b, from, to, version, patch) => {
      await Promise.resolve();
      if (state.row.version !== version || !from.includes(state.row.status)) return null;
      state.transitions += 1;
      state.row = { ...state.row, ...patch, status: to, version: version + 1 } as OnboardingView;
      return { ...state.row };
    },
    now: () => new Date("2026-11-05T09:00:00.000Z"),
  };
  return { state, deps };
}

test("approve sets audit_ready, explicit mode, approved_at and locked_at in one transition", async () => {
  const { state, deps } = store();
  const res = await approvePrompts("c_ab12cd34", 3, deps);
  assert.equal(res.status, 200);
  assert.equal(state.row.status, "audit_ready");
  assert.equal(state.row.prompts_approval_mode, "explicit");
  assert.equal(state.row.prompts_approved_at, "2026-11-05T09:00:00.000Z");
  assert.equal(state.row.prompts_locked_at, "2026-11-05T09:00:00.000Z");
  assert.equal(state.transitions, 1);
});

test("double approve starts one audit", async () => {
  const { state, deps } = store();
  const first = await approvePrompts("c_ab12cd34", 3, deps);
  const before = JSON.stringify(state.row);
  const second = await approvePrompts("c_ab12cd34", 3, deps); // 같은 version 으로 더블클릭
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal((second.body as { already?: boolean }).already, true);
  assert.equal(JSON.stringify(state.row), before);
  assert.equal(state.transitions, 1);
});

test("parallel approve transitions once", async () => {
  const { state, deps } = store();
  const results = await Promise.all(Array.from({ length: 5 }, () => approvePrompts("c_ab12cd34", 3, deps)));
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200, 200]);
  assert.equal(state.transitions, 1);
  assert.equal(state.row.version, 4);
});

test("approve with a stale version while still reviewing is a 409, not an approval", async () => {
  const { state, deps } = store({ version: 5 });
  const res = await approvePrompts("c_ab12cd34", 3, deps);
  assert.equal(res.status, 409);
  assert.equal(state.row.status, "prompts_review");
});

test("approve fails with 422 unless exactly 30 active questions", async () => {
  for (const n of [0, 29, 31]) {
    const { state, deps } = store({}, prompts(n));
    const res = await approvePrompts("c_ab12cd34", 3, deps);
    assert.equal(res.status, 422, `n=${n}`);
    assert.equal((res.body as { error: string }).error, "prompt_count");
    assert.equal(state.row.status, "prompts_review");
    assert.equal(state.row.prompts_locked_at, null);
  }
  // 비활성(삭제 대신 끈) 질문은 세지 않는다
  const list = [...prompts(), { prompt_id: "OFF", prompt_text: "꺼진 질문", active: false }];
  const { deps } = store({}, list);
  assert.equal((await approvePrompts("c_ab12cd34", 3, deps)).status, 200);
});

test("approve fails with 422 on duplicate questions", async () => {
  const list = prompts();
  list[7].prompt_text = `  ${list[2].prompt_text.toUpperCase()}  `; // 공백·대소문자만 다른 중복
  const { state, deps } = store({}, list);
  const res = await approvePrompts("c_ab12cd34", 3, deps);
  assert.equal(res.status, 422);
  assert.equal((res.body as { error: string }).error, "prompt_duplicate");
  assert.equal(state.row.status, "prompts_review");
  assert.equal(validatePromptSet(prompts()).ok, true);
});

test("approve outside prompts_review (e.g. generating) is a 409", async () => {
  const { deps } = store({ status: "generating" });
  assert.equal((await approvePrompts("c_ab12cd34", 3, deps)).status, 409);
});

test("approve of a missing onboarding row is 404", async () => {
  const { deps } = store();
  assert.equal((await approvePrompts("c_ab12cd34", 3, { ...deps, read: async () => null })).status, 404);
});

test("prompt edit after approval returns 409; before approval it is allowed", async () => {
  const { state, deps } = store();
  assert.equal(await guardPromptMutation("c_ab12cd34", deps), null);
  await approvePrompts("c_ab12cd34", 3, deps);
  const blocked = await guardPromptMutation("c_ab12cd34", deps);
  assert.equal(blocked?.status, 409);
  assert.equal((blocked?.body as { error: string }).error, "prompts_locked");
  assert.ok(state.row.prompts_locked_at);
  // 온보딩 행이 없는 브랜드(기존 운영 브랜드)는 막지 않는다
  assert.equal(await guardPromptMutation("legacy", { ...deps, read: async () => null }), null);
});

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (["node_modules", ".next", "tests", ".git"].includes(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sources(full, out);
    else if (/\.(ts|tsx|py|md)$/.test(name)) out.push(full);
  }
  return out;
}

test("no code writes prompts_approval_mode implicit", () => {
  const roots = [path.resolve("lib"), path.resolve("app"), path.resolve("components"), path.resolve("scripts"), path.resolve("..", "ops")];
  const offenders: string[] = [];
  for (const file of roots.flatMap((r) => sources(r))) {
    const text = readFileSync(file, "utf8");
    if (!text.includes("prompts_approval_mode")) continue;
    text.split("\n").forEach((line, i) => {
      if (/implicit/i.test(line)) offenders.push(`${file}:${i + 1}`);
    });
  }
  assert.deepEqual(offenders, []);
});

test("no 48-hour auto-approval copy or deadline left in prompt review code", () => {
  const files = [
    "lib/onboarding/index.ts",
    "lib/onboarding/contracts.ts",
    "lib/ops/contracts.ts",
    "components/onboarding/PromptApprovalBanner.tsx",
    "components/onboarding/PromptsPendingCard.tsx",
    "app/[brand]/prompts/page.tsx",
    "app/api/brands/[brand]/onboarding/route.ts",
    "app/api/brands/[brand]/onboarding/prompts-approve/route.ts",
  ];
  for (const f of files) {
    const text = readFileSync(path.resolve(f), "utf8");
    assert.doesNotMatch(text, /promptReviewDeadline|IMPLICIT_APPROVAL_HOURS|무이견|자동 확정|자동 승인|48\s*(h|시간)/, f);
  }
  const doc = readFileSync(path.resolve("../docs/architecture/ops_loop.md"), "utf8");
  assert.doesNotMatch(doc, /implicit|무이견/);
});

test("customer-facing prompt mutation routes check the lock", () => {
  const route = readFileSync(path.resolve("app/api/brands/[brand]/prompts/route.ts"), "utf8");
  assert.match(route, /guardPromptMutation/);
  for (const method of ["POST", "PATCH", "DELETE"]) {
    const body = route.slice(route.indexOf(`export async function ${method}`));
    const next = body.indexOf("export async function", 10);
    const chunk = next === -1 ? body : body.slice(0, next);
    assert.match(chunk, /lockedResponse\(/, method);
  }
});
