import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type { PGlite } from "@electric-sql/pglite";
import { renderToStaticMarkup } from "react-dom/server";
import * as React from "react";
import { canUseBrandCapability } from "../lib/access";
import type { Session } from "../lib/auth";
import {
  completeBatchContentItem,
  createBatchContentItem,
  getContentItem,
  revealContentBatch,
} from "../lib/content";
import { markCustomerApproved, usesLegacyApproval } from "../lib/content/approval";
import {
  isContentVisibleToCustomer,
  type ClinicImagePrompt,
  type ContentItem,
} from "../lib/content/contracts";
import {
  contentHash,
  handleConfirm,
  handlePublishedUrl,
  isConfirmed,
  loadClinicContentCount,
  loadClinicContentViews,
  clinicPrefixesFrom,
  validatePublishedUrl,
  type ContentConfirmDeps,
} from "../lib/clinic/content-confirm";
import {
  imagePromptCopyText,
  imageSlotCount,
  isContentDestination,
  isShortDestination,
  markdownToHtml,
  markdownToNaverHtml,
  markdownToNaverText,
  markdownToPlainText,
  shortPostParts,
  shortPostText,
  stripLeadingTitle,
  withPreviewImageSlots,
  tablesToLists,
  withImagePlaceholders,
} from "../lib/clinic/content-copy";
import { ClinicContentList, type ClinicContentView } from "../components/clinic/ClinicContentList";
import { ContentDestinationPreview } from "../components/clinic/ContentDestinationPreview";
import { createMigratedDb, supabaseOver } from "./fixtures/pglite-db";

// 앱은 자동 JSX 런타임을 쓰지만 tsx 시험 실행기는 클래식 런타임이라 React 를 전역으로 둔다.
(globalThis as typeof globalThis & { React: typeof React }).React = React;
const { createElement } = React;

const BRAND = "c_confirm1";
const OTHER = "c_confirm2";
const ACTOR = "33333333-3333-4333-8333-333333333333";
const OWNER = "44444444-4444-4444-8444-444444444444";
const OWNER2 = "55555555-5555-4555-8555-555555555555";
const HASH = "b".repeat(64);
const COUNT_AT = new Date("2026-11-05T03:00:00.000Z");
const USAGE = { provider: "anthropic" as const, model: "m", input_tokens: 1, output_tokens: 2, cost_usd: 0.01 };
const IMAGES: ClinicImagePrompt[] = [{ slot: "hero", caption: "청진기", prompt: "p1", avoid: "a1" }];
let db: PGlite;

const session = (sub: string, brand: string, admin = false): Session => ({
  sub,
  email: `${sub}@example.com`,
  brand: admin ? null : brand,
  admin,
  brands: [],
});

function deps(who: Session | null, domains: string[] = ["clinic.example"]): ContentConfirmDeps {
  return {
    authorize: async (brand, capability) => {
      if (!who) return { ok: false, status: 401 };
      if (!canUseBrandCapability(who, brand, capability)) return { ok: false, status: 403 };
      return { ok: true, session: who };
    },
    client: () => supabaseOver(db),
    clinicDomains: async () => domains,
  };
}

const put = (body: unknown) =>
  new Request("http://localhost/api", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

async function makeVisibleBatch(brand: string, month: string, owner = 8): Promise<ContentItem[]> {
  const out: ContentItem[] = [];
  for (let i = 0; i < owner; i += 1) {
    const { item } = await createBatchContentItem(brand, ACTOR, {
      title: `제목 ${i}`,
      topic: `질문 ${i}`,
      content_type: "guide",
      length: "medium",
      goal: "목표",
      target_axis: "",
      content_kind: i < 5 ? "gap" : "strength",
      rationale: "AI 답변 12회 중 우리 병원 언급 1회",
      batch_month: month,
      batch_slate_id: `s${i}`,
    }, supabaseOver(db));
    const { rows } = await db.query<{ id: string }>(
      `insert into public.content_generation_runs
         (brand_slug, content_item_id, request_version, operation, status, provider, model, prompt_version, prompt_sha256, knowledge_sha256, requested_by)
       values ($1, $2, $3, 'generate', 'running', 'anthropic', 'm', 'v', $5, $5, $4) returning id`,
      [brand, item.id, item.version, ACTOR, HASH],
    );
    out.push(await completeBatchContentItem({
      brand, actorId: ACTOR, id: item.id, expectedVersion: item.version, runId: rows[0].id,
      draft: { title: `통과 ${i}`, summary: "요약", body_markdown: `본문 ${i}\n\n〔이미지: 청진기〕` },
      imagePrompts: IMAGES, usage: USAGE, outputHash: HASH,
    }, supabaseOver(db)));
  }
  await revealContentBatch(brand, month, supabaseOver(db));
  return out;
}

let visible: ContentItem[] = [];
let otherVisible: ContentItem[] = [];
let held: ContentItem[] = [];

before(async () => {
  db = await createMigratedDb();
  for (const [slug, name] of [[BRAND, "시험의원"], [OTHER, "다른의원"], ["c_confirm3", "보류의원"]]) {
    await db.query(`insert into public.brands (slug, name) values ($1, $2)`, [slug, name]);
  }
  for (const [id, email] of [[ACTOR, "op@example.com"], [OWNER, "o1@example.com"], [OWNER2, "o2@example.com"]]) {
    await db.query(`insert into public.accounts (id, email, password_hash) values ($1, $2, 'x')`, [id, email]);
  }
  visible = await makeVisibleBatch(BRAND, "2026-11");
  otherVisible = await makeVisibleBatch(OTHER, "2026-11");
  // 보류: 8편이 만들어졌지만 공개되지 않은 달
  const heldItems: ContentItem[] = [];
  for (let i = 0; i < 3; i += 1) {
    const { item } = await createBatchContentItem("c_confirm3", ACTOR, {
      title: `보류 ${i}`, topic: `t${i}`, content_type: "guide", length: "medium", goal: "g", target_axis: "",
      content_kind: "gap", rationale: "r", batch_month: "2026-11", batch_slate_id: `h${i}`,
    }, supabaseOver(db));
    heldItems.push(item);
  }
  held = heldItems;
});

after(() => db.close());

const baseItem = (over: Partial<ContentItem> = {}): ContentItem =>
  ({
    id: "11111111-1111-4111-8111-111111111111",
    brand_slug: BRAND,
    title: "t",
    summary: "s",
    body_markdown: "b",
    image_prompts: IMAGES,
    ...over,
  }) as ContentItem;

// ---- 순수 로직 ----

test("contentHash covers title, summary, body and image prompts only", () => {
  const a = contentHash(baseItem());
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(contentHash(baseItem({ meta_title: "x", slug: "y", version: 9 })), a);
  assert.notEqual(contentHash(baseItem({ title: "t2" })), a);
  assert.notEqual(contentHash(baseItem({ summary: "s2" })), a);
  assert.notEqual(contentHash(baseItem({ body_markdown: "b2" })), a);
  assert.notEqual(contentHash(baseItem({ image_prompts: [{ ...IMAGES[0], avoid: "다름" }] })), a);
  // 키 순서가 달라도 같은 값
  const reordered = [{ avoid: "a1", prompt: "p1", caption: "청진기", slot: "hero" }] as ClinicImagePrompt[];
  assert.equal(contentHash(baseItem({ image_prompts: reordered })), a);
  assert.equal(contentHash(baseItem({ image_prompts: null })), contentHash(baseItem({ image_prompts: [] })));
});

test("copy is locked until confirmed", () => {
  const item = baseItem();
  assert.equal(isConfirmed(item, null), false);
  assert.equal(isConfirmed(item, { content_item_id: item.id, content_hash: contentHash(item), confirmed_at: "2026-11-01T00:00:00Z" }), true);

  const view = (confirmed: boolean): ClinicContentView => ({
    id: item.id, title: "제목", summary: "요약", body_markdown: "본문", image_prompts: IMAGES,
    content_kind: "gap", rationale: "AI 답변 12회 중 1회", published_url: null, batch_month: "2026-11",
    hash: contentHash(item), confirmed, confirmedAt: confirmed ? "2026-11-02T00:00:00Z" : null,
  });
  const locked = renderToStaticMarkup(createElement(ClinicContentList, { brand: BRAND, items: [view(false)], readOnly: false }));
  const unlocked = renderToStaticMarkup(createElement(ClinicContentList, { brand: BRAND, items: [view(true)], readOnly: false }));
  const disabledCopy = (html: string) => (html.match(/<button[^>]*data-copy[^>]*>/g) ?? []).filter((tag) => /\sdisabled(=|\s|>)/.test(tag)).length;
  const allCopy = (html: string) => (html.match(/<button[^>]*data-copy[^>]*>/g) ?? []).length;
  assert.ok(allCopy(locked) >= 3); // 기본 목적지(네이버 블로그): 제목, 본문, 이미지 1개
  assert.equal(disabledCopy(locked), allCopy(locked));
  assert.equal(disabledCopy(unlocked), 0);
  assert.ok(locked.includes("부족한 주제"));
  assert.ok(locked.includes("AI 답변 12회 중 1회"));
});

test("regenerated or edited content voids confirmation", () => {
  const item = baseItem();
  const latest = { content_item_id: item.id, content_hash: contentHash(item), confirmed_at: "2026-11-01T00:00:00Z" };
  assert.equal(isConfirmed(item, latest), true);
  assert.equal(isConfirmed(baseItem({ body_markdown: "고친 글" }), latest), false);
  assert.equal(isConfirmed(baseItem({ image_prompts: [] }), latest), false);
  assert.equal(isConfirmed(baseItem({ id: "22222222-2222-4222-8222-222222222222" }), latest), false);
});

test("non-http published url rejected", () => {
  for (const bad of ["javascript:alert(1)", "ftp://clinic.example/a", "data:text/html,x", "//clinic.example/a", "notaurl", "", "https://user:pw@clinic.example/a", `https://clinic.example/${"a".repeat(2100)}`]) {
    assert.equal(validatePublishedUrl(bad, ["clinic.example"]).ok, false, bad.slice(0, 40));
  }
  assert.equal(validatePublishedUrl("https://clinic.example/a", ["clinic.example"]).ok, true);
  assert.equal(validatePublishedUrl("http://clinic.example/a", ["clinic.example"]).ok, true);
});

test("published url on other domain warns but saves", () => {
  const same = validatePublishedUrl("https://www.clinic.example/blog/1", ["clinic.example"]);
  assert.deepEqual([same.ok, same.warning], [true, undefined]);
  const other = validatePublishedUrl("https://blog.naver.com/x/1", ["clinic.example"]);
  assert.equal(other.ok, true);
  assert.ok(other.warning);
  assert.equal(validatePublishedUrl("https://evilclinic.example/a", ["clinic.example"]).warning !== undefined, true);
  assert.equal(validatePublishedUrl("https://blog.naver.com/x/1", []).warning, undefined);
});

test("a blog-only clinic: its own blog is not warned, someone else's on the same host is", () => {
  const prefixes = ["blog.naver.com/clinic"];
  assert.equal(validatePublishedUrl("https://blog.naver.com/clinic/123", [], prefixes).warning, undefined);
  assert.equal(validatePublishedUrl("https://m.blog.naver.com/clinic/123", [], prefixes).warning, undefined);
  assert.notEqual(validatePublishedUrl("https://blog.naver.com/other/123", [], prefixes).warning, undefined);
  // 공유 호스트 자체는 소유 근거가 아니다. brand_url 이 블로그여도 도메인으로 통과시키지 않는다.
  assert.notEqual(validatePublishedUrl("https://blog.naver.com/other/123", ["blog.naver.com"], prefixes).warning, undefined);
  assert.equal(validatePublishedUrl("https://clinic.example/a", ["clinic.example"], prefixes).warning, undefined);
  assert.equal(validatePublishedUrl("https://blog.naver.com/clinic/1", ["clinic.example"], prefixes).warning, undefined);
  assert.deepEqual(clinicPrefixesFrom("https://blog.naver.com/clinic", ["blog.naver.com/extra"]).sort(), ["blog.naver.com/clinic", "blog.naver.com/extra"]);
  assert.deepEqual(clinicPrefixesFrom("https://clinic.example/", []), []);
});

test("copy conversions are safe and keep image slots", () => {
  const md = "# 제목\n\n본문 **굵게** <script>alert(1)</script> [링크](javascript:alert(1)) [정상](https://a.example/x?a=1&b=2)\n\n- 하나\n- 둘\n\n〔이미지: 청진기〕\n\n![캡션](https://img.example/a.png)";
  assert.equal(withImagePlaceholders(md).match(/\[이미지 자리: \d\]/g)?.join(","), "[이미지 자리: 1],[이미지 자리: 2]");
  const html = markdownToHtml(md);
  assert.ok(!html.includes("<script"));
  assert.ok(!html.includes("javascript:alert(1)\""));
  assert.ok(!/href="javascript/.test(html));
  assert.ok(html.includes('href="https://a.example/x?a=1&amp;b=2"'));
  assert.ok(html.includes('rel="noopener noreferrer"'));
  assert.ok(html.includes("<strong>굵게</strong>"));
  assert.ok(html.includes("<li>하나</li>"));
  assert.ok(html.includes("[이미지 자리: 1]"));
  const text = markdownToPlainText(md);
  assert.ok(!text.includes("**") && !text.startsWith("#"));
  assert.ok(text.includes("• 하나"));
  assert.ok(text.includes("[이미지 자리: 2]"));
  assert.equal(imagePromptCopyText({ prompt: "P", avoid: "A" }), "P\n\n피해야 할 것: A");
  assert.equal(imagePromptCopyText({ prompt: "P", avoid: "" }), "P");
});

// ---- 확인 기록 ----

test("confirmation records account, time, hash", async () => {
  const item = visible[0];
  const fresh = await getContentItem(BRAND, item.id, supabaseOver(db));
  const res = await handleConfirm(put({ hash: contentHash(fresh) }), { brand: BRAND, id: item.id }, deps(session(OWNER, BRAND)));
  assert.equal(res.status, 200);
  const { rows } = await db.query<{ account_id: string; content_hash: string; confirmed_at: string }>(
    `select account_id, content_hash, confirmed_at from public.content_confirmations where content_item_id = $1`, [item.id],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].account_id, OWNER);
  assert.equal(rows[0].content_hash, contentHash(fresh));
  assert.ok(rows[0].confirmed_at);
});

test("confirming twice is idempotent", async () => {
  const item = visible[1];
  const fresh = await getContentItem(BRAND, item.id, supabaseOver(db));
  const body = { hash: contentHash(fresh) };
  assert.equal((await handleConfirm(put(body), { brand: BRAND, id: item.id }, deps(session(OWNER, BRAND)))).status, 200);
  assert.equal((await handleConfirm(put(body), { brand: BRAND, id: item.id }, deps(session(OWNER, BRAND)))).status, 200);
  const { rows } = await db.query(`select 1 from public.content_confirmations where content_item_id = $1`, [item.id]);
  assert.equal(rows.length, 1);
});

test("the server hash is stored, a stale client hash is refused with 409", async () => {
  const item = visible[2];
  const res = await handleConfirm(put({ hash: "f".repeat(64) }), { brand: BRAND, id: item.id }, deps(session(OWNER, BRAND)));
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, "stale_content");
  const { rows } = await db.query(`select 1 from public.content_confirmations where content_item_id = $1`, [item.id]);
  assert.equal(rows.length, 0);
  // 화면에 보인 글의 해시 없이는 확인을 남기지 않는다. 무엇을 보고 확인했는지가 이 기록의 전부다.
  assert.equal((await handleConfirm(put({}), { brand: BRAND, id: item.id }, deps(session(OWNER, BRAND)))).status, 400);
  const none = await db.query(`select 1 from public.content_confirmations where content_item_id = $1`, [item.id]);
  assert.equal(none.rows.length, 0);
});

test("an edit voids an earlier confirmation; the latest record wins", async () => {
  const item = visible[3];
  await handleConfirm(put({ hash: contentHash(await getContentItem(BRAND, item.id, supabaseOver(db))) }), { brand: BRAND, id: item.id }, deps(session(OWNER, BRAND)));
  const latestOf = async () => {
    const { rows } = await db.query<{ content_item_id: string; content_hash: string; confirmed_at: string }>(
      `select content_item_id, content_hash, confirmed_at from public.content_confirmations where content_item_id = $1 order by confirmed_at desc limit 1`, [item.id],
    );
    return rows[0] ?? null;
  };
  let current = await getContentItem(BRAND, item.id, supabaseOver(db));
  assert.equal(isConfirmed(current, await latestOf()), true);
  await db.query(`update public.content_items set body_markdown = '다시 쓴 글', qa_passed_version = version + 1, version = version + 1 where id = $1`, [item.id]);
  current = await getContentItem(BRAND, item.id, supabaseOver(db));
  assert.equal(isConfirmed(current, await latestOf()), false);
});

test("home count only counts the current month's articles", async () => {
  const brand = "c_confirmm";
  await db.query(`insert into public.brands (slug, name) values ($1, '달병원') on conflict do nothing`, [brand]);
  const client = supabaseOver(db);
  const make = async (month: string) => {
    const { item } = await createBatchContentItem(brand, ACTOR, {
      title: `제목 ${month}`, topic: `질문 ${month}`, content_type: "guide", length: "medium", goal: "목표",
      target_axis: "", content_kind: "gap", rationale: "r", batch_month: month, batch_slate_id: `s${month}`,
    }, client);
    await db.query(
      `update public.content_items set body_markdown = '본문', status = 'review', visible_at = now(), qa_passed_version = version + 1, version = version + 1 where id = $1`,
      [item.id],
    );
  };
  await make("2026-10");
  await make("2026-11");
  // 11월 5일 KST
  assert.equal(await loadClinicContentCount(brand, client, new Date("2026-11-05T03:00:00.000Z")), 1);
  // 10월 31일 15:00Z 는 이미 11월 1일 KST 다
  assert.equal(await loadClinicContentCount(brand, client, new Date("2026-10-31T15:00:00.000Z")), 1);
  assert.equal(await loadClinicContentCount(brand, client, new Date("2026-12-01T03:00:00.000Z")), 0, "새 달이 시작되면 지난달 글은 할 일이 아니다");
});

test("held batch hidden from customer", async () => {
  for (const item of held) {
    const res = await handleConfirm(put({ hash: "0".repeat(64) }), { brand: "c_confirm3", id: item.id }, deps(session(OWNER, "c_confirm3")));
    assert.equal(res.status, 404);
    const url = await handlePublishedUrl(put({ url: "https://clinic.example/a" }), { brand: "c_confirm3", id: item.id }, deps(session(OWNER, "c_confirm3")));
    assert.equal(url.status, 404);
  }
  assert.equal(await loadClinicContentCount("c_confirm3", supabaseOver(db), COUNT_AT), 0);
});

test("other clinic cannot confirm", async () => {
  const mine = visible[4];
  const theirs = otherVisible[0];
  // 다른 병원 계정이 우리 병원 경로로
  assert.equal((await handleConfirm(put({}), { brand: BRAND, id: mine.id }, deps(session(OWNER2, OTHER)))).status, 403);
  // 우리 병원 경로에 다른 병원 글 id
  assert.equal((await handleConfirm(put({ hash: "0".repeat(64) }), { brand: BRAND, id: theirs.id }, deps(session(OWNER, BRAND)))).status, 404);
  // 로그인 없음
  assert.equal((await handleConfirm(put({}), { brand: BRAND, id: mine.id }, deps(null))).status, 401);
  // 운영자는 병원 대신 확인하지 않는다
  assert.equal((await handleConfirm(put({}), { brand: BRAND, id: mine.id }, deps(session(OWNER, BRAND, true)))).status, 403);
  const { rows } = await db.query(`select 1 from public.content_confirmations where content_item_id in ($1, $2)`, [mine.id, theirs.id]);
  assert.equal(rows.length, 0);
});

// ---- 게시 주소 ----

test("saving a published url keeps the item visible and the QA mark", async () => {
  const item = visible[5];
  const before = await getContentItem(BRAND, item.id, supabaseOver(db));
  const res = await handlePublishedUrl(put({ url: "https://blog.naver.com/clinic/1" }), { brand: BRAND, id: item.id }, deps(session(OWNER, BRAND)));
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.ok(json.warning); // 다른 도메인이지만 저장된다
  const after = await getContentItem(BRAND, item.id, supabaseOver(db));
  assert.equal(after.published_url, "https://blog.naver.com/clinic/1");
  assert.equal(after.version, before.version + 1);
  assert.equal(after.qa_passed_version, after.version);
  assert.equal(isContentVisibleToCustomer(after), true);
  assert.equal(contentHash(after), contentHash(before)); // 확인 기록에 영향 없음
  assert.equal(after.status, before.status);
});

test("published url can be cleared and invalid input is refused without writing", async () => {
  const item = visible[6];
  assert.equal((await handlePublishedUrl(put({ url: "javascript:alert(1)" }), { brand: BRAND, id: item.id }, deps(session(OWNER, BRAND)))).status, 400);
  assert.equal((await getContentItem(BRAND, item.id, supabaseOver(db))).published_url, null);
  await handlePublishedUrl(put({ url: "https://clinic.example/p" }), { brand: BRAND, id: item.id }, deps(session(OWNER, BRAND)));
  assert.equal((await handlePublishedUrl(put({ url: null }), { brand: BRAND, id: item.id }, deps(session(OWNER, BRAND)))).status, 200);
  const cleared = await getContentItem(BRAND, item.id, supabaseOver(db));
  assert.equal(cleared.published_url, null);
  assert.equal(isContentVisibleToCustomer(cleared), true);
});

test("other clinic cannot set a published url", async () => {
  const mine = visible[7];
  assert.equal((await handlePublishedUrl(put({ url: "https://clinic.example/x" }), { brand: BRAND, id: mine.id }, deps(session(OWNER2, OTHER)))).status, 403);
  assert.equal((await handlePublishedUrl(put({ url: "https://clinic.example/x" }), { brand: BRAND, id: otherVisible[0].id }, deps(session(OWNER, BRAND)))).status, 404);
});

// ---- 홈 집계 ----

test("home counts visible items without a published url", async () => {
  // visible[5] 는 주소 저장됨, 나머지 7편은 없음(visible[6] 은 지움)
  assert.equal(await loadClinicContentCount(BRAND, supabaseOver(db), COUNT_AT), 7);
  assert.equal(await loadClinicContentCount(OTHER, supabaseOver(db), COUNT_AT), 8);
});

// ---- 옛 승인 경로 ----

test("the old approval write without a version bump is what the trigger rejects", async () => {
  await assert.rejects(
    db.query(`update public.content_items set approval_mode = 'explicit' where id = $1`, [otherVisible[1].id]),
    /content_version_must_increment_by_one/,
  );
});

test("monthly items stay out of the legacy approval flow", () => {
  assert.equal(usesLegacyApproval({ batch_month: "2026-11" }), false);
  assert.equal(usesLegacyApproval({ batch_month: null }), true);
  assert.equal(usesLegacyApproval({ batch_month: undefined }), true);
});

test("explicit approval mark now succeeds against the version trigger", async () => {
  const { rows } = await db.query<{ id: string; version: number }>(
    `select id, version from public.content_items where brand_slug = $1 and batch_slate_id = 's0' and batch_month = '2026-11'`, [OTHER],
  );
  // 옛 흐름: 상태 전이로 version 이 오른 뒤 표시를 남긴다 — 직전 version 을 넘긴다.
  const current = rows[0];
  await markCustomerApproved(OTHER, current.id, current.version, supabaseOver(db));
  const after = await db.query<{ approval_mode: string | null; customer_approved_at: string | null; version: number }>(
    `select approval_mode, customer_approved_at, version from public.content_items where id = $1`, [current.id],
  );
  assert.equal(after.rows[0].approval_mode, "explicit");
  assert.ok(after.rows[0].customer_approved_at);
  assert.equal(after.rows[0].version, current.version + 1);
});

test("customers can confirm and report urls for their own clinic only; old workspace writes stay admin-only", () => {
  const owner = session(OWNER, BRAND);
  assert.equal(canUseBrandCapability(owner, BRAND, "content:confirm"), true);
  assert.equal(canUseBrandCapability(owner, BRAND, "content:report-url"), true);
  assert.equal(canUseBrandCapability(owner, OTHER, "content:confirm"), false);
  assert.equal(canUseBrandCapability(owner, BRAND, "content:write"), false);
});

test("clinic view lists visible monthly items in saved order with no operator or meta fields", async () => {
  const { views, unavailable } = await loadClinicContentViews(BRAND, supabaseOver(db));
  assert.equal(unavailable, false);
  assert.equal(views.length, 8);
  assert.deepEqual(views.map((v) => v.content_kind), ["gap", "gap", "gap", "gap", "gap", "strength", "strength", "strength"]);
  assert.deepEqual(views.map((v) => v.title), visible.map((_, i) => `통과 ${i}`));
  for (const view of views) {
    for (const key of ["meta_title", "meta_description", "slug", "goal", "topic", "version"]) assert.ok(!(key in view), key);
  }
  assert.equal(views.filter((v) => v.confirmed).length >= 1, true);
  assert.deepEqual((await loadClinicContentViews("c_confirm3", supabaseOver(db))).views, []);
});

const PASTE_BODY = "# 글 제목\n\n첫 문단입니다.\n\n## 소제목\n\n| 항목 | 우리 | 상대 |\n| --- | --- | --- |\n| 시간 | 평일 | 주말 |\n\n〔이미지: 청진기〕\n";

test("body copies drop the leading title but keep later headings", () => {
  assert.equal(stripLeadingTitle("# 제목\n\n본문"), "본문");
  assert.equal(stripLeadingTitle("본문\n\n# 뒤쪽 제목"), "본문\n\n# 뒤쪽 제목");
  assert.ok(!markdownToNaverText(PASTE_BODY).includes("글 제목"));
});

test("naver copy turns tables into lists and headings into bold, and stays escaped", () => {
  assert.match(tablesToLists(PASTE_BODY), /\*\*시간\*\*\n\n- 우리: 평일\n- 상대: 주말/);
  const html = markdownToNaverHtml(PASTE_BODY);
  assert.ok(!html.includes("<table"));
  assert.ok(!/<h[1-6]/.test(html));
  assert.ok(html.includes("<p><strong>소제목</strong></p>"));
  assert.ok(html.includes("<li>우리: 평일</li>"));
  assert.ok(html.includes("[이미지 자리: 1]"));
  assert.ok(!markdownToNaverHtml("| 가 | 나 |\n| --- | --- |\n| <script>x</script> | y |").includes("<script>"));
  assert.ok(!markdownToNaverText(PASTE_BODY).includes("|"));
});

test("image slots are counted for the paste reminder", () => {
  assert.equal(imageSlotCount(PASTE_BODY), 1);
  assert.equal(imageSlotCount("이미지 없음"), 0);
});

test("short posts reuse confirmed text and add only a link line", () => {
  const post = { title: "기침 안내", summary: "기침이 오래가면 확인이 필요합니다.", body_markdown: "# 기침 안내\n\n본문 첫 문단" };
  assert.equal(shortPostText(post, "https://a.example/1", "naver_place"), "기침 안내\n\n기침이 오래가면 확인이 필요합니다.\n\n자세한 내용: https://a.example/1");
  assert.equal(shortPostText(post, null, "kakao_channel"), "기침 안내\n\n기침이 오래가면 확인이 필요합니다.");
  assert.match(shortPostText(post, "https://a.example/1", "instagram"), /프로필 링크/);
  assert.ok(!shortPostText(post, "https://a.example/1", "instagram").includes("https://"));
  assert.match(shortPostText({ ...post, summary: "" }, null, "google_profile"), /본문 첫 문단/);
  assert.ok(!shortPostText({ ...post, summary: "", body_markdown: "# 기침 안내\n\n〔이미지: 컵〕\n\n본문" }, null, "google_profile").includes("이미지 자리"));
});

test("destination helpers separate full posts from short posts and reject unknown values", () => {
  assert.equal(isShortDestination("naver_blog"), false);
  assert.equal(isShortDestination("naver_place"), true);
  assert.equal(isContentDestination("website"), true);
  assert.equal(isContentDestination("evil"), false);
  assert.equal(isContentDestination(null), false);
});

test("preview image slots stay out of the copied html and escape captions", () => {
  const html = markdownToNaverHtml(PASTE_BODY);
  const preview = withPreviewImageSlots(html, ["<b>청진기</b>"]);
  assert.ok(html.includes("[이미지 자리: 1]"));
  assert.ok(!preview.includes("[이미지 자리: 1]"));
  assert.ok(preview.includes("data-image-slot"));
  assert.ok(preview.includes("&lt;b&gt;청진기"));
  assert.ok(!preview.includes("<b>청진기"));
});

function previewHtml(destination: string, url: string | null = null): string {
  const item = {
    id: "11111111-1111-4111-8111-111111111111", title: "기침 안내", summary: "요약 문장입니다.", body_markdown: PASTE_BODY,
    image_prompts: [], content_kind: null, rationale: null, published_url: url, batch_month: "2026-11", hash: HASH, confirmed: true, confirmedAt: null,
  };
  return renderToStaticMarkup(createElement(ContentDestinationPreview, { item, url, destination: destination as "naver_blog", clinicName: "시험의원" }));
}

test("each destination previews exactly what its copy button puts on the clipboard", () => {
  const naver = previewHtml("naver_blog");
  assert.ok(!naver.includes("<table"));
  assert.ok(naver.includes("우리: 평일"));
  const site = previewHtml("website");
  assert.ok(site.includes("<table"));
  assert.ok(site.includes("요약 문장입니다."));
  assert.ok(previewHtml("plain").includes("시간 | 평일 | 주말"));
  const parts = shortPostParts({ title: "기침 안내", summary: "요약 문장입니다.", body_markdown: PASTE_BODY }, "https://a.example/1", "naver_place");
  const place = previewHtml("naver_place", "https://a.example/1");
  for (const part of Object.values(parts)) assert.ok(place.includes(part));
  assert.ok(previewHtml("kakao_channel").includes("시험의원"));
  assert.match(previewHtml("instagram"), /프로필 링크/);
});

test("short previews still show the whole post so the clinic can read it before confirming", () => {
  for (const destination of ["naver_place", "google_profile", "kakao_channel", "instagram", "facebook_threads"]) {
    assert.ok(previewHtml(destination).includes("첫 문단입니다."), destination);
  }
});

test("director review notes come from the latest successful run and only for sentences still in the text", async () => {
  const target = visible[0];
  const notes = [
    { clause: "56-2-4", sentence: "본문 0", reason: "통증이 적다는 표현은 비교 우수성을 암시할 수 있습니다." },
    { clause: "56-2-8", sentence: "고쳐서 지워진 문장", reason: "근거 필요" },
  ];
  await db.query(
    `update public.content_generation_runs set qa_json = $1::jsonb where content_item_id = $2`,
    [JSON.stringify({ hard_failures: [], review_notes: notes }), target.id],
  );
  const { views } = await loadClinicContentViews(BRAND, supabaseOver(db));
  const flagged = views.find((view) => view.id === target.id)!;
  assert.deepEqual(flagged.reviewNotes, [notes[0]]);
  for (const view of views.filter((v) => v.id !== target.id)) assert.deepEqual(view.reviewNotes, []);

  // 화면: 표시 문장과 쉬운 말 사유, 확인 체크 문구가 바뀌고, 체크 전에는 복사가 잠긴다.
  const html = renderToStaticMarkup(createElement(ClinicContentList, { brand: BRAND, items: [{ ...flagged, confirmed: false }], readOnly: false }));
  assert.ok(html.includes("원장님 확인 필요"));
  assert.ok(html.includes("“본문 0”"));
  assert.ok(html.includes("다른 병원과 비교하는 것처럼 읽힐 수 있어요."));
  assert.ok(html.includes("표시된 문장까지 확인했습니다"));
  assert.ok(!html.includes("비교 우수성을 암시"), "판정기 원문 사유 대신 쉬운 말");
  const copies = html.match(/<button[^>]*data-copy[^>]*>/g) ?? [];
  assert.ok(copies.length > 0 && copies.every((tag) => /\sdisabled(=|\s|>)/.test(tag)));
  const clean = renderToStaticMarkup(createElement(ClinicContentList, { brand: BRAND, items: [{ ...flagged, reviewNotes: [] }], readOnly: false }));
  assert.ok(!clean.includes("data-review-notes"));
});
