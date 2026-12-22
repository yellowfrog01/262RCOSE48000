import assert from "node:assert/strict";
import test from "node:test";
import {
  CONTENT_BATCH_TOTAL,
  contentCardText,
  contentStatusText,
  judgeContentStatus,
  type ContentBatchItemFact,
} from "../lib/clinic/content-status";
import { DEFAULT_GAP_COUNT, DEFAULT_STRENGTH_COUNT } from "../lib/clinic/content-slate";

const passed = (n: number): ContentBatchItemFact[] =>
  Array.from({ length: n }, () => ({ status: "drafting", version: 2, qa_passed_version: 2 }));
const base = { batchItems: [], visibleCount: 0, requestStatus: null, holdReason: null };

test("batch total matches the slate size", () => {
  assert.equal(CONTENT_BATCH_TOTAL, DEFAULT_GAP_COUNT + DEFAULT_STRENGTH_COUNT);
});

test("no request and no items: before", () => {
  assert.equal(judgeContentStatus(base).phase, "before");
});

test("running request counts only judged, non-cancelled items", () => {
  const items: ContentBatchItemFact[] = [
    ...passed(3),
    { status: "cancelled", version: 1, qa_passed_version: 1 },
    { status: "requested", version: 1, qa_passed_version: null },
    { status: "drafting", version: 3, qa_passed_version: 2 },
  ];
  const status = judgeContentStatus({ ...base, batchItems: items, requestStatus: "running" });
  assert.deepEqual(status, { phase: "generating", done: 3, total: 8 });
  assert.equal(contentStatusText(status).headline, "만드는 중 · 3/8편 완료");
  assert.match(contentStatusText(status).detail, /30~40분/);
  assert.equal(contentCardText(status)?.hint, "3/8편 완료 · 보통 30~40분");
});

test("pending request is generating with zero done", () => {
  assert.deepEqual(judgeContentStatus({ ...base, requestStatus: "pending" }), { phase: "generating", done: 0, total: 8 });
});

test("hold reason or failed request is held, and customer text hides the reason", () => {
  const held = judgeContentStatus({ ...base, batchItems: passed(2), requestStatus: "done", holdReason: "budget_cap" });
  assert.equal(held.phase, "held");
  assert.equal(judgeContentStatus({ ...base, requestStatus: "failed" }).phase, "held");
  const shown = JSON.stringify([contentStatusText(held), contentCardText(held)]);
  assert.match(shown, /준비가 늦어지고 있어요/);
  assert.doesNotMatch(shown, /budget|예산|통과|판정/);
});

test("a running retry beats a stale hold reason", () => {
  assert.equal(judgeContentStatus({ ...base, requestStatus: "running", holdReason: "budget_cap" }).phase, "generating");
});

test("visible items mean ready regardless of request state", () => {
  const ready = judgeContentStatus({ ...base, batchItems: passed(8), visibleCount: 8, requestStatus: "running", holdReason: "x" });
  assert.equal(ready.phase, "ready");
  assert.equal(contentCardText(ready), null);
});

test("done is capped at the batch total", () => {
  assert.equal(judgeContentStatus({ ...base, batchItems: passed(11), requestStatus: "running" }).done, 8);
});
