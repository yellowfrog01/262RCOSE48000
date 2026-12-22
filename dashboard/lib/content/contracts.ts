import { z } from "zod";

export const ContentStatusSchema = z.enum([
  "requested",
  "drafting",
  "review",
  "approved",
  "published",
  "cancelled",
]);

export const ContentTypeSchema = z.enum([
  "guide",
  "comparison",
  "faq",
  "case",
  "care",
]);

export const ContentLengthSchema = z.enum(["short", "medium", "long"]);

export type ContentStatus = z.infer<typeof ContentStatusSchema>;
export type ContentType = z.infer<typeof ContentTypeSchema>;
export type ContentLength = z.infer<typeof ContentLengthSchema>;

export const ContentActorIdSchema = z.string().uuid();

export const ContentTargetPromptSchema = z
  .object({
    prompt_id: z.string().trim().min(1).max(120),
    intent_id: z.string().trim().max(120).default(""),
  })
  .strict();

export type ContentTargetPrompt = z.infer<typeof ContentTargetPromptSchema>;

export const CONTENT_TARGET_PROMPT_LIMIT = 10;

export const ContentTargetPromptListSchema = z
  .array(ContentTargetPromptSchema)
  .max(CONTENT_TARGET_PROMPT_LIMIT)
  .superRefine((targets, ctx) => {
    const seen = new Set<string>();
    for (const target of targets) {
      if (seen.has(target.prompt_id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `duplicate prompt_id: ${target.prompt_id}`,
        });
        return;
      }
      seen.add(target.prompt_id);
    }
  });

export interface ContentTargetView extends ContentTargetPrompt {
  source: "auto" | "manual";
}

const title = z.string().trim().min(1, "title is required").max(200);
const topic = z.string().trim().min(1, "topic is required").max(500);
const goal = z.string().trim().min(1, "goal is required").max(2_000);
const summary = z.string().trim().max(5_000);
const bodyMarkdown = z.string().max(200_000);
const metaTitle = z.string().trim().max(120);
const metaDescription = z.string().trim().max(320);
// 이 콘텐츠가 공략하는 가치 축 id — 비면 미지정. 축 정의는 value-axes-contracts.
const targetAxis = z
  .string()
  .trim()
  .max(32)
  .refine((value) => value === "" || /^[a-z][a-z0-9_]{1,31}$/.test(value), {
    message: "target_axis must be a lowercase axis id",
  });
// 발행 파일 경로와 공개 URL에 그대로 들어간다 — DB 제약과 동일한 규칙.
const contentSlug = z
  .string()
  .trim()
  .max(80)
  .refine((value) => value === "" || /^[a-z0-9]+(-[a-z0-9]+)*$/.test(value), {
    message: "slug must be lowercase letters, digits and hyphens",
  });
const publishedUrl = z
  .string()
  .trim()
  .min(1)
  .max(2_048)
  .url()
  .refine((value) => value.startsWith("https://") || value.startsWith("http://"), {
    message: "published_url must use http or https",
  })
  .nullable();

export const ContentCreateRequestSchema = z
  .object({
    title,
    topic,
    content_type: ContentTypeSchema,
    length: ContentLengthSchema,
    goal,
    target_axis: targetAxis.optional(),
    target_prompts: ContentTargetPromptListSchema.optional(),
  })
  .strict();

const mutableContentShape = {
  title: title.optional(),
  topic: topic.optional(),
  content_type: ContentTypeSchema.optional(),
  length: ContentLengthSchema.optional(),
  goal: goal.optional(),
  summary: summary.optional(),
  body_markdown: bodyMarkdown.optional(),
  meta_title: metaTitle.optional(),
  meta_description: metaDescription.optional(),
  slug: contentSlug.optional(),
  target_axis: targetAxis.optional(),
  status: ContentStatusSchema.optional(),
  published_url: publishedUrl.optional(),
};

export const ContentUpdateRequestSchema = z
  .object({
    id: z.string().uuid(),
    version: z.number().int().positive(),
    ...mutableContentShape,
  })
  .strict()
  .refine(
    (value) => Object.keys(value).some((key) => key !== "id" && key !== "version"),
    { message: "at least one mutable field is required" },
  );

export const ContentPatchSchema = z
  .object(mutableContentShape)
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "at least one mutable field is required",
  });

/** 이미지 프롬프트 한 건. prompt 만 의료 판정 대상이고, avoid 는 고정 금지 지시다. */
export const ClinicImagePromptSchema = z
  .object({
    slot: z.enum(["hero", "section"]),
    caption: z.string(),
    prompt: z.string(),
    avoid: z.string(),
  })
  .strict();

export type ClinicImagePrompt = z.infer<typeof ClinicImagePromptSchema>;

export const ContentItemSchema = z
  .object({
    id: z.string().uuid(),
    brand_slug: z.string().min(1).max(63),
    title,
    topic,
    content_type: ContentTypeSchema,
    length: ContentLengthSchema,
    goal,
    status: ContentStatusSchema,
    summary,
    body_markdown: bodyMarkdown,
    meta_title: metaTitle,
    meta_description: metaDescription,
    slug: contentSlug,
    target_axis: targetAxis,
    published_url: publishedUrl,
    created_by: ContentActorIdSchema,
    updated_by: ContentActorIdSchema.nullable(),
    version: z.number().int().positive(),
    created_at: z.string(),
    updated_at: z.string(),
    // 월간 일괄 생성(0024). 일반 콘텐츠는 모두 null 이다.
    content_kind: z.enum(["gap", "strength"]).nullable().optional(),
    rationale: z.string().nullable().optional(),
    image_prompts: z.array(ClinicImagePromptSchema).nullable().optional(),
    batch_month: z.string().nullable().optional(),
    batch_slate_id: z.string().nullable().optional(),
    visible_at: z.string().nullable().optional(),
    qa_passed_version: z.number().int().nullable().optional(),
  })
  .strict();

export type ContentCreateRequest = z.infer<typeof ContentCreateRequestSchema>;
export type ContentUpdateRequest = z.infer<typeof ContentUpdateRequestSchema>;
export type ContentPatch = z.infer<typeof ContentPatchSchema>;
export type ContentItem = z.infer<typeof ContentItemSchema>;
export type ContentViewItem = Omit<
  ContentItem,
  "created_by" | "updated_by" | "goal" | "qa_passed_version" | "batch_slate_id"
> & {
  goal: string | null;
  /** 운영자 화면 전용. 월간 글의 판정 표시가 현재 판과 맞는가. */
  batch_judged?: boolean;
};

export const CUSTOMER_VISIBLE_CONTENT_STATUSES: readonly ContentStatus[] = [
  "review",
  "approved",
  "published",
];

/** 월간 글의 현재 판이 의료 판정을 받았는가. 글자가 바뀌면 DB 트리거가 표시를 따라 올리지 않아 false 가 된다. */
export function isBatchItemJudged(
  item: Pick<ContentItem, "status" | "version" | "qa_passed_version">,
): boolean {
  return item.status !== "cancelled" && item.qa_passed_version === item.version;
}

/**
 * 고객 화면 노출 판정. 월간 일괄 생성 글은 8편이 모두 통과해 함께 공개되기 전까지(visible_at),
 * 그리고 공개 뒤 고쳐져 다시 판정받기 전까지 상태와 무관하게 보이지 않는다. 고객용 조회는 모두 이 함수를 거친다.
 */
export function isContentVisibleToCustomer(
  item: Pick<ContentItem, "status" | "version" | "qa_passed_version" | "batch_month" | "visible_at">,
): boolean {
  if (item.batch_month && (!item.visible_at || !isBatchItemJudged(item))) return false;
  return CUSTOMER_VISIBLE_CONTENT_STATUSES.includes(item.status);
}

/** Remove internal actor ids, and hide the operator brief from customer views. */
export function toContentViewItem(
  item: ContentItem,
  includeInternal: boolean,
): ContentViewItem {
  const {
    created_by: _createdBy,
    updated_by: _updatedBy,
    qa_passed_version: _qaPassedVersion,
    batch_slate_id: _batchSlateId,
    ...view
  } = item;
  return {
    ...view,
    goal: includeInternal ? item.goal : null,
    ...(includeInternal && item.batch_month ? { batch_judged: isBatchItemJudged(item) } : {}),
  };
}

/** 승인 정책 화면 상태 — 서버(lib/content/approval)가 계산해 클라이언트에 내려준다. */
export interface ContentApprovalView {
  /** approval_mode 컬럼 존재 여부 — false 면 자동 승인 없이 버튼 승인만 동작 */
  available: boolean;
  /** review 상태 아이템의 자동 승인 예정 시각 (ISO) */
  autoApproveAtByItem: Record<string, string>;
}

export interface ContentFilterQuery {
  eq(column: string, value: unknown): this;
}

/** Apply the tenant boundary before any item/version selector. */
export function scopeContentBrandQuery<T extends ContentFilterQuery>(
  query: T,
  brand: string,
): T {
  return query.eq("brand_slug", brand);
}

/** Apply brand first, then the server-owned item id. */
export function scopeContentItemQuery<T extends ContentFilterQuery>(
  query: T,
  brand: string,
  id: string,
): T {
  return scopeContentBrandQuery(query, brand).eq("id", id);
}

/** Apply brand and item identity before the optimistic-lock version. */
export function scopeContentVersionedQuery<T extends ContentFilterQuery>(
  query: T,
  brand: string,
  id: string,
  version: number,
): T {
  return scopeContentItemQuery(query, brand, id).eq("version", version);
}

export const CONTENT_STATUS_TRANSITIONS: Readonly<
  Record<ContentStatus, readonly ContentStatus[]>
> = {
  requested: ["drafting", "cancelled"],
  drafting: ["review", "cancelled"],
  review: ["drafting", "approved", "cancelled"],
  approved: ["drafting", "published", "cancelled"],
  published: [],
  cancelled: ["requested"],
};

export function canTransitionContentStatus(
  from: ContentStatus,
  to: ContentStatus,
): boolean {
  return CONTENT_STATUS_TRANSITIONS[from].includes(to);
}

export class ContentStatusTransitionError extends Error {
  readonly code = "invalid_content_status_transition";

  constructor(
    readonly from: ContentStatus,
    readonly to: ContentStatus,
  ) {
    super(`content status cannot transition from ${from} to ${to}`);
    this.name = "ContentStatusTransitionError";
  }
}

export function assertContentStatusTransition(
  from: ContentStatus,
  to: ContentStatus,
): void {
  if (!canTransitionContentStatus(from, to)) {
    throw new ContentStatusTransitionError(from, to);
  }
}

const DOCUMENT_FIELDS = [
  "title",
  "topic",
  "content_type",
  "length",
  "goal",
  "summary",
  "body_markdown",
  "meta_title",
  "meta_description",
  "slug",
  "target_axis",
] as const satisfies readonly (keyof ContentPatch)[];

export class ContentMutationNotAllowedError extends Error {
  readonly code = "content_fields_locked";

  constructor(readonly status: ContentStatus) {
    super(`content fields are locked while status is ${status}`);
    this.name = "ContentMutationNotAllowedError";
  }
}

export const BATCH_CONTENT_LOCKED_MESSAGE =
  "월간 글은 직접 고치거나 다시 생성할 수 없습니다. 문제가 있으면 작업을 취소하세요. 판정 표시가 어긋나 숨겨진 글은 '다시 판정'으로 복구합니다.";

/** 월간 일괄 글을 고치면 의료 판정이 무효가 되어 고객에게서 사라진다. 그래서 운영자도 취소·다시 판정만 한다. */
export class ContentBatchLockedError extends Error {
  readonly code = "batch_content_locked";

  constructor() {
    super(BATCH_CONTENT_LOCKED_MESSAGE);
    this.name = "ContentBatchLockedError";
  }
}

export function assertBatchItemNotLocked(
  item: Pick<ContentItem, "batch_month">,
  patch?: ContentPatch,
): void {
  if (!item.batch_month) return;
  const cancelOnly = patch && patch.status === "cancelled" && Object.keys(patch).length === 1;
  if (!cancelOnly) throw new ContentBatchLockedError();
}

export class ContentTransitionPreconditionError extends Error {
  readonly code = "content_transition_precondition";

  constructor(readonly reason: "body_required" | "published_url_required") {
    super(`content transition requires ${reason}`);
    this.name = "ContentTransitionPreconditionError";
  }
}

/**
 * Keep review/approval meaningful even when the route is called directly:
 * workflow moves are status-only, reviewed copy is immutable, and publishing
 * requires both a non-empty body and a public URL.
 */
export function assertContentMutationAllowed(
  current: Pick<ContentItem, "status" | "body_markdown" | "published_url">,
  patch: ContentPatch,
): void {
  const keys = Object.keys(patch) as Array<keyof ContentPatch>;

  if (patch.status !== undefined) {
    if (keys.length !== 1) {
      throw new ContentMutationNotAllowedError(current.status);
    }
    assertContentStatusTransition(current.status, patch.status);
    if (
      ["review", "approved", "published"].includes(patch.status) &&
      !current.body_markdown.trim()
    ) {
      throw new ContentTransitionPreconditionError("body_required");
    }
    if (patch.status === "published" && !current.published_url) {
      throw new ContentTransitionPreconditionError("published_url_required");
    }
    return;
  }

  const allowed =
    current.status === "requested" || current.status === "drafting"
      ? DOCUMENT_FIELDS
      : current.status === "approved"
        ? (["published_url"] as const)
        : ([] as const);
  if (keys.some((key) => !allowed.includes(key as never))) {
    throw new ContentMutationNotAllowedError(current.status);
  }
}
