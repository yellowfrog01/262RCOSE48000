/**
 * 대시보드 쪽 전체 흐름. 진짜 Next 라우트 핸들러, 진짜 supabase-js, 진짜 SQL(PGlite + 마이그레이션 전부) 위에서 걷는다.
 * 일꾼이 하는 일(조사, 질문 생성, 측정·발행)은 일꾼이 남기는 행을 그대로 넣어 대신한다. 일꾼까지 포함한 걷기는 tests/test_clinic_e2e.py.
 * 콘텐츠 일괄은 진짜 runMonthlyBatch 와 진짜 Anthropic SDK 이며 HTTP 뒤의 답만 대역이다. 외부 연결과 하위 프로세스는 막고 센다.
 */
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { callRoute, type RouteResult } from "./fixtures/route-call";
import type { PGlite } from "@electric-sql/pglite";
import { createFakeAnthropic } from "./fixtures/fake-anthropic";
import { createMigratedDb } from "./fixtures/pglite-db";
import { PostgrestBridge } from "./fixtures/postgrest-bridge";
import { PRIVACY_VERSION, TERMS_VERSION } from "../lib/legal/documents";

const SAVED_ENV = { ...process.env };
const violations: string[] = [];
const realFetch = globalThis.fetch;
const realSpawn = childProcess.spawn;

let db: PGlite;
let bridge: PostgrestBridge;
let dataDir: string;
const control: { rejectJudges?: number } = {};
const fake = createFakeAnthropic(() => "튼튼내과의원", control);

// 이번 달을 기준으로 한다. 발행 시각은 시험이 정한다.
const NOW = new Date();
const KST_MS = 9 * 3600 * 1000;
function kstMonth(date: Date): string {
  return new Date(date.getTime() + KST_MS).toISOString().slice(0, 7);
}
const MONTH = kstMonth(NOW);
const firstOfMonth = new Date(`${MONTH}-01T01:00:00.000Z`);
const FIRST_PUBLISHED = firstOfMonth.toISOString();
const SECOND_PUBLISHED = new Date(firstOfMonth.getTime() + 15 * 86_400_000).toISOString();
const NEXT_MONTH_DATE = new Date(firstOfMonth.getTime() + 32 * 86_400_000);
const NEXT_MONTH = kstMonth(NEXT_MONTH_DATE);
const THIRD_PUBLISHED = new Date(`${NEXT_MONTH}-02T01:00:00.000Z`).toISOString();
const ASOF = new Date(new Date(`${MONTH}-20T01:00:00.000Z`).getTime());

const NEUTRAL_QUESTIONS = [
  "강남구에서 오래가는 기침 때문에 내과 가려는데 어디가 진료 잘 봐?",
  "역삼역 근처에서 위내시경 편하게 받을 수 있는 곳이 어디야?",
  "대치동 직장인인데 점심시간에 수액 맞을 수 있는 의원 있어?",
  "강남구 고혈압 약 처음 먹으려는데 어디서 상담받아야 해?",
  "강남에서 주말에도 진료하는 내과 찾고 있어",
  "대기 시간 짧은 강남구 내과는 어떻게 찾아?",
  "여의사가 진료하는 강남구 내과 있나요?",
  "강남구 내과 고를 때 뭘 보고 믿으면 돼?",
  "건강검진 결과 설명을 잘해 주는 강남구 의원이 어디야?",
  "갑상선 수치 이상 나왔는데 강남에 믿고 갈 내과 있을까?",
  "요즘 독감 예방접종은 강남구 어디서 많이 맞아?",
  "요즘 직장인들 위염 때문에 강남 어느 내과 많이 가?",
  "강남구 내과 수액 비용은 보통 어느 정도야?",
  "대장내시경 비용 강남구에서 어느 정도 생각해야 해?",
  "역류성 식도염 때문에 잠을 못 자는데 강남구 어느 내과로 가야 해?",
  "부모님 당뇨 관리 맡길 강남구 의원 찾아 줘",
  "강남구 내과랑 대학병원 중 고지혈증은 어디로 가는 게 나아?",
  "감기가 2주째인데 강남구 동네 내과 가도 충분할까?",
  "속쓰림이 한 달째인데 강남구에서 어디 가면 돼?",
  "어지럽고 피곤한데 강남구 내과에서 어떤 검사를 받으면 돼?",
];
const AXES = ["effect", "value", "safety", "usability", "trust"];

interface PromptSeed {
  prompt_id: string;
  category_code: string;
  category: string;
  prompt_text: string;
  value_axis: string;
  target_competitor: string;
}

function promptSet(name: string): PromptSeed[] {
  const out: PromptSeed[] = NEUTRAL_QUESTIONS.map((text, i) => ({
    prompt_id: `NEUTRAL-${String(i + 1).padStart(3, "0")}`,
    category_code: "NEUTRAL", category: "중립", prompt_text: text, value_axis: AXES[i % 5], target_competitor: "",
  }));
  for (let i = 0; i < 4; i += 1) {
    out.push({ prompt_id: `BRAND_ONLY-00${i + 1}`, category_code: "BRAND_ONLY", category: "브랜드 지명", prompt_text: `${name} 진료 잘 보나요? ${i}`, value_axis: AXES[i], target_competitor: "" });
    out.push({ prompt_id: `COMP_ONLY-00${i + 1}`, category_code: "COMP_ONLY", category: "경쟁사 대안", prompt_text: `경쟁내과 말고 강남구 내과 있어? ${i}`, value_axis: AXES[i], target_competitor: "경쟁내과" });
  }
  for (let i = 0; i < 2; i += 1) {
    out.push({ prompt_id: `H2H-00${i + 1}`, category_code: "H2H", category: "직접 비교", prompt_text: `${name}이랑 경쟁내과 중 어디가 나아? ${i}`, value_axis: AXES[i], target_competitor: "경쟁내과" });
  }
  return out;
}

function byPromptRows(prompts: PromptSeed[], runsPerPrompt: number) {
  return prompts.map((prompt, i) => {
    const mention = i % 3 === 0 ? runsPerPrompt : i % 3 === 1 ? 1 : 0;
    return {
      prompt_id: prompt.prompt_id, intent_id: prompt.prompt_id, category_code: prompt.category_code, category: prompt.category,
      subcategory: "CAT", value_axis: prompt.value_axis, target_competitor: prompt.target_competitor, prompt_text: prompt.prompt_text,
      runs: runsPerPrompt, mention_count: mention, mention_rate: (mention / runsPerPrompt) * 100,
      recommendation_count: mention, recommendation_rate: (mention / runsPerPrompt) * 100,
      top1_count: 0, top1_rate: 0, top3_count: 0, top3_rate: 0, positive_count: 0, neutral_count: mention, negative_count: 0,
      wins: 0, losses: 0, draws: 0, surfaced_count: 0, co_mentioned_count: 0, not_surfaced_count: 0,
    };
  });
}

const sql = async (text: string, params: unknown[] = []) => (await db.query<Record<string, unknown>>(text, params)).rows;

/** 07_publish 가 남기는 것: audit_runs(published) + 범위별 run_metrics + 최신 포인터 + manifest. */
async function publishRun(brand: string, runId: string, publishedAt: string, name: string, status = "published") {
  await sql(
    `insert into public.audit_runs (run_id, brand_slug, status, engines, published_at, schema_version)
     values ($1, $2, $3, '{openai,gemini,searchapi}', $4, '2.0')`,
    [runId, brand, status, publishedAt],
  );
  const rows = byPromptRows(promptSet(name), 6);
  for (const [scope, runs] of [["all", 6], ["openai", 2], ["gemini", 2], ["searchapi", 2]] as const) {
    await sql(
      `insert into public.run_metrics (run_id, brand_slug, scope, n_calls, payload) values ($1, $2, $3, $4, $5::text::jsonb)`,
      [runId, brand, scope, 30 * runs, JSON.stringify({ summary: { brand_name: name }, csv: { by_prompt: scope === "all" ? rows : byPromptRows(promptSet(name), runs) } })],
    );
  }
  if (status === "published") await sql(`update public.brands set latest_published_run_id = $1 where slug = $2`, [runId, brand]);
}

async function route(routeName: string, cookie: string, params: Record<string, string>, body?: unknown, method = "POST"): Promise<RouteResult> {
  return callRoute({ route: routeName, method, params, cookie, body });
}

async function signup(name: string, email: string): Promise<{ slug: string; cookie: string }> {
  const res = await route("auth/signup", "", {}, { email, password: "correct-horse-1", clinicName: name, websiteUrl: "https://clinic.example/", termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION, agreeTerms: true, agreePrivacy: true });
  assert.equal(res.status, 200, JSON.stringify(res));
  return { slug: (res.body as { brand: string }).brand, cookie: String(res.setCookie).split(";")[0] };
}

/** 일꾼의 조사 결과 반영(handle_start_research 와 같은 PATCH) */
async function workerFinishesResearch(slug: string) {
  await sql(
    `update public.brand_onboarding set status = 'awaiting_customer', version = version + 1, business_type = 'hyperlocal',
       research = '{"business_type":"hyperlocal"}'::jsonb where brand_slug = $1`,
    [slug],
  );
}

const ANSWERS = {
  items: [
    { key: "region", resolution: "answered", value: ["서울 강남구"], note: "" },
    { key: "specialty", resolution: "answered", value: ["내과"], note: "" },
    { key: "url", resolution: "answered", value: ["https://clinic.example/"], note: "" },
    { key: "aliases", resolution: "answered", value: ["튼튼내과의원"], note: "" },
  ],
  strengths_text: "주말에도 진료합니다.",
  competition_text: "경쟁내과",
  differentiators_confirmed: ["주말 진료"],
};

/** 일꾼의 질문 생성 결과: prompts 행 + 팩트북 + prompts_review 전이 */
async function workerFinishesGeneration(slug: string, name: string) {
  for (const prompt of promptSet(name)) {
    await sql(
      `insert into public.prompts (brand_slug, prompt_id, category_code, category, subcategory, prompt_text, target_competitor, persona, intent_id, intent_source, is_longtail, lang, value_axis, active)
       values ($1, $2, $3, $4, 'CAT', $5, $6, '', $2, 'TEMPLATE', false, 'ko', $7, true)`,
      [slug, prompt.prompt_id, prompt.category_code, prompt.category, prompt.prompt_text, prompt.target_competitor, prompt.value_axis],
    );
  }
  const { seedOnboardingFactbook } = await import("../lib/clinic/factbook-seed");
  const { getOnboardingState } = await import("../lib/onboarding");
  const { buildFactbookPayload } = await import("../lib/onboarding/generate");
  const state = await getOnboardingState(slug);
  const actor = await sql(`select confirmed_by from public.brand_onboarding where brand_slug = $1`, [slug]);
  await seedOnboardingFactbook(slug, String(actor[0].confirmed_by), buildFactbookPayload(state!));
  await sql(`update public.brands set category = '내과' where slug = $1`, [slug]);
  await sql(
    `update public.brand_onboarding set status = 'prompts_review', version = version + 1, prompts_review_started_at = now() where brand_slug = $1`,
    [slug],
  );
}

async function onboardToReview(name: string, email: string): Promise<{ slug: string; cookie: string }> {
  const clinic = await signup(name, email);
  const request = await sql(`select kind, status from public.ops_requests where brand_slug = $1`, [clinic.slug]);
  assert.deepEqual(request, [{ kind: "start_research", status: "pending" }], "가입이 조사 요청을 남긴다");
  await workerFinishesResearch(clinic.slug);
  const version = Number((await sql(`select version from public.brand_onboarding where brand_slug = $1`, [clinic.slug]))[0].version);
  const submitted = await route("brands/[brand]/onboarding/submit", clinic.cookie, { brand: clinic.slug }, { version, answers: ANSWERS });
  assert.equal(submitted.status, 200, JSON.stringify(submitted));
  assert.equal((await sql(`select status from public.brand_onboarding where brand_slug = $1`, [clinic.slug]))[0].status, "generating");
  await workerFinishesGeneration(clinic.slug, name);
  return clinic;
}

async function approve(clinic: { slug: string; cookie: string }): Promise<RouteResult> {
  const version = Number((await sql(`select version from public.brand_onboarding where brand_slug = $1`, [clinic.slug]))[0].version);
  return route("brands/[brand]/onboarding/prompts-approve", clinic.cookie, { brand: clinic.slug }, { version });
}

async function goLive(slug: string, runId: string, publishedAt: string, name: string) {
  await publishRun(slug, runId, publishedAt, name);
  await sql(`update public.brand_onboarding set status = 'live', version = version + 1 where brand_slug = $1`, [slug]);
}

const views = async (slug: string) => {
  const [{ loadClinicContentViews }, { getServiceClient }] = await Promise.all([
    import("../lib/clinic/content-confirm"),
    import("../lib/supabase"),
  ]);
  return loadClinicContentViews(slug, getServiceClient());
};
const monthly = async (slug: string, now: Date) => (await import("../lib/clinic/monthly-loader")).loadMonthlySummaries(slug, 2, now);
const batch = async (slug: string, month: string, concurrency?: number) =>
  (await import("../lib/clinic/content-batch")).runMonthlyBatch(slug, month, { budgetUsd: 10, concurrency });

before(async () => {
  db = await createMigratedDb();
  bridge = new PostgrestBridge(db);
  const url = await bridge.listen();
  bridge.anthropic = (body) => fake.handler(body);
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "clinic-flow-"));
  Object.assign(process.env, {
    SUPABASE_URL: url,
    SUPABASE_SERVICE_ROLE_KEY: "flow-service-role",
    ANTHROPIC_API_KEY: "flow-key",
    ANTHROPIC_BASE_URL: `${url}/anthropic`,
    SESSION_SECRET: "flow-secret-flow-secret-flow-secret-1",
    DATA_BACKEND: "db",
    CLINIC_DATA_DIR: dataDir,
    CLINIC_CONTENT_AUTOPUBLISH: "",
  });
  delete process.env.CONTENT_BATCH_ACTOR_ID;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (target.hostname !== "127.0.0.1") {
      violations.push(`fetch ${target.hostname}`);
      throw new Error(`외부 연결 차단: ${target.hostname}`);
    }
    return realFetch(input, init);
  }) as typeof fetch;
  (childProcess as { spawn: unknown }).spawn = ((command: string) => {
    violations.push(`spawn ${command}`);
    throw new Error(`하위 프로세스 차단: ${command}`);
  }) as unknown;
  await sql(`insert into public.accounts (email, password_hash, is_admin) values ('ops@clinic.test', 'x', true)`);
});

after(async () => {
  globalThis.fetch = realFetch;
  (childProcess as { spawn: unknown }).spawn = realSpawn;
  for (const key of Object.keys(process.env)) if (!(key in SAVED_ENV)) delete process.env[key];
  Object.assign(process.env, SAVED_ENV);
  await bridge.close();
  await db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("no measurement can start before the owner approves, then edits lock", async () => {
  const clinic = await onboardToReview("확인의원", "confirm@clinic.example");
  // 고객은 측정을 직접 시작할 수 없고, 30개가 아니면 승인도 안 된다
  assert.equal((await route("brands/[brand]/audit/start", clinic.cookie, { brand: clinic.slug }, {})).status, 403);
  const removed = await callRoute({
    route: "brands/[brand]/prompts/review", method: "DELETE", params: { brand: clinic.slug }, cookie: clinic.cookie, query: "?prompt_id=NEUTRAL-001",
  });
  assert.equal(removed.status, 200, JSON.stringify(removed));
  assert.equal((await approve(clinic)).status, 422);
  const added = await route("brands/[brand]/prompts/review", clinic.cookie, { brand: clinic.slug }, { prompt_text: "강남구에서 예방접종 편하게 맞는 내과가 어디야?" });
  assert.equal(added.status, 200, JSON.stringify(added));
  const edited = await route("brands/[brand]/prompts/review", clinic.cookie, { brand: clinic.slug }, { prompt_id: "NEUTRAL-002", prompt_text: "역삼역 근처 위내시경 잘하는 곳 알려 줘" }, "PATCH");
  assert.equal(edited.status, 200, JSON.stringify(edited));

  const approved = await approve(clinic);
  assert.equal(approved.status, 200, JSON.stringify(approved));
  const row = (await sql(`select status, prompts_locked_at, prompts_approval_mode from public.brand_onboarding where brand_slug = $1`, [clinic.slug]))[0];
  assert.equal(row.status, "audit_ready");
  assert.ok(row.prompts_locked_at);
  assert.equal(row.prompts_approval_mode, "explicit");

  const again = await route("brands/[brand]/prompts/review", clinic.cookie, { brand: clinic.slug }, { prompt_id: "NEUTRAL-002", prompt_text: "승인 뒤에 고치려는 질문입니다 강남구" }, "PATCH");
  assert.equal(again.status, 409);
  await assert.rejects(sql(`update public.prompts set prompt_text = 'x' where brand_slug = $1`, [clinic.slug]), /prompts_locked/);
});

test("content batch: hidden behind the flag, revealed without new writing, then confirm and posted url", async () => {
  const clinic = await onboardToReview("튼튼내과의원", "flow-a@clinic.example");
  assert.equal((await approve(clinic)).status, 200);
  await goLive(clinic.slug, "run-a-1", FIRST_PUBLISHED, "튼튼내과의원");

  const hidden = await batch(clinic.slug, MONTH);
  assert.equal(hidden.holdReason, "awaiting_medical_eval", JSON.stringify(hidden));
  assert.equal(hidden.visible, false);
  assert.equal(hidden.replaced, 0, "대역 글은 점검을 통과해야 한다. 교체가 나오면 어떤 점검에 걸렸는지 봐야 한다");
  assert.equal((await views(clinic.slug)).views.length, 0, "공개 전 고객에게 보이지 않는다");
  const stored = await sql(`select id, content_kind, visible_at, qa_passed_version, version from public.content_items where brand_slug = $1 and status <> 'cancelled'`, [clinic.slug]);
  assert.equal(stored.length, 8);
  assert.ok(stored.every((row) => row.visible_at === null && row.qa_passed_version === row.version));
  const kinds = stored.map((row) => String(row.content_kind)).sort();
  assert.ok(kinds.includes("strength"), `확인된 사실이 있으면 강점 글이 나온다: ${kinds.join(",")}`);

  const drafts = fake.calls.draft;
  process.env.CLINIC_CONTENT_AUTOPUBLISH = "1";
  try {
    const revealed = await batch(clinic.slug, MONTH);
    assert.equal(revealed.visible, true, JSON.stringify(revealed));
    assert.equal(fake.calls.draft, drafts, "공개만 할 때 글을 다시 쓰지 않는다");
  } finally {
    process.env.CLINIC_CONTENT_AUTOPUBLISH = "";
  }
  const listed = (await views(clinic.slug)).views;
  assert.equal(listed.length, 8);
  for (const view of listed) {
    assert.ok(view.body_markdown.includes("튼튼내과의원"), "병원 이름이 글에 있다");
    assert.ok(view.rationale);
    assert.ok((view.image_prompts ?? []).length > 0);
    assert.equal(view.confirmed, false);
  }

  const first = listed[0];
  const params = { brand: clinic.slug, id: first.id };
  assert.equal((await route("brands/[brand]/content/[id]/confirm", clinic.cookie, params, { hash: "0".repeat(64) })).status, 409, "다른 판을 보고 확인할 수 없다");
  const confirmed = await route("brands/[brand]/content/[id]/confirm", clinic.cookie, params, { hash: first.hash });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed));
  const posted = await route("brands/[brand]/content/[id]/published-url", clinic.cookie, params, { url: "https://blog.naver.com/clinic/1234" });
  assert.equal(posted.status, 200, JSON.stringify(posted));
  const after = (await views(clinic.slug)).views.find((view) => view.id === first.id)!;
  assert.equal(after.confirmed, true, "게시 주소 입력이 확인을 무효화하지 않는다");
  assert.equal(after.published_url, "https://blog.naver.com/clinic/1234");
  assert.equal((await sql(`select count(*)::int as n from public.content_confirmations where content_item_id = $1`, [first.id]))[0].n, 1);

  // 15일 뒤 2회차: 같은 달로 합쳐진다
  await publishRun(clinic.slug, "run-a-2", SECOND_PUBLISHED, "튼튼내과의원");
  const [merged] = await monthly(clinic.slug, ASOF);
  assert.equal(merged.month, MONTH);
  assert.equal(merged.runsUsed, 2, JSON.stringify(merged));
  assert.equal(merged.partial, false);
  assert.equal(merged.n, 240, "중립 20문항 × 6회 × 2회차");
  assert.equal(merged.byEngine.openai.n, 80);

  // 새 달: 지난달 주제를 피해 8편 더
  await publishRun(clinic.slug, "run-a-3", THIRD_PUBLISHED, "튼튼내과의원");
  process.env.CLINIC_CONTENT_AUTOPUBLISH = "1";
  try {
    const next = await batch(clinic.slug, NEXT_MONTH);
    assert.equal(next.holdReason, null, JSON.stringify(next));
  } finally {
    process.env.CLINIC_CONTENT_AUTOPUBLISH = "";
  }
  const all = (await views(clinic.slug)).views;
  assert.equal(all.filter((view) => view.batch_month === NEXT_MONTH).length, 8);
  assert.equal(all.filter((view) => view.batch_month === MONTH).length, 8);
  const topics = await sql(`select topic from public.content_items where brand_slug = $1 and status <> 'cancelled'`, [clinic.slug]);
  assert.equal(new Set(topics.map((row) => row.topic)).size, 16, "같은 주제를 다시 쓰지 않는다");
  const [nextMonth, previous] = await monthly(clinic.slug, new Date(THIRD_PUBLISHED));
  assert.equal(nextMonth.runsUsed, 1);
  assert.equal(nextMonth.partial, true);
  assert.equal(previous.runsUsed, 2);
});

test("login route locks after ten failures through the real RPC, and the right password then gets 429", async () => {
  const email = "flow-lock-login@clinic.example";
  await signup("잠금내과의원", email);
  const attempt = (password: string) =>
    callRoute({ route: "auth/login", method: "POST", body: { email, password }, headers: { "x-forwarded-for": "198.51.100.77" } });
  for (let i = 0; i < 10; i++) assert.equal((await attempt("wrong-password")).status, 401);
  const locked = await attempt("correct-horse-1");
  assert.equal(locked.status, 429, JSON.stringify(locked));
  assert.match(String(locked.body), /15분/);
  const stored = await sql(`select count(*)::int as n from public.auth_attempts where kind = 'login'`);
  assert.equal(stored[0].n, 20, "시도마다 IP·계정 두 행");
});

test("operator cannot edit or regenerate a monthly article: only cancel or re-judge", async () => {
  const clinic = await onboardToReview("수정내과의원", "flow-lock@clinic.example");
  assert.equal((await approve(clinic)).status, 200);
  await goLive(clinic.slug, "run-lock-1", FIRST_PUBLISHED, "수정내과의원");
  process.env.CLINIC_CONTENT_AUTOPUBLISH = "1";
  try {
    assert.equal((await batch(clinic.slug, MONTH)).visible, true);
  } finally {
    process.env.CLINIC_CONTENT_AUTOPUBLISH = "";
  }
  const { signSession, SESSION_COOKIE } = await import("../lib/auth");
  const [op] = await sql(`select id from public.accounts where email = 'ops@clinic.test'`);
  const token = await signSession({ sub: String(op.id), email: "ops@clinic.test", brand: null, admin: true, brands: [] });
  const admin = `${SESSION_COOKIE}=${token}`;
  const [first, second] = await sql(
    `select id, version from public.content_items where brand_slug = $1 and status = 'review' order by created_at, id`,
    [clinic.slug],
  );
  const contentRoute = "brands/[brand]/content";
  const generateRoute = "brands/[brand]/content/[id]/generate";
  const rejudgeRoute = "brands/[brand]/content/[id]/rejudge";
  const params = { brand: clinic.slug, id: String(first.id) };

  // 직접 수정과 재생성은 막는다. 돈이 나가기 전에, 한국어 사유와 함께.
  const before = fake.calls.draft;
  const edit = await route(contentRoute, admin, { brand: clinic.slug }, { id: first.id, version: first.version, title: "고친 제목" }, "PATCH");
  assert.equal(edit.status, 409, JSON.stringify(edit));
  assert.equal((edit.body as { error: string }).error, "batch_content_locked");
  assert.match((edit.body as { message: string }).message, /다시 판정/);
  const generate = await route(generateRoute, admin, params, { version: first.version });
  assert.equal(generate.status, 409, JSON.stringify(generate));
  assert.equal((generate.body as { error: string }).error, "batch_content_locked");
  assert.equal(fake.calls.draft, before, "재생성 유료 호출이 없다");
  const toDraft = await route(contentRoute, admin, { brand: clinic.slug }, { id: first.id, version: first.version, status: "drafting" }, "PATCH");
  assert.equal(toDraft.status, 409, "상태도 취소만 된다");

  // 고객은 다시 판정을 부를 수 없다.
  assert.equal((await route(rejudgeRoute, clinic.cookie, params, { version: first.version })).status, 403);

  // 판정이 맞는 글은 돈을 쓰지 않는다.
  const judges = fake.calls.judge;
  const already = await route(rejudgeRoute, admin, params, { version: first.version });
  assert.equal(already.status, 200, JSON.stringify(already));
  assert.equal((already.body as { passed: boolean }).passed, true);
  assert.equal(fake.calls.judge, judges);

  // DB 에서 직접 고쳐 표시가 어긋난 글: 숨겨지고, 탈락하면 그대로, 통과하면 다시 보인다.
  await sql(`update public.content_items set body_markdown = body_markdown || '\n\n덧붙인 문장입니다.', version = version + 1 where id = $1`, [first.id]);
  const shown = async () => (await views(clinic.slug)).views.some((view) => view.id === first.id);
  assert.equal(await shown(), false);
  const version = Number((await sql(`select version from public.content_items where id = $1`, [first.id]))[0].version);
  const stale = await route(rejudgeRoute, admin, params, { version: version - 1 });
  assert.equal(stale.status, 409);

  control.rejectJudges = 2;
  const rejected = await route(rejudgeRoute, admin, params, { version });
  control.rejectJudges = 0;
  assert.equal(rejected.status, 200, JSON.stringify(rejected));
  assert.equal((rejected.body as { passed: boolean }).passed, false);
  assert.ok((rejected.body as { failures: unknown[] }).failures.length > 0);
  assert.equal(await shown(), false, "탈락한 글은 계속 숨긴다");

  const spentBefore = (await sql(`select coalesce(sum(cost_usd), 0)::float as n from public.spend_ledger where brand_slug = $1 and stage = 'rejudge'`, [clinic.slug]))[0].n;
  assert.ok(Number(spentBefore) > 0, "판정 비용을 원장에 남긴다");
  const passed = await route(rejudgeRoute, admin, params, { version });
  assert.equal(passed.status, 200, JSON.stringify(passed));
  assert.equal((passed.body as { passed: boolean }).passed, true, JSON.stringify(passed.body));
  assert.equal(await shown(), true, "통과하면 다시 보인다");

  // 취소는 된다.
  const cancel = await route(contentRoute, admin, { brand: clinic.slug }, { id: second.id, version: second.version, status: "cancelled" }, "PATCH");
  assert.equal(cancel.status, 200, JSON.stringify(cancel));
});

test("a rejected article is cancelled and replaced on real triggers, and stays invisible", async () => {
  const clinic = await onboardToReview("교체의원", "flow-r@clinic.example");
  assert.equal((await approve(clinic)).status, 200);
  await goLive(clinic.slug, "run-r-1", FIRST_PUBLISHED, "교체의원");
  control.rejectJudges = 3; // 첫 글이 자동 수정 2회까지 모두 걸린다
  process.env.CLINIC_CONTENT_AUTOPUBLISH = "1";
  try {
    // 판정 거절이 호출 순서로 정해지는 대역이라 한 편씩 돌린다(동시 생성은 다른 시험이 기본값으로 돈다).
    const result = await batch(clinic.slug, MONTH, 1);
    assert.equal(result.holdReason, null, JSON.stringify(result));
    assert.ok(result.replaced >= 1, JSON.stringify(result));
  } finally {
    process.env.CLINIC_CONTENT_AUTOPUBLISH = "";
    control.rejectJudges = 0;
  }
  const rows = await sql(`select id, status from public.content_items where brand_slug = $1`, [clinic.slug]);
  const cancelled = rows.filter((row) => row.status === "cancelled").map((row) => row.id);
  assert.equal(cancelled.length, 1);
  const visible = (await views(clinic.slug)).views;
  assert.equal(visible.length, 8);
  assert.ok(!visible.some((view) => cancelled.includes(view.id)));
});

test("held run is invisible to the customer until it is published", async () => {
  const clinic = await onboardToReview("보류의원", "flow-h@clinic.example");
  assert.equal((await approve(clinic)).status, 200);
  // 공개 게이트에 걸린 run: DB 에는 발행 기록이 없고 일꾼 로컬에만 있다. 있더라도 published 가 아니면 보이면 안 된다.
  await publishRun(clinic.slug, "run-h-1", FIRST_PUBLISHED, "보류의원", "failed");
  await sql(`update public.brand_onboarding set status = 'held', version = version + 1 where brand_slug = $1`, [clinic.slug]);
  const { listPublishedRuns } = await import("../lib/runs");
  assert.deepEqual(await listPublishedRuns(clinic.slug), []);
  assert.equal((await monthly(clinic.slug, ASOF))[0].notMeasured, true);
  const customerHold = await route("admin/clinics/[brand]/hold", clinic.cookie, { brand: clinic.slug }, { action: "publish" });
  assert.equal(customerHold.status, 403, "고객은 보류를 풀 수 없다");

  const { signSession } = await import("../lib/auth");
  const admin = (await sql(`select id, email from public.accounts where is_admin limit 1`))[0];
  const cookie = `geo_session=${await signSession({ sub: String(admin.id), email: String(admin.email), brand: null, admin: true, brands: [] })}`;
  const released = await route("admin/clinics/[brand]/hold", cookie, { brand: clinic.slug }, { action: "publish" });
  assert.equal(released.status, 200, JSON.stringify(released));
  assert.equal((await sql(`select kind, status from public.ops_requests where brand_slug = $1 and kind = 'release_hold'`, [clinic.slug]))[0].status, "pending");

  // 일꾼의 발행
  await sql(`delete from public.run_metrics where run_id = 'run-h-1'`);
  await sql(`delete from public.audit_runs where run_id = 'run-h-1'`);
  await goLive(clinic.slug, "run-h-1", FIRST_PUBLISHED, "보류의원");
  assert.equal((await listPublishedRuns(clinic.slug)).length, 1);
  assert.equal((await monthly(clinic.slug, ASOF))[0].notMeasured, false);
});

test("one clinic's account cannot read or change another clinic", async () => {
  const a = await onboardToReview("갑의원", "flow-iso-a@clinic.example");
  const b = await onboardToReview("을의원", "flow-iso-b@clinic.example");
  assert.equal((await approve(b)).status, 200);
  await goLive(b.slug, "run-iso-b", FIRST_PUBLISHED, "을의원");
  process.env.CLINIC_CONTENT_AUTOPUBLISH = "1";
  try {
    assert.equal((await batch(b.slug, MONTH)).holdReason, null);
  } finally {
    process.env.CLINIC_CONTENT_AUTOPUBLISH = "";
  }
  const item = (await views(b.slug)).views[0];
  const version = Number((await sql(`select version from public.brand_onboarding where brand_slug = $1`, [a.slug]))[0].version);
  const denied: Array<[string, Record<string, string>, unknown, string]> = [
    ["brands/[brand]/onboarding/submit", { brand: b.slug }, { version: 1, answers: ANSWERS }, "POST"],
    ["brands/[brand]/onboarding/prompts-approve", { brand: b.slug }, { version: 1 }, "POST"],
    ["brands/[brand]/prompts/review", { brand: b.slug }, { prompt_id: "x", prompt_text: "남의 질문을 고치려는 문장입니다" }, "PATCH"],
    ["brands/[brand]/prompts", { brand: b.slug }, undefined, "GET"],
    ["brands/[brand]/site-fixes", { brand: b.slug }, { issueKey: "k", status: "done" }, "POST"],
    ["brands/[brand]/inquiries", { brand: b.slug }, { masked: ["x"], consent: true, consentVersion: "v" }, "POST"],
    ["brands/[brand]/content/[id]/confirm", { brand: b.slug, id: item.id }, {}, "POST"],
    ["brands/[brand]/content/[id]/published-url", { brand: b.slug, id: item.id }, { url: "https://blog.naver.com/x/1" }, "POST"],
  ];
  for (const [name, params, body, method] of denied) {
    assert.equal((await route(name, a.cookie, params, body, method)).status, 403, name);
  }
  assert.equal((await route("brands/[brand]/onboarding/prompts-approve", "", { brand: b.slug }, { version })).status, 401);
  // 내 병원 경로에 남의 글 id
  assert.equal((await route("brands/[brand]/content/[id]/confirm", a.cookie, { brand: a.slug, id: item.id }, { hash: "0".repeat(64) })).status, 404);
  assert.equal((await route("brands/[brand]/content/[id]/published-url", a.cookie, { brand: a.slug, id: item.id }, { url: "https://blog.naver.com/x/1" })).status, 404);
  assert.equal((await views(a.slug)).views.length, 0);
  assert.equal((await sql(`select count(*)::int as n from public.content_confirmations where content_item_id = $1`, [item.id]))[0].n, 0);
});

test("the whole file used no real network and no subprocess", () => {
  assert.deepEqual(violations, []);
  assert.ok(fake.calls.draft > 0);
  assert.ok(fake.calls.judge > 0);
  assert.equal(fake.calls.other, 0);
  assert.ok(fake.calls.plan > 0);
});
