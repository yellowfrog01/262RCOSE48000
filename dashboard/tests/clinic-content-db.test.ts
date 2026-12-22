import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type { PGlite } from "@electric-sql/pglite";
import {
  completeBatchContentItem,
  ContentVersionConflictError,
  createBatchContentItem,
  markBatchContentJudged,
  revealContentBatch,
} from "../lib/content";
import {
  isContentVisibleToCustomer,
  ContentItemSchema,
  type ContentItem,
} from "../lib/content/contracts";
import { createMigratedDb, supabaseOver } from "./fixtures/pglite-db";

const BRAND = "c_dbtest01";
const ACTOR = "22222222-2222-4222-8222-222222222222";
let db: PGlite;

const USAGE = { provider: "anthropic" as const, model: "m", input_tokens: 1, output_tokens: 2, cost_usd: 0.01 };
const HASH = "a".repeat(64);
const IMAGES = [{ slot: "hero" as const, caption: "청진기", prompt: "p", avoid: "a" }];

before(async () => {
  db = await createMigratedDb();
  await db.query(`insert into public.brands (slug, name) values ($1, '시험의원')`, [BRAND]);
  await db.query(`insert into public.accounts (id, email, password_hash) values ($1, 'op@example.com', 'x')`, [ACTOR]);
});

after(() => db.close());

async function createItem(month: string, slate: string): Promise<ContentItem> {
  const { item, created } = await createBatchContentItem(BRAND, ACTOR, {
    title: `제목 ${slate}`,
    topic: `질문 ${slate}`,
    content_type: "guide",
    length: "medium",
    goal: "목표",
    target_axis: "",
    content_kind: "gap",
    rationale: "AI 답변 12회 중 우리 병원 언급 1회",
    batch_month: month,
    batch_slate_id: slate,
  }, supabaseOver(db));
  assert.equal(created, true);
  return item;
}

async function beginRun(item: ContentItem): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into public.content_generation_runs
       (brand_slug, content_item_id, request_version, operation, status, provider, model, prompt_version, prompt_sha256, knowledge_sha256, requested_by)
     values ($1, $2, $3, 'generate', 'running', 'anthropic', 'm', 'v', $5, $5, $4) returning id`,
    [BRAND, item.id, item.version, ACTOR, HASH],
  );
  return rows[0].id;
}

async function savePassed(item: ContentItem): Promise<ContentItem> {
  return completeBatchContentItem({
    brand: BRAND,
    actorId: ACTOR,
    id: item.id,
    expectedVersion: item.version,
    runId: await beginRun(item),
    draft: { title: `통과 ${item.batch_slate_id}`, summary: "요약", body_markdown: "본문" },
    imagePrompts: IMAGES,
    usage: USAGE,
    outputHash: HASH,
  }, supabaseOver(db));
}

async function saveMany(month: string, count: number): Promise<ContentItem[]> {
  const out: ContentItem[] = [];
  for (let i = 0; i < count; i += 1) out.push(await savePassed(await createItem(month, `s${i}`)));
  return out;
}

async function rows(month: string): Promise<ContentItem[]> {
  const { rows: found } = await db.query<Record<string, unknown>>(
    `select id, status, version, qa_passed_version, visible_at, batch_month from public.content_items
      where brand_slug = $1 and batch_month = $2 order by batch_slate_id`,
    [BRAND, month],
  );
  return found as unknown as ContentItem[];
}

const reveal = (month: string) => revealContentBatch(BRAND, month, supabaseOver(db));

async function editBody(id: string): Promise<void> {
  await db.query(
    `update public.content_items set status = 'drafting', version = version + 1 where id = $1 and status <> 'drafting'`,
    [id],
  );
  await db.query(`update public.content_items set body_markdown = '고친 글', version = version + 1 where id = $1`, [id]);
}

test("saving a batch item stores text, image prompts and the QA mark in one step", async () => {
  const saved = await savePassed(await createItem("2026-01", "only"));
  assert.ok(ContentItemSchema.safeParse(saved).success);
  assert.equal(saved.status, "drafting");
  assert.equal(saved.version, 2);
  assert.equal(saved.qa_passed_version, 2);
  assert.deepEqual(saved.image_prompts, IMAGES);
  assert.equal(isContentVisibleToCustomer(saved), false);
  const run = await db.query<{ status: string }>(
    `select status from public.content_generation_runs where content_item_id = $1`, [saved.id],
  );
  assert.equal(run.rows[0].status, "succeeded");
});

test("a stale version saves nothing and leaves the run open", async () => {
  const item = await createItem("2026-02", "stale");
  const runId = await beginRun(item);
  await assert.rejects(
    completeBatchContentItem({
      brand: BRAND, actorId: ACTOR, id: item.id, expectedVersion: item.version + 5, runId,
      draft: { title: "t", summary: "s", body_markdown: "b" }, imagePrompts: IMAGES, usage: USAGE, outputHash: HASH,
    }, supabaseOver(db)),
  );
  const [row] = await rows("2026-02");
  assert.equal(row.qa_passed_version, null);
  assert.equal(row.version, 1);
});

test("the same slate id in one month does not duplicate", async () => {
  await createItem("2026-03", "dup");
  const again = await createBatchContentItem(BRAND, ACTOR, {
    title: "다른 제목", topic: "다른 질문", content_type: "guide", length: "medium", goal: "g",
    target_axis: "", content_kind: "gap", rationale: "r", batch_month: "2026-03", batch_slate_id: "dup",
  }, supabaseOver(db));
  assert.equal(again.created, false);
  assert.equal(again.item.title, "제목 dup");
  assert.equal((await rows("2026-03")).length, 1);
});

test("reveals 8 together and stays visible through status changes", async () => {
  await saveMany("2026-04", 8);
  assert.equal(await reveal("2026-04"), 8);
  const after = await rows("2026-04");
  assert.equal(new Set(after.map((row) => String(row.visible_at))).size, 1);
  for (const row of after) {
    assert.equal(row.status, "review");
    assert.equal(isContentVisibleToCustomer(row), true);
  }
  // 승인은 글자를 바꾸지 않으므로 판정이 유지된다.
  await db.query(`update public.content_items set status = 'approved', version = version + 1 where id = $1`, [after[0].id]);
  assert.equal(isContentVisibleToCustomer((await rows("2026-04"))[0]), true);
  // 다시 부르면 아무것도 하지 않는다.
  assert.equal(await reveal("2026-04"), 0);
});

test("refuses 7 and changes nothing", async () => {
  await saveMany("2026-05", 7);
  await assert.rejects(reveal("2026-05"));
  for (const row of await rows("2026-05")) {
    assert.equal(row.status, "drafting");
    assert.equal(row.visible_at, null);
  }
});

test("refuses 8 saved plus 1 unjudged row, and 7 saved plus 1 generated only", async () => {
  await saveMany("2026-06", 8);
  await createItem("2026-06", "extra");
  await assert.rejects(reveal("2026-06"));
  await saveMany("2026-07", 7);
  await createItem("2026-07", "pending");
  await assert.rejects(reveal("2026-07"));
});

test("no reveal after an unjudged edit", async () => {
  const saved = await saveMany("2026-08", 8);
  await db.query(`update public.content_items set body_markdown = '고친 글', version = version + 1 where id = $1`, [saved[3].id]);
  await assert.rejects(reveal("2026-08"));
  for (const row of await rows("2026-08")) assert.equal(row.visible_at, null);
});

test("an edit after reveal hides the item; re-judging and revealing brings it back", async () => {
  const saved = await saveMany("2026-09", 8);
  await reveal("2026-09");
  await editBody(saved[0].id);
  let list = await rows("2026-09");
  assert.equal(isContentVisibleToCustomer(list[0]), false);
  assert.equal(list.filter(isContentVisibleToCustomer).length, 7);
  await assert.rejects(reveal("2026-09"));

  const { rows: raw } = await db.query<ContentItem>(
    `select id, version, batch_slate_id from public.content_items where id = $1`, [saved[0].id],
  );
  const again = await savePassed({ ...raw[0] } as ContentItem);
  assert.equal(again.qa_passed_version, again.version);
  assert.equal(await reveal("2026-09"), 1);
  list = await rows("2026-09");
  assert.equal(list.filter(isContentVisibleToCustomer).length, 8);
});

test("re-judge restores a hidden revealed item in one statement", async () => {
  await saveMany("2025-09", 8);
  await reveal("2025-09");
  const [first] = await rows("2025-09");
  await db.query(`update public.content_items set body_markdown = '고친 글', version = version + 1 where id = $1`, [first.id]);
  const hidden = (await rows("2025-09")).find((row) => row.id === first.id)!;
  assert.equal(isContentVisibleToCustomer(hidden), false);

  const client = supabaseOver(db);
  await assert.rejects(
    markBatchContentJudged(BRAND, ACTOR, hidden.id, hidden.version - 1, client),
    (error: Error) => error instanceof ContentVersionConflictError,
    "판을 읽은 뒤 글이 바뀌었으면 표시를 찍지 않는다",
  );
  const judged = await markBatchContentJudged(BRAND, ACTOR, hidden.id, hidden.version, client);
  assert.equal(judged.version, hidden.version + 1);
  assert.equal(judged.qa_passed_version, judged.version);
  assert.equal(judged.body_markdown, "고친 글", "글자는 그대로다");
  assert.equal(isContentVisibleToCustomer(judged), true);
});

test("re-judge refuses a non-batch item and another clinic's item", async () => {
  const plain = await db.query<{ id: string; version: number }>(
    `insert into public.content_items (brand_slug, title, topic, content_type, length, goal, created_by, updated_by)
     values ($1, '일반 글', '주제', 'guide', 'medium', '목표', $2, $2) returning id, version`,
    [BRAND, ACTOR],
  );
  const client = supabaseOver(db);
  await assert.rejects(markBatchContentJudged(BRAND, ACTOR, plain.rows[0].id, plain.rows[0].version, client));
  const [batched] = await saveMany("2025-10", 1);
  await assert.rejects(markBatchContentJudged("c_other", ACTOR, batched.id, batched.version, client));
});

test("a cancelled revealed item keeps its slot; a cancelled unrevealed one does not", async () => {
  const saved = await saveMany("2026-10", 8);
  await reveal("2026-10");
  await db.query(`update public.content_items set status = 'cancelled', version = version + 1 where id = $1`, [saved[0].id]);
  assert.equal(await reveal("2026-10"), 0);

  const eleven = await saveMany("2026-11", 7);
  assert.equal(eleven.length, 7);
  const replaced = await createItem("2026-11", "replaced");
  await db.query(`update public.content_items set status = 'cancelled', version = version + 1 where id = $1`, [replaced.id]);
  await assert.rejects(reveal("2026-11"));
  await savePassed(await createItem("2026-11", "last"));
  assert.equal(await reveal("2026-11"), 8);
});


test("failed run keeps the failure reasons and output tokens, and still fails without qa_json", async () => {
  const { failContentGenerationRun } = await import("../lib/content/execution");
  const item = await createItem("2026-09", "fail1");
  const runId = await beginRun(item);
  const diagnostics = {
    outcome: "failed",
    error_code: "content_qa_failed",
    attempts: [{ attempt: 0, stop_reason: "end_turn", output_tokens: 812, precheck: [{ code: "body_too_short", message: "짧음" }] }],
    final_failures: [{ code: "medical_violation", message: "의료광고 점검(56-2-4, block, llm)" }],
  };
  await failContentGenerationRun({
    brand: BRAND,
    runId,
    errorCode: "content_qa_failed",
    diagnostics,
    usage: { input_tokens: 9000, output_tokens: 812, cost_usd: 0.04 },
    client: supabaseOver(db),
  });
  const { rows } = await db.query<Record<string, unknown>>(
    `select status, error_code, output_tokens, qa_json from public.content_generation_runs where id = $1`,
    [runId],
  );
  assert.equal(rows[0].status, "failed");
  assert.equal(rows[0].error_code, "content_qa_failed");
  assert.equal(rows[0].output_tokens, 812);
  assert.deepEqual(rows[0].qa_json, diagnostics);

  // 0020 이 적용되지 않은 DB: 원인 스냅샷만 빠지고 실패는 기록된다.
  const patches: Array<Record<string, unknown>> = [];
  const missingColumn = {
    from: () => ({
      update: (patch: Record<string, unknown>) => {
        patches.push(patch);
        const result = "qa_json" in patch
          ? { data: null, error: { code: "PGRST204", message: "Could not find the 'qa_json' column" } }
          : { data: { id: "r" }, error: null };
        const chain = { eq: () => chain, select: () => chain, maybeSingle: async () => result };
        return chain;
      },
    }),
  } as unknown as Parameters<typeof failContentGenerationRun>[0]["client"];
  await failContentGenerationRun({ brand: BRAND, runId: "r", errorCode: "content_qa_failed", diagnostics, client: missingColumn });
  assert.equal(patches.length, 2);
  assert.equal(patches[1].status, "failed");
  assert.ok(!("qa_json" in patches[1]));
});
