import assert from "node:assert/strict";
import test from "node:test";
import {
  CONTENT_STATUS_TRANSITIONS,
  ContentCreateRequestSchema,
  ContentMutationNotAllowedError,
  ContentTransitionPreconditionError,
  ContentUpdateRequestSchema,
  assertContentMutationAllowed,
  canTransitionContentStatus,
  isContentVisibleToCustomer,
  scopeContentBrandQuery,
  scopeContentItemQuery,
  scopeContentVersionedQuery,
  toContentViewItem,
  type ContentItem,
  type ContentStatus,
} from "../lib/content/contracts";
import {
  ContentStorageUnavailableError,
  createContentItem,
  listContentItems,
} from "../lib/content";

const ITEM_ID = "11111111-1111-4111-8111-111111111111";
const ACTOR_ID = "22222222-2222-4222-8222-222222222222";

const CREATE_INPUT = {
  title: "여름철 라텍스 토퍼 관리법",
  topic: "습도가 높은 계절의 토퍼 관리",
  content_type: "care",
  length: "medium",
  goal: "자주 묻는 관리 질문에 정확히 답한다",
} as const;

class RecordingQuery {
  readonly filters: Array<[string, unknown]> = [];

  eq(column: string, value: unknown): this {
    this.filters.push([column, value]);
    return this;
  }
}

test("content create accepts only the server-approved fields", () => {
  assert.equal(ContentCreateRequestSchema.safeParse(CREATE_INPUT).success, true);

  for (const forbidden of [
    "brand_slug",
    "status",
    "summary",
    "body_markdown",
    "created_by",
    "version",
  ]) {
    const result = ContentCreateRequestSchema.safeParse({
      ...CREATE_INPUT,
      [forbidden]: forbidden === "version" ? 10 : "attacker-controlled",
    });
    assert.equal(result.success, false, `${forbidden} must be rejected`);
  }
});

test("content update is strict, versioned, and requires a mutable field", () => {
  assert.equal(
    ContentUpdateRequestSchema.safeParse({ id: ITEM_ID, version: 1, status: "drafting" })
      .success,
    true,
  );
  assert.equal(
    ContentUpdateRequestSchema.safeParse({ id: ITEM_ID, version: 1 }).success,
    false,
  );
  assert.equal(
    ContentUpdateRequestSchema.safeParse({
      id: ITEM_ID,
      version: 1,
      title: "수정",
      brand_slug: "other-brand",
    }).success,
    false,
  );
  assert.equal(
    ContentUpdateRequestSchema.safeParse({
      id: ITEM_ID,
      version: 1,
      published_url: "javascript:alert(1)",
    }).success,
    false,
  );
  assert.equal(
    ContentUpdateRequestSchema.safeParse({
      id: ITEM_ID,
      version: 1,
      published_url: null,
    }).success,
    true,
  );
  // slug 는 발행 경로에 그대로 들어간다 — 소문자·숫자·하이픈만 통과.
  assert.equal(
    ContentUpdateRequestSchema.safeParse({
      id: ITEM_ID,
      version: 1,
      slug: "kegel-ems-guide",
    }).success,
    true,
  );
  for (const invalidSlug of ["한글슬러그", "UPPER-CASE", "trailing-", "a..b", "path/slug"]) {
    assert.equal(
      ContentUpdateRequestSchema.safeParse({
        id: ITEM_ID,
        version: 1,
        slug: invalidSlug,
      }).success,
      false,
      `${invalidSlug} must be rejected`,
    );
  }
});

test("content status transitions match the workflow contract exactly", () => {
  const statuses = Object.keys(CONTENT_STATUS_TRANSITIONS) as ContentStatus[];
  for (const from of statuses) {
    for (const to of statuses) {
      assert.equal(
        canTransitionContentStatus(from, to),
        CONTENT_STATUS_TRANSITIONS[from].includes(to),
        `${from} -> ${to}`,
      );
    }
  }

  assert.equal(canTransitionContentStatus("requested", "drafting"), true);
  assert.equal(canTransitionContentStatus("requested", "approved"), false);
  assert.equal(canTransitionContentStatus("review", "approved"), true);
  assert.equal(canTransitionContentStatus("approved", "published"), true);
  assert.equal(canTransitionContentStatus("published", "drafting"), false);
  assert.equal(canTransitionContentStatus("published", "published"), false);
  assert.equal(canTransitionContentStatus("cancelled", "requested"), true);
});

test("content workflow locks reviewed copy and enforces publish readiness", () => {
  const drafting = {
    status: "drafting",
    body_markdown: "# 저장된 본문",
    published_url: null,
  } as const;
  assert.doesNotThrow(() =>
    assertContentMutationAllowed(drafting, { body_markdown: "수정 본문" }),
  );
  // 메타 필드도 문서 필드다 — 작성 중에는 수정, 검수부터는 잠금.
  assert.doesNotThrow(() =>
    assertContentMutationAllowed(drafting, {
      meta_title: "메타 제목",
      meta_description: "메타 설명",
      slug: "topper-guide",
    }),
  );
  assert.throws(
    () =>
      assertContentMutationAllowed(
        { ...drafting, status: "review" },
        { slug: "review-slug-change" },
      ),
    ContentMutationNotAllowedError,
  );
  assert.doesNotThrow(() =>
    assertContentMutationAllowed(drafting, { status: "review" }),
  );
  assert.throws(
    () =>
      assertContentMutationAllowed(drafting, {
        body_markdown: "수정 본문",
        status: "review",
      }),
    ContentMutationNotAllowedError,
  );
  assert.throws(
    () =>
      assertContentMutationAllowed(
        { ...drafting, body_markdown: "" },
        { status: "review" },
      ),
    ContentTransitionPreconditionError,
  );
  assert.throws(
    () =>
      assertContentMutationAllowed(
        { ...drafting, status: "review" },
        { body_markdown: "승인 직전 교체" },
      ),
    ContentMutationNotAllowedError,
  );
  assert.doesNotThrow(() =>
    assertContentMutationAllowed(
      { ...drafting, status: "approved" },
      { published_url: "https://example.com/result" },
    ),
  );
  assert.throws(
    () =>
      assertContentMutationAllowed(
        { ...drafting, status: "approved" },
        { status: "published" },
      ),
    ContentTransitionPreconditionError,
  );
  assert.doesNotThrow(() =>
    assertContentMutationAllowed(
      {
        ...drafting,
        status: "approved",
        published_url: "https://example.com/result",
      },
      { status: "published" },
    ),
  );
});

test("customer content views expose results without operator identities or briefs", () => {
  const item: ContentItem = {
    id: ITEM_ID,
    brand_slug: "brand-a",
    title: CREATE_INPUT.title,
    topic: CREATE_INPUT.topic,
    content_type: CREATE_INPUT.content_type,
    length: CREATE_INPUT.length,
    goal: CREATE_INPUT.goal,
    status: "review",
    summary: "요약",
    body_markdown: "본문",
    meta_title: "",
    meta_description: "",
    slug: "",
    target_axis: "",
    published_url: null,
    created_by: ACTOR_ID,
    updated_by: null,
    version: 1,
    created_at: "2026-07-23T00:00:00.000Z",
    updated_at: "2026-07-23T00:00:00.000Z",
  };
  const customerView = toContentViewItem(item, false);

  assert.equal(isContentVisibleToCustomer(item), true);
  assert.equal(customerView.goal, null);
  assert.equal("created_by" in customerView, false);
  assert.equal("updated_by" in customerView, false);
  assert.equal(
    isContentVisibleToCustomer({ ...item, status: "drafting" }),
    false,
  );
});

test("content query helpers apply brand before item and version filters", () => {
  const brandOnly = scopeContentBrandQuery(new RecordingQuery(), "brand-a");
  assert.deepEqual(brandOnly.filters, [["brand_slug", "brand-a"]]);

  const item = scopeContentItemQuery(new RecordingQuery(), "brand-a", ITEM_ID);
  assert.deepEqual(item.filters, [
    ["brand_slug", "brand-a"],
    ["id", ITEM_ID],
  ]);

  const versioned = scopeContentVersionedQuery(
    new RecordingQuery(),
    "brand-a",
    ITEM_ID,
    7,
  );
  assert.deepEqual(versioned.filters, [
    ["brand_slug", "brand-a"],
    ["id", ITEM_ID],
    ["version", 7],
  ]);
});

test("content reads expose migration availability and writes fail closed without Supabase", async () => {
  const previousUrl = process.env.SUPABASE_URL;
  const previousKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  try {
    assert.deepEqual(await listContentItems("brand-a"), {
      availability: false,
      items: [],
    });
    await assert.rejects(
      () => createContentItem("brand-a", ACTOR_ID, CREATE_INPUT),
      ContentStorageUnavailableError,
    );
  } finally {
    if (previousUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = previousUrl;
    if (previousKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = previousKey;
  }
});
