import type { SupabaseClient } from "@supabase/supabase-js";
import { isValidSlug } from "../paths";
import { getServiceClient, supabaseEnabled } from "../supabase";
import {
  ContentActorIdSchema,
  ContentCreateRequestSchema,
  ContentItemSchema,
  ContentPatchSchema,
  ContentUpdateRequestSchema,
  ContentMutationNotAllowedError,
  assertBatchItemNotLocked,
  assertContentMutationAllowed,
  isContentVisibleToCustomer,
  scopeContentBrandQuery,
  scopeContentItemQuery,
  scopeContentVersionedQuery,
  type ClinicImagePrompt,
  type ContentCreateRequest,
  type ContentItem,
  type ContentUpdateRequest,
} from "./contracts";
import type {
  ContentExecutionUsage,
  GeneratedContentDraft,
} from "./execution-contracts";

const CONTENT_COLUMNS = [
  "id",
  "brand_slug",
  "title",
  "topic",
  "content_type",
  "length",
  "goal",
  "status",
  "summary",
  "body_markdown",
  "meta_title",
  "meta_description",
  "slug",
  "target_axis",
  "published_url",
  "created_by",
  "updated_by",
  "version",
  "created_at",
  "updated_at",
  "content_kind",
  "rationale",
  "image_prompts",
  "batch_month",
  "batch_slate_id",
  "visible_at",
  "qa_passed_version",
].join(",");

type SupabaseError = { code?: string; message?: string };

function isMissingContentTable(error: unknown): boolean {
  const candidate = error as SupabaseError;
  const message = String(candidate?.message ?? "").toLowerCase();
  return (
    candidate?.code === "42P01" ||
    candidate?.code === "PGRST204" ||
    candidate?.code === "PGRST205" ||
    (message.includes("content_items") &&
      (message.includes("does not exist") || message.includes("schema cache")))
  );
}

export class ContentStorageUnavailableError extends Error {
  readonly code = "content_storage_unavailable";

  constructor(cause?: unknown) {
    super("content workflow storage is unavailable", { cause });
    this.name = "ContentStorageUnavailableError";
  }
}

export class ContentNotFoundError extends Error {
  readonly code = "content_not_found";

  constructor() {
    super("content item not found");
    this.name = "ContentNotFoundError";
  }
}

export class ContentVersionConflictError extends Error {
  readonly code = "content_version_conflict";

  constructor() {
    super("content item changed since it was loaded");
    this.name = "ContentVersionConflictError";
  }
}

export class ContentWriteError extends Error {
  readonly code = "content_write_failed";

  constructor(cause?: unknown) {
    super("content item could not be saved", { cause });
    this.name = "ContentWriteError";
  }
}

export interface ContentListResult {
  availability: boolean;
  items: ContentItem[];
}

export type ContentGenerationChangeSource =
  | "ai_generation"
  | "ai_revision";

function requireBrand(brand: string): void {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
}

function requireStorage(): void {
  if (!supabaseEnabled()) throw new ContentStorageUnavailableError();
}

function serviceClientForWrite(): SupabaseClient {
  requireStorage();
  return getServiceClient();
}

function parseContentItem(value: unknown): ContentItem {
  return ContentItemSchema.parse(value);
}

function throwWriteFailure(error: unknown): never {
  if (isMissingContentTable(error)) {
    throw new ContentStorageUnavailableError(error);
  }
  throw new ContentWriteError(error);
}

/**
 * List one brand's content items. A not-yet-applied migration is represented
 * as availability=false so a read-only page can render an explicit empty
 * state without falling back to another tenant or local files.
 */
export async function listContentItems(
  brand: string,
  client?: Pick<SupabaseClient, "from">,
): Promise<ContentListResult> {
  requireBrand(brand);
  if (!client && !supabaseEnabled()) return { availability: false, items: [] };

  const query = (client ?? getServiceClient())
    .from("content_items")
    .select(CONTENT_COLUMNS);
  const { data, error } = await scopeContentBrandQuery(query, brand).order(
    "updated_at",
    { ascending: false },
  );

  if (error) {
    if (isMissingContentTable(error)) return { availability: false, items: [] };
    throw new ContentStorageUnavailableError(error);
  }

  return {
    availability: true,
    items: (data ?? []).map(parseContentItem),
  };
}

/** 고객이 볼 수 있는 글만. 숨겨진 월간 일괄 생성 글은 여기서 빠진다. */
export async function listCustomerContentItems(
  brand: string,
  list: (brand: string) => Promise<ContentListResult> = (b) => listContentItems(b),
): Promise<ContentListResult> {
  const result = await list(brand);
  return { ...result, items: result.items.filter(isContentVisibleToCustomer) };
}

export async function getContentItem(
  brand: string,
  id: string,
  client: Pick<SupabaseClient, "from"> = serviceClientForWrite(),
): Promise<ContentItem> {
  requireBrand(brand);
  const query = client
    .from("content_items")
    .select(CONTENT_COLUMNS);
  const { data, error } = await scopeContentItemQuery(
    query,
    brand,
    id,
  ).maybeSingle();

  if (error) {
    if (isMissingContentTable(error)) {
      throw new ContentStorageUnavailableError(error);
    }
    throw new ContentWriteError(error);
  }
  if (!data) throw new ContentNotFoundError();
  return parseContentItem(data);
}

/** Create a server-owned requested item for one brand. */
export async function createContentItem(
  brand: string,
  actorId: string,
  input: ContentCreateRequest,
): Promise<ContentItem> {
  requireBrand(brand);
  requireStorage();
  const actor = ContentActorIdSchema.parse(actorId);
  // target_prompts is persisted separately (content_item_prompt_targets) by
  // the caller after the row exists; it must not reach this insert.
  const { target_prompts: _targetPrompts, ...safeInput } =
    ContentCreateRequestSchema.parse(input);

  const { data, error } = await getServiceClient()
    .from("content_items")
    .insert({
      brand_slug: brand,
      ...safeInput,
      status: "requested",
      summary: "",
      body_markdown: "",
      meta_title: "",
      meta_description: "",
      slug: "",
      target_axis: safeInput.target_axis ?? "",
      published_url: null,
      created_by: actor,
      updated_by: null,
      version: 1,
      last_change_source: "manual",
    })
    .select(CONTENT_COLUMNS)
    .single();

  if (error) throwWriteFailure(error);
  if (!data) throw new ContentWriteError();
  return parseContentItem(data);
}

export interface BatchContentItemInput extends Omit<ContentCreateRequest, "target_prompts"> {
  target_axis: string;
  content_kind: "gap" | "strength";
  rationale: string;
  batch_month: string;
  batch_slate_id: string;
}

/**
 * 월간 일괄 생성 행을 만든다. (brand, batch_month, batch_slate_id) 유일 색인이 중복을 막으므로
 * 재실행이나 동시 실행이면 이미 있는 행을 돌려준다.
 */
export async function createBatchContentItem(
  brand: string,
  actorId: string,
  input: BatchContentItemInput,
  client: Pick<SupabaseClient, "from"> = serviceClientForWrite(),
): Promise<{ item: ContentItem; created: boolean }> {
  requireBrand(brand);
  const actor = ContentActorIdSchema.parse(actorId);
  const { data, error } = await client
    .from("content_items")
    .insert({
      brand_slug: brand,
      ...input,
      status: "requested",
      summary: "",
      body_markdown: "",
      meta_title: "",
      meta_description: "",
      slug: "",
      published_url: null,
      created_by: actor,
      updated_by: null,
      version: 1,
      last_change_source: "manual",
    })
    .select(CONTENT_COLUMNS)
    .single();
  if (!error && data) return { item: parseContentItem(data), created: true };
  if ((error as SupabaseError | null)?.code !== "23505") {
    throwWriteFailure(error);
  }
  const existing = await client
    .from("content_items")
    .select(CONTENT_COLUMNS)
    .eq("brand_slug", brand)
    .eq("batch_month", input.batch_month)
    .eq("batch_slate_id", input.batch_slate_id)
    .single();
  if (existing.error || !existing.data) throwWriteFailure(existing.error);
  return { item: parseContentItem(existing.data), created: false };
}

/**
 * 통과한 글의 본문·이미지 프롬프트·판정 표시를 저장하고 실행 원장을 닫는다. 한 트랜잭션이라
 * 표시 없는 본문이나 본문 없는 표시가 남지 않는다.
 */
export async function completeBatchContentItem(
  args: {
    brand: string;
    actorId: string;
    id: string;
    expectedVersion: number;
    runId: string;
    draft: GeneratedContentDraft;
    imagePrompts: readonly ClinicImagePrompt[];
    usage: ContentExecutionUsage;
    outputHash: string;
  },
  client: Pick<SupabaseClient, "rpc"> = serviceClientForWrite(),
): Promise<ContentItem> {
  requireBrand(args.brand);
  const actor = ContentActorIdSchema.parse(args.actorId);
  const { data, error } = await client
    .rpc("complete_batch_content_generation", {
      p_brand_slug: args.brand,
      p_item_id: args.id,
      p_expected_version: args.expectedVersion,
      p_actor_id: actor,
      p_run_id: args.runId,
      p_title: args.draft.title,
      p_summary: args.draft.summary,
      p_body_markdown: args.draft.body_markdown,
      p_image_prompts: args.imagePrompts,
      p_input_tokens: args.usage.input_tokens,
      p_output_tokens: args.usage.output_tokens,
      p_cost_usd: args.usage.cost_usd,
      p_output_sha256: args.outputHash,
    })
    .select(CONTENT_COLUMNS)
    .single();
  if (error) {
    if (String((error as SupabaseError).message ?? "").includes("content_version_conflict")) {
      throw new ContentVersionConflictError();
    }
    throwWriteFailure(error);
  }
  if (!data) throw new ContentWriteError();
  return parseContentItem(data);
}

/** 달의 8칸을 한 트랜잭션으로 공개하고 새로 공개한 글 수를 돌려준다. 준비가 안 됐으면 아무것도 바꾸지 않고 던진다. */
export async function revealContentBatch(
  brand: string,
  month: string,
  client: Pick<SupabaseClient, "rpc"> = serviceClientForWrite(),
): Promise<number> {
  requireBrand(brand);
  const { data, error } = await client.rpc("reveal_content_batch", {
    p_brand_slug: brand,
    p_batch_month: month,
  });
  if (error) throwWriteFailure(error);
  return Number(data);
}

/** 다시 판정을 통과한 월간 글에 표시를 찍는다. 그 사이 글이 바뀌었으면 ContentVersionConflictError. */
export async function markBatchContentJudged(
  brand: string,
  actorId: string,
  id: string,
  expectedVersion: number,
  client: Pick<SupabaseClient, "rpc"> = serviceClientForWrite(),
): Promise<ContentItem> {
  requireBrand(brand);
  const { data, error } = await client
    .rpc("mark_batch_content_judged", {
      p_brand_slug: brand,
      p_item_id: id,
      p_expected_version: expectedVersion,
      p_actor_id: ContentActorIdSchema.parse(actorId),
    })
    .select(CONTENT_COLUMNS)
    .single();
  if (error) {
    if (String((error as SupabaseError).message ?? "").includes("content_version_conflict")) {
      throw new ContentVersionConflictError();
    }
    throwWriteFailure(error);
  }
  if (!data) throw new ContentWriteError();
  return parseContentItem(data);
}

/**
 * Update one brand-scoped row. The read validates the requested state
 * transition; the write repeats brand/id/version filters so a concurrent
 * update cannot be overwritten.
 */
export async function updateContentItem(
  brand: string,
  actorId: string,
  input: ContentUpdateRequest,
): Promise<ContentItem> {
  requireBrand(brand);
  requireStorage();
  const actor = ContentActorIdSchema.parse(actorId);
  const safeInput = ContentUpdateRequestSchema.parse(input);
  const { id, version, ...requestPatch } = safeInput;
  const safePatch = ContentPatchSchema.parse(requestPatch);
  const client = getServiceClient();

  const readQuery = client
    .from("content_items")
    .select(CONTENT_COLUMNS);
  const { data: currentData, error: readError } = await scopeContentItemQuery(
    readQuery,
    brand,
    id,
  ).maybeSingle();

  if (readError) {
    if (isMissingContentTable(readError)) {
      throw new ContentStorageUnavailableError(readError);
    }
    throw new ContentWriteError(readError);
  }
  if (!currentData) throw new ContentNotFoundError();

  const current = parseContentItem(currentData);
  if (current.version !== version) throw new ContentVersionConflictError();
  assertBatchItemNotLocked(current, safePatch);
  assertContentMutationAllowed(current, safePatch);

  const updateQuery = client
    .from("content_items")
    .update({
      ...safePatch,
      updated_by: actor,
      version: version + 1,
      last_change_source: "manual",
    });
  const { data: updatedData, error: updateError } = await scopeContentVersionedQuery(
    updateQuery,
    brand,
    id,
    version,
  )
    .select(CONTENT_COLUMNS)
    .maybeSingle();

  if (updateError) throwWriteFailure(updateError);
  if (!updatedData) throw new ContentVersionConflictError();
  return parseContentItem(updatedData);
}

/**
 * 병원이 글을 올린 주소를 기록하거나(null 이면 지움) 한다. 상태는 바꾸지 않는다 — 월간 글은 review 에 머무르고,
 * 그 상태에서는 updateContentItem 이 published_url 쓰기를 막기 때문에 별도 경로다.
 * 본문은 그대로이므로 DB 트리거가 판정 표시를 새 version 으로 올려 글이 고객에게 계속 보인다.
 * 낙관적 잠금(version)에 지면 한 번 다시 읽고 시도한다 — 주소 저장은 몇 번을 해도 같은 결과다.
 */
export async function setBatchPublishedUrl(
  brand: string,
  actorId: string,
  id: string,
  url: string | null,
  client: Pick<SupabaseClient, "from"> = serviceClientForWrite(),
): Promise<ContentItem> {
  requireBrand(brand);
  const actor = ContentActorIdSchema.parse(actorId);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = await getContentItem(brand, id, client);
    if (!current.batch_month) throw new ContentMutationNotAllowedError(current.status);
    if (url === null && current.status === "published") {
      throw new ContentMutationNotAllowedError(current.status);
    }
    const updateQuery = client.from("content_items").update({
      published_url: url,
      updated_by: actor,
      version: current.version + 1,
      last_change_source: "manual",
    });
    const { data, error } = await scopeContentVersionedQuery(
      updateQuery,
      brand,
      id,
      current.version,
    )
      .select(CONTENT_COLUMNS)
      .maybeSingle();
    if (error) throwWriteFailure(error);
    if (data) return parseContentItem(data);
  }
  throw new ContentVersionConflictError();
}

/**
 * Store the generated copy and close its execution ledger in one database
 * transaction. The RPC rolls the content update back if the audit row cannot
 * be completed.
 */
export async function completeGeneratedContentItem(args: {
  brand: string;
  actorId: string;
  id: string;
  expectedVersion: number;
  runId: string;
  draft: GeneratedContentDraft;
  source: ContentGenerationChangeSource;
  usage: ContentExecutionUsage;
  outputHash: string;
}): Promise<ContentItem> {
  requireBrand(args.brand);
  requireStorage();
  const actor = ContentActorIdSchema.parse(args.actorId);
  const { data, error } = await getServiceClient()
    .rpc("complete_content_generation", {
      p_brand_slug: args.brand,
      p_item_id: args.id,
      p_expected_version: args.expectedVersion,
      p_actor_id: actor,
      p_run_id: args.runId,
      p_title: args.draft.title,
      p_summary: args.draft.summary,
      p_body_markdown: args.draft.body_markdown,
      p_change_source: args.source,
      p_input_tokens: args.usage.input_tokens,
      p_output_tokens: args.usage.output_tokens,
      p_cost_usd: args.usage.cost_usd,
      p_output_sha256: args.outputHash,
    })
    .select(CONTENT_COLUMNS)
    .single();

  if (error) {
    const candidate = error as SupabaseError;
    const message = String(candidate.message ?? "");
    if (
      candidate.code === "P0001" &&
      message.includes("content_version_conflict")
    ) {
      throw new ContentVersionConflictError();
    }
    if (
      candidate.code === "PGRST202" ||
      message.includes("complete_content_generation")
    ) {
      throw new ContentStorageUnavailableError(error);
    }
    throwWriteFailure(error);
  }
  if (!data) throw new ContentWriteError();
  return parseContentItem(data);
}
