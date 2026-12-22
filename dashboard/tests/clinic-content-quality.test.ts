import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertNoSecrets,
  DryRunWriteError,
  defaultInputsPath,
  guardFetch,
  loadStoredQuality,
  parseDryRunArgs,
  readInputsFile,
  saveInputsFile,
} from "../lib/clinic/content-dryrun";
import {
  formatQualityReport,
  storedQualityItems,
  summarizeQuality,
  type QualityItem,
  type StoredRunRow,
} from "../lib/clinic/content-quality";
import type { BatchInputs } from "../lib/clinic/content-batch";
import { createBatchContentItem } from "../lib/content";
import { createMigratedDb, supabaseOver } from "./fixtures/pglite-db";

const note = (clause: string, sentence = `문장 ${clause}`) => ({ clause, sentence, reason: "사유" });

// ---------------------------------------------------------------- 집계

test("summarizeQuality: 시도·통과·표시·조문별·block 탈락·시도 횟수·비용을 센다", () => {
  const items: QualityItem[] = [
    { itemId: "a", title: "A", outcome: "passed", reviewNotes: [], failureKeys: [], attempts: 1, costUsd: 0.1 },
    { itemId: "b", title: "B", outcome: "passed", reviewNotes: [note("56-2-8"), note("56-2-10")], failureKeys: [], attempts: 2, costUsd: 0.2 },
    { itemId: "c", title: "C", outcome: "passed", reviewNotes: [note("56-2-8", "다른 문장")], failureKeys: [], attempts: 2, costUsd: null },
    {
      itemId: "d",
      title: "D",
      outcome: "failed",
      reviewNotes: [],
      failureKeys: ["medical_violation:56-2-10", "medical_violation:56-2-2", "missing_clinic_name"],
      attempts: 3,
      costUsd: 0.3,
    },
    { itemId: "e", title: "E", outcome: "failed", reviewNotes: [], failureKeys: ["run:content_generation_failed"], attempts: null, costUsd: null },
  ];
  const summary = summarizeQuality(items);
  assert.deepEqual(
    {
      attempted: summary.attempted,
      passed: summary.passed,
      failed: summary.failed,
      passedWithNotes: summary.passedWithNotes,
      notesTotal: summary.notesTotal,
      blockedItems: summary.blockedItems,
    },
    { attempted: 5, passed: 3, failed: 2, passedWithNotes: 2, notesTotal: 3, blockedItems: 1 },
  );
  assert.deepEqual(summary.notesByClause, { "56-2-8": 2, "56-2-10": 1 });
  assert.deepEqual(Object.keys(summary.notesByClause), ["56-2-8", "56-2-10"], "조문 번호 순(숫자)");
  assert.deepEqual(summary.blockedByClause, { "56-2-2": 1, "56-2-10": 1 });
  assert.equal(summary.failedByKey["missing_clinic_name"], 1);
  assert.equal(summary.failedByKey["run:content_generation_failed"], 1);
  assert.equal(summary.passRate, 0.6);
  assert.equal(summary.cleanPassRate, 0.2);
  assert.deepEqual(summary.attemptsPerItem, { known: 4, mean: 2, max: 3 });
  assert.equal(summary.costUsd, 0.6, "알려진 비용 합");
  assert.equal(summarizeQuality(items, { costUsd: 1.23 }).costUsd, 1.23, "계량기 합계를 주면 그것");

  const empty = summarizeQuality([]);
  assert.equal(empty.attempted, 0);
  assert.equal(empty.passRate, null);
  assert.equal(empty.costUsd, null);

  const table = formatQualityReport(summary, items);
  assert.ok(table.includes("| 시도한 글 | 5 |"));
  assert.ok(table.includes("| 표시 총수 | 3 |"));
  assert.ok(table.includes('(56-2-10) "문장 56-2-10"'));
  assert.ok(table.includes("실패: medical_violation:56-2-10"));
});

test("storedQualityItems: 성공 run 은 통과(표시는 생성 당시 review_notes), 실패만 있으면 마지막 실패 run 의 시도 기록", () => {
  const runs: StoredRunRow[] = [
    { content_item_id: "p", status: "succeeded", error_code: null, qa_json: { review_notes: [note("56-2-8"), { clause: "x" }] }, cost_usd: "0.120000", started_at: "2026-11-05T01:00:00Z" },
    {
      content_item_id: "f",
      status: "failed",
      error_code: "content_generation_failed",
      qa_json: null,
      cost_usd: 0.05,
      started_at: "2026-11-05T01:00:00Z",
    },
    {
      content_item_id: "f",
      status: "failed",
      error_code: "content_qa_failed",
      qa_json: {
        outcome: "failed",
        attempts: [
          { attempt: 0, precheck: [], hard_failures: [{ code: "medical_violation", message: '의료광고 점검(56-2-10, block, llm): "x" — y' }] },
          { attempt: 1, precheck: [], hard_failures: [{ code: "medical_violation", message: '의료광고 점검(56-2-13, block, rule): "x" — y' }] },
        ],
      },
      cost_usd: 0.25,
      started_at: "2026-11-05T02:00:00Z",
    },
    { content_item_id: "r", status: "running", error_code: null, qa_json: null, cost_usd: null, started_at: "2026-11-05T03:00:00Z" },
  ];
  const items = storedQualityItems(
    [
      { id: "p", title: "통과" },
      { id: "f", title: "탈락" },
      { id: "r", title: "진행 중" },
      { id: "n", title: "run 없음" },
    ],
    runs,
  );
  assert.deepEqual(items.map((item) => item.itemId), ["p", "f"], "끝난 run 이 없는 글은 시도로 세지 않는다");
  assert.deepEqual(items[0], { itemId: "p", title: "통과", outcome: "passed", reviewNotes: [note("56-2-8")], failureKeys: [], attempts: null, costUsd: 0.12 });
  assert.equal(items[1].outcome, "failed");
  assert.deepEqual(items[1].failureKeys, ["medical_violation:56-2-13"], "마지막 시도의 실패");
  assert.equal(items[1].attempts, 2);
  assert.equal(items[1].costUsd, 0.3);

  const noDetail = storedQualityItems([{ id: "f", title: "t" }], [runs[1]]);
  assert.deepEqual(noDetail[0].failureKeys, ["run:content_generation_failed"]);
  assert.equal(noDetail[0].attempts, null);
});

// ---------------------------------------------------------------- 저장된 달의 기준선(진짜 SQL)

const BRAND = "c_ab12cd34";
const ACTOR = "44444444-4444-4444-8444-444444444444";
const HASH = "a".repeat(64);

test("loadStoredQuality: DB 에 있는 달의 글·run 으로 기준선을 내고, 아무것도 쓰지 않는다", async () => {
  const db = await createMigratedDb();
  await db.query(`insert into public.brands (slug, name) values ($1, $2)`, [BRAND, "시험의원"]);
  await db.query(`insert into public.accounts (id, email, password_hash) values ($1, 'op@example.com', 'x')`, [ACTOR]);
  const make = async (slate: string, month: string) =>
    (
      await createBatchContentItem(BRAND, ACTOR, {
        title: `제목 ${slate}`,
        topic: "질문",
        content_type: "guide",
        length: "medium",
        goal: "목표",
        target_axis: "",
        content_kind: "gap",
        rationale: "",
        batch_month: month,
        batch_slate_id: slate,
      }, supabaseOver(db))
    ).item;
  const passed = await make("s1", "2026-11");
  const failed = await make("s2", "2026-11");
  const other = await make("s3", "2026-10");
  const insertRun = (itemId: string, version: number, status: string, qa: unknown, errorCode: string | null, cost: number) =>
    db.query(
      `insert into public.content_generation_runs
         (brand_slug, content_item_id, request_version, operation, status, provider, model, prompt_version, prompt_sha256, knowledge_sha256, requested_by, qa_json, error_code, cost_usd)
       values ($1, $2, $3, 'generate', $4, 'anthropic', 'm', 'v', $5, $5, $6, $7::jsonb, $8, $9)`,
      [BRAND, itemId, version, status, HASH, ACTOR, JSON.stringify(qa), errorCode, cost],
    );
  await insertRun(passed.id, passed.version, "succeeded", { hard_failures: [], review_notes: [note("56-2-8"), note("56-2-15")] }, null, 0.2);
  await insertRun(
    failed.id,
    failed.version,
    "failed",
    { attempts: [{ attempt: 0, precheck: [], hard_failures: [{ code: "medical_violation", message: '의료광고 점검(56-2-10, block, llm): "x" — y' }] }] },
    "content_qa_failed",
    0.1,
  );
  await insertRun(other.id, other.version, "succeeded", { review_notes: [note("56-2-2")] }, null, 0.5);

  const before = await db.query(`select count(*)::int as n from public.content_generation_runs`);
  const report = await loadStoredQuality(supabaseOver(db), BRAND, "2026-11");
  const after = await db.query(`select count(*)::int as n from public.content_generation_runs`);
  assert.deepEqual(after.rows, before.rows);

  assert.equal(report.mode, "baseline");
  assert.equal(report.summary.attempted, 2, "다른 달 글은 세지 않는다");
  assert.equal(report.summary.passed, 1);
  assert.equal(report.summary.passedWithNotes, 1);
  assert.equal(report.summary.notesTotal, 2);
  assert.deepEqual(report.summary.notesByClause, { "56-2-8": 1, "56-2-15": 1 });
  assert.deepEqual(report.summary.blockedByClause, { "56-2-10": 1 });
  assert.equal(report.summary.costUsd, 0.3);
  assert.equal(report.costScope, "generation_runs_only");

  const empty = await loadStoredQuality(supabaseOver(db), BRAND, "2026-09");
  assert.equal(empty.summary.attempted, 0);
  await db.close();
});

// ---------------------------------------------------------------- 인자·방어

test("parseDryRunArgs: --budget-usd 필수, --items 기본 8·범위 1~8, 입력 파일 옵션", () => {
  const base = ["--brand", BRAND, "--month", "2026-12"];
  assert.throws(() => parseDryRunArgs(base), /--budget-usd 는 필수/u);
  assert.throws(() => parseDryRunArgs([...base, "--budget-usd", "-1"]), /0 이상/u);
  const parsed = parseDryRunArgs([...base, "--budget-usd", "6"]);
  assert.deepEqual(
    { items: parsed.items, confirmPaid: parsed.confirmPaid, inputsOut: parsed.inputsOut, inputsIn: parsed.inputsIn, budgetUsd: parsed.budgetUsd },
    { items: 8, confirmPaid: false, inputsOut: null, inputsIn: null, budgetUsd: 6 },
  );
  for (const bad of ["0", "9", "2.5"]) {
    assert.throws(() => parseDryRunArgs([...base, "--budget-usd", "6", "--items", bad]), /--items/u, bad);
  }
  assert.equal(parseDryRunArgs([...base, "--budget-usd", "6", "--items", "3", "--confirm-paid"]).confirmPaid, true);
  const out = parseDryRunArgs([...base, "--budget-usd", "6", "--inputs-out"]);
  assert.equal(out.inputsOut, defaultInputsPath(BRAND, "2026-12"));
  assert.ok(out.inputsOut!.startsWith(os.tmpdir()), "기본 저장 위치는 레포 밖");
  assert.throws(() => parseDryRunArgs([...base, "--budget-usd", "6", "--inputs-out", "a", "--inputs-in", "b"]), /함께/u);
  assert.throws(() => parseDryRunArgs(["--brand", "../x", "--month", "2026-12", "--budget-usd", "1"]), /--brand/u);
  assert.equal(parseDryRunArgs([...base, "--baseline"]).baseline, true, "기준선은 예산 없이(유료 호출 없음)");
});

test("guardFetch: 읽기만 통과, 쓰기·rpc 는 즉시 실패, 유료 호출은 --confirm-paid 일 때만", async () => {
  const seen: string[] = [];
  const base = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    seen.push(`${init?.method ?? "GET"} ${String(input)}`);
    return new Response("{}");
  }) as typeof fetch;
  const guarded = guardFetch(base, { allowPaid: false });
  await guarded("https://x.supabase.co/rest/v1/content_items?select=*");
  await guarded("https://x.supabase.co/rest/v1/content_items", { method: "HEAD" });
  await guarded("https://x.supabase.co/storage/v1/object/list/brands", { method: "POST" });
  for (const [url, method] of [
    ["https://x.supabase.co/rest/v1/content_items", "POST"],
    ["https://x.supabase.co/rest/v1/content_items?id=eq.1", "PATCH"],
    ["https://x.supabase.co/rest/v1/content_items?id=eq.1", "DELETE"],
    ["https://x.supabase.co/rest/v1/rpc/reveal_content_batch", "POST"],
    ["https://x.supabase.co/storage/v1/object/brands/a.json", "POST"],
    ["https://api.anthropic.com/v1/messages", "POST"],
  ]) {
    await assert.rejects(guarded(url, { method }), DryRunWriteError, `${method} ${url}`);
  }
  await assert.rejects(guarded(new Request("https://x.supabase.co/rest/v1/content_items", { method: "POST", body: "{}" })), DryRunWriteError);
  assert.equal(seen.length, 3);

  const paid = guardFetch(base, { allowPaid: true });
  await paid("https://api.anthropic.com/v1/messages", { method: "POST" });
  await assert.rejects(paid("https://x.supabase.co/rest/v1/content_items", { method: "POST" }), DryRunWriteError);
  assert.equal(seen.length, 4);
});

test("입력 파일: 저장·재사용이 되고, 키·토큰이 섞이면 저장하지 않는다", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dryrun-inputs-"));
  const file = path.join(dir, "nested", "in.json");
  const inputs = { knowledge: { brandName: "예시의원" }, recommendations: [], strengthCandidates: [], axes: [] } as unknown as BatchInputs;
  saveInputsFile(file, BRAND, "2026-12", inputs, new Date("2026-11-16T00:00:00Z"));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readInputsFile(file, BRAND), inputs);
  assert.throws(() => readInputsFile(file, "c_other000"), /다릅니다/u);

  // 가짜 키. 레포 키 검사(tests/test_repo_isolation.py)에 걸리지 않게 이어 붙여 만든다.
  assert.throws(() => assertNoSecrets(JSON.stringify({ note: "sk-" + "ant-api03-abcdefghijkl" })), /키·토큰/u);
  const previous = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-test-value";
  try {
    assert.throws(
      () => saveInputsFile(path.join(dir, "leak.json"), BRAND, "2026-12", { ...inputs, extra: "service-role-test-value" } as unknown as BatchInputs),
      /SUPABASE_SERVICE_ROLE_KEY/u,
    );
    assert.equal(fs.existsSync(path.join(dir, "leak.json")), false);
  } finally {
    if (previous === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = previous;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});
