import { randomUUID } from "node:crypto";
import type { ContentItem } from "../content/contracts";
import type { BatchStore } from "./content-batch";

/**
 * 메모리 저장소. 일괄 생성 시험(tests/clinic-content-batch.test.ts)과 DB 에 쓰지 않는 시험 경로
 * (scripts/clinic-content-dryrun.ts)가 같이 쓴다. 바깥(DB·파일·네트워크)에 아무것도 쓰지 않는다.
 * 시험에서 옮겨 온 그대로이고, 병원 slug·작성자만 생성자로 받는다.
 */
export class MemoryBatchStore implements BatchStore {
  items: ContentItem[] = [];
  extra = new Map<string, Record<string, unknown>>();
  hold: string | null | undefined = undefined;
  holds: Array<string | null> = [];
  revealCalls = 0;

  constructor(
    readonly brand: string,
    readonly actorId: string,
  ) {}

  async listItems(): Promise<ContentItem[]> {
    return [...this.items];
  }
  async createBatchItem(_brand: string, _actor: string, input: Parameters<BatchStore["createBatchItem"]>[2]) {
    const existing = this.items.find(
      (item) => item.batch_month === input.batch_month && item.batch_slate_id === input.batch_slate_id,
    );
    if (existing) return { item: existing, created: false };
    const now = new Date().toISOString();
    const item: ContentItem = {
      id: randomUUID(),
      brand_slug: this.brand,
      title: input.title,
      topic: input.topic,
      content_type: input.content_type,
      length: input.length,
      goal: input.goal,
      status: "requested",
      summary: "",
      body_markdown: "",
      meta_title: "",
      meta_description: "",
      slug: "",
      target_axis: input.target_axis,
      published_url: null,
      created_by: this.actorId,
      updated_by: null,
      version: 1,
      created_at: now,
      updated_at: now,
      content_kind: input.content_kind,
      rationale: input.rationale,
      batch_month: input.batch_month,
      batch_slate_id: input.batch_slate_id,
      visible_at: null,
      image_prompts: null,
      qa_passed_version: null,
    };
    this.items.push(item);
    return { item, created: true };
  }
  async attachTargets() {}
  async targetsOf(): ReturnType<BatchStore["targetsOf"]> {
    return [];
  }
  async beginRun() {
    return "run-1";
  }
  failures: Array<{ code: string; details: Parameters<BatchStore["failRun"]>[3] }> = [];
  async failRun(_brand: string, _run: string, code: string, details?: Parameters<BatchStore["failRun"]>[3]) {
    this.failures.push({ code, details });
  }
  reviewNotes = new Map<string, Parameters<BatchStore["savePassed"]>[0]["reviewNotes"]>();
  async savePassed(args: Parameters<BatchStore["savePassed"]>[0]) {
    this.reviewNotes.set(args.item.id, args.reviewNotes);
    const item = this.items.find((row) => row.id === args.item.id)!;
    Object.assign(item, {
      title: args.draft.title,
      summary: args.draft.summary,
      body_markdown: args.draft.body_markdown,
      status: "drafting",
      version: item.version + 1,
      image_prompts: args.imagePrompts,
      qa_passed_version: item.version + 1,
    });
    return item;
  }
  async cancelItem(_brand: string, _actor: string, item: ContentItem) {
    const row = this.items.find((candidate) => candidate.id === item.id)!;
    row.status = "cancelled";
  }
  // reveal_content_batch 와 같은 규칙. 진짜 SQL 은 clinic-content-db.test.ts 가 검사한다.
  async reveal(_brand: string, month: string) {
    this.revealCalls += 1;
    const occupied = this.items.filter(
      (item) => item.batch_month === month && (item.status !== "cancelled" || item.visible_at),
    );
    const judged = occupied.filter(
      (item) => item.status === "cancelled" || item.qa_passed_version === item.version,
    );
    if (occupied.length !== 8 || judged.length !== 8) throw new Error("content_batch_not_ready");
    const at = new Date().toISOString();
    const rows = occupied.filter((item) => item.status === "drafting");
    for (const row of rows) {
      row.status = "review";
      row.visible_at = row.visible_at ?? at;
      row.version += 1;
      row.qa_passed_version = row.version;
    }
    return rows.length;
  }
  async setHold(_brand: string, reason: string | null) {
    this.hold = reason;
    this.holds.push(reason);
  }
}
