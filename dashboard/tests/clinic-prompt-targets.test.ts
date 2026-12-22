import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { statusMetaFor } from "../components/content/workspace/helpers";
import { ContentStatusSchema } from "../lib/content/contracts";
import { targetingContentFromRow } from "../lib/content/targets";

const row = (item: Record<string, unknown>, source = "auto") => ({
  source,
  content_items: {
    id: "i1", title: "글", status: "review", published_url: null, updated_at: "2026-11-05T00:00:00Z",
    batch_month: "2026-11", visible_at: "2026-11-02T00:00:00Z", version: 3, qa_passed_version: 3, ...item,
  },
});

test("a revealed, judged monthly article shows; every hidden case is hidden", () => {
  assert.equal(targetingContentFromRow(row({}))!.hidden_batch, false);
  assert.equal(targetingContentFromRow(row({ visible_at: null }))!.hidden_batch, true, "공개 전");
  assert.equal(targetingContentFromRow(row({ version: 4 }))!.hidden_batch, true, "공개 뒤 고쳐져 판정이 어긋남");
  assert.equal(targetingContentFromRow(row({ status: "drafting" }))!.hidden_batch, true, "고객에게 안 보이는 상태");
  assert.equal(targetingContentFromRow(row({ status: "cancelled" }))!.hidden_batch, true);
});

test("ordinary content follows the same customer rule", () => {
  const plain = { batch_month: null, visible_at: null, qa_passed_version: null };
  assert.equal(targetingContentFromRow(row({ ...plain, status: "published" }))!.hidden_batch, false);
  assert.equal(targetingContentFromRow(row({ ...plain, status: "drafting" }))!.hidden_batch, true);
});

test("rows without an item are skipped; source is normalised", () => {
  assert.equal(targetingContentFromRow({ source: "auto", content_items: null }), null);
  assert.equal(targetingContentFromRow(row({}, "manual"))!.source, "manual");
  assert.equal(targetingContentFromRow(row({}, "x"))!.source, "manual");
});

test("every status has a Korean label for customers and operators", () => {
  for (const status of ContentStatusSchema.options) {
    for (const manage of [true, false]) assert.match(statusMetaFor(status, manage).label, /[가-힣]/, status);
  }
});

test("the prompt page prints no raw status and hides the recommendation badge from customers", () => {
  const page = readFileSync(new URL("../app/[brand]/prompts/[promptId]/page.tsx", import.meta.url), "utf8");
  assert.match(page, /statusMetaFor\(content\.status as ContentStatus, isAdmin\)\.label/);
  assert.doesNotMatch(page, /:\s*content\.status\}/, "원문 상태를 그대로 찍지 않는다");
  assert.match(page, /isAdmin && content\.source === "auto"/);
});
