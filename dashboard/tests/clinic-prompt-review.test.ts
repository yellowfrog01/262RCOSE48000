import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { canUseBrandCapability } from "../lib/access";
import type { Session } from "../lib/auth";
import { approvePrompts, type ApprovalDeps } from "../lib/onboarding/prompts-approval";
import {
  MAX_ACTIVE_PROMPTS,
  cleanPromptText,
  reviewPrompts,
  type ReviewDeps,
} from "../lib/onboarding/prompts-review";
import type { OnboardingStatus, OnboardingView } from "../lib/onboarding/contracts";

type Row = Record<string, unknown> & { prompt_id: string; prompt_text: string; active: boolean; category_code: string };
const BRAND = "c_ab12cd34";

function seed(n = 30): Row[] {
  return Array.from({ length: n }, (_, i) => ({
    prompt_id: `NEUTRAL-${String(i + 1).padStart(3, "0")}`,
    category_code: i === 0 ? "BRAND_ONLY" : i === 1 ? "H2H" : "NEUTRAL",
    prompt_text: i === 0 ? "예시의원 시술 후기는 어떤가요" : i === 1 ? "예시의원과 라온의원 중 어디가 나은가요" : `강남 피부과 추천 질문 ${i + 1}`,
    target_competitor: i === 1 ? "라온의원" : "",
    active: true,
  }));
}

function world(opts: { status?: OnboardingStatus; locked?: string | null; rows?: Row[] } = {}) {
  const w = {
    view: {
      brand_slug: BRAND, display_name: "예시의원", status: opts.status ?? "prompts_review", version: 3,
      prompts_approval_mode: null, prompts_approved_at: null, prompts_locked_at: opts.locked ?? null,
    } as unknown as OnboardingView,
    rows: opts.rows ?? seed(),
    n: 0,
  };
  const deps: ReviewDeps & ApprovalDeps = {
    read: async () => ({ ...w.view }),
    listPrompts: async () => w.rows.map((r) => ({ ...r })) as never,
    updatePrompt: async (_b, id, patch) => {
      const row = w.rows.find((r) => r.prompt_id === id);
      if (!row) return null;
      Object.assign(row, patch);
      return { ...row } as never;
    },
    insertPrompt: async (b, row) => {
      const full = { ...row, brand_slug: b };
      w.rows.push(full as never);
      return full as never;
    },
    newId: () => `CUSTOMER-${String(++w.n).padStart(8, "0")}`,
    transition: async (_b, from, to, version, patch) => {
      if (w.view.version !== version || !from.includes(w.view.status)) return null;
      w.view = { ...w.view, ...patch, status: to, version: version + 1 } as OnboardingView;
      return { ...w.view };
    },
    now: () => new Date("2026-11-05T09:00:00.000Z"),
  };
  const active = () => w.rows.filter((r) => r.active).length;
  return { w, deps, active };
}

test("customer edits question text in prompts_review and keeps category", async () => {
  const { w, deps } = world();
  const res = await reviewPrompts(BRAND, { action: "edit", prompt_id: "NEUTRAL-005", prompt_text: "  기미 치료 잘하는 곳 추천해줘 \n" }, deps);
  assert.equal(res.status, 200);
  assert.equal(w.rows[4].prompt_text, "기미 치료 잘하는 곳 추천해줘");
  assert.equal(w.rows[4].category_code, "NEUTRAL");
});

test("edit warns, does not block, when brand or competitor name is removed", async () => {
  const { w, deps } = world();
  const a = await reviewPrompts(BRAND, { action: "edit", prompt_id: "NEUTRAL-001", prompt_text: "이 병원 시술 후기는 어떤가요" }, deps);
  assert.equal(a.status, 200);
  assert.deepEqual((a.body.warnings as string[]).length, 1);
  assert.equal(w.rows[0].prompt_text, "이 병원 시술 후기는 어떤가요");
  const b = await reviewPrompts(BRAND, { action: "edit", prompt_id: "NEUTRAL-002", prompt_text: "예시의원과 다른 곳을 비교해 주세요" }, deps);
  assert.equal(b.status, 200);
  assert.equal((b.body.warnings as string[]).length, 1);
  const ok = await reviewPrompts(BRAND, { action: "edit", prompt_id: "NEUTRAL-002", prompt_text: "예시의원과 라온의원 비교해 주세요 정말" }, deps);
  assert.deepEqual(ok.body.warnings, []);
});

test("customer deactivates a question (row kept, active=false) and adds a NEUTRAL one", async () => {
  const { w, deps, active } = world();
  const off = await reviewPrompts(BRAND, { action: "deactivate", prompt_id: "NEUTRAL-010" }, deps);
  assert.equal(off.status, 200);
  assert.equal(w.rows.find((r) => r.prompt_id === "NEUTRAL-010")?.active, false);
  assert.equal(active(), 29);
  const add = await reviewPrompts(BRAND, { action: "add", prompt_text: "여드름 흉터 치료는 어디가 좋아요" }, deps);
  assert.equal(add.status, 200);
  const row = w.rows.at(-1)!;
  assert.equal(row.prompt_id, "CUSTOMER-00000001");
  assert.equal(row.category_code, "NEUTRAL");
  assert.equal(row.active, true);
  assert.equal(row.brand_slug, BRAND);
  for (const k of ["intent_id", "intent_source", "subcategory", "lang", "is_longtail", "source_volume", "value_axis", "persona", "target_competitor", "category"]) {
    assert.ok(k in row, k);
  }
  assert.equal(active(), 30);
  assert.equal(add.body.active_count, 30);
});

test("review is 409 when locked or not in prompts_review", async () => {
  for (const o of [{ locked: "2026-11-05T00:00:00Z", status: "audit_ready" as const }, { status: "generating" as const }, { status: "live" as const }, { locked: "2026-11-05T00:00:00Z" }]) {
    const { w, deps } = world(o);
    for (const input of [
      { action: "edit", prompt_id: "NEUTRAL-005", prompt_text: "새로운 질문 문장입니다" },
      { action: "deactivate", prompt_id: "NEUTRAL-005" },
      { action: "add", prompt_text: "새로운 질문 문장입니다" },
    ] as const) {
      const res = await reviewPrompts(BRAND, input, deps);
      assert.equal(res.status, 409, JSON.stringify(o) + input.action);
    }
    assert.equal(w.rows.length, 30);
    assert.equal(w.rows[4].prompt_text, "강남 피부과 추천 질문 5");
  }
  assert.equal((await reviewPrompts(BRAND, { action: "add", prompt_text: "새로운 질문 문장입니다" }, { ...world().deps, read: async () => null })).status, 404);
});

test("length, duplicates and control characters are rejected or cleaned", async () => {
  const { w, deps } = world();
  const short = await reviewPrompts(BRAND, { action: "edit", prompt_id: "NEUTRAL-005", prompt_text: "네 개다" }, deps);
  assert.equal(short.status, 400);
  const long = await reviewPrompts(BRAND, { action: "add", prompt_text: "가".repeat(201) }, deps);
  assert.equal(long.status, 400);
  assert.equal((await reviewPrompts(BRAND, { action: "add", prompt_text: "가".repeat(200) }, deps)).status, 200);
  const dup = await reviewPrompts(BRAND, { action: "edit", prompt_id: "NEUTRAL-005", prompt_text: "  강남 피부과 추천 질문 6 " }, deps);
  assert.equal(dup.status, 422);
  assert.equal(dup.body.error, "prompt_duplicate");
  const dupAdd = await reviewPrompts(BRAND, { action: "add", prompt_text: "강남  피부과 추천 질문 7" }, deps);
  assert.equal(dupAdd.status, 422);
  // 자기 자신과 같은 문장으로 저장하는 것은 중복이 아니다
  assert.equal((await reviewPrompts(BRAND, { action: "edit", prompt_id: "NEUTRAL-005", prompt_text: "강남 피부과 추천 질문 5" }, deps)).status, 200);
  assert.equal(cleanPromptText("가나\u0000다\u0007라\t마\n바 사"), "가나다라 마 바 사");
  assert.equal(w.rows.length, 31);
  const unknown = await reviewPrompts(BRAND, { action: "edit", prompt_id: "NOPE", prompt_text: "존재하지 않는 질문" }, deps);
  assert.equal(unknown.status, 404);
  const bogus = await reviewPrompts(BRAND, { action: "wipe" } as never, deps);
  assert.equal(bogus.status, 400);
});

test("adding stops at the hard cap", async () => {
  const { deps } = world({ rows: seed(MAX_ACTIVE_PROMPTS) });
  const res = await reviewPrompts(BRAND, { action: "add", prompt_text: "한도를 넘기는 새 질문" }, deps);
  assert.equal(res.status, 422);
  assert.equal(res.body.error, "prompt_limit");
});

test("approve: 422 at 29 and 31 active, OK at 30 after customer edits", async () => {
  const { deps } = world();
  await reviewPrompts(BRAND, { action: "deactivate", prompt_id: "NEUTRAL-010" }, deps);
  assert.equal((await approvePrompts(BRAND, 3, deps)).status, 422); // 29
  await reviewPrompts(BRAND, { action: "add", prompt_text: "여드름 흉터 치료는 어디가 좋아요" }, deps);
  await reviewPrompts(BRAND, { action: "add", prompt_text: "모공 축소 시술 추천해줘요" }, deps);
  assert.equal((await approvePrompts(BRAND, 3, deps)).status, 422); // 31
  await reviewPrompts(BRAND, { action: "deactivate", prompt_id: "NEUTRAL-011" }, deps);
  assert.equal((await approvePrompts(BRAND, 3, deps)).status, 200); // 30
  assert.equal((await reviewPrompts(BRAND, { action: "add", prompt_text: "승인 뒤에 더하는 질문" }, deps)).status, 409);
});

test("capability prompts:review: own clinic customer yes, other clinic no, admin-only paths unchanged", () => {
  const mine: Session = { sub: "a", email: "a@x.example", brand: BRAND, admin: false, brands: [] };
  assert.equal(canUseBrandCapability(mine, BRAND, "prompts:review"), true);
  assert.equal(canUseBrandCapability(mine, "c_00000000", "prompts:review"), false);
  assert.equal(canUseBrandCapability(mine, BRAND, "review:write"), false);
  assert.equal(canUseBrandCapability(mine, BRAND, "measurement:write"), false);
});

test("review route authorizes prompts:review and delegates to reviewPrompts", () => {
  const src = readFileSync(path.resolve("app/api/brands/[brand]/prompts/review/route.ts"), "utf8");
  assert.match(src, /authorizeBrand\(brand, "prompts:review"\)/);
  assert.match(src, /reviewPrompts\(/);
  for (const m of ["POST", "PATCH", "DELETE"]) assert.match(src, new RegExp(`export async function ${m}`));
});

test("generation retry cannot overwrite customer edits", () => {
  const src = readFileSync(path.resolve("scripts/onboard-generate.ts"), "utf8");
  assert.match(src, /--discard-customer-edits/);
  assert.match(src, /prompts_locked_at/);
  assert.doesNotMatch(src, /48h|48시간/);
});
