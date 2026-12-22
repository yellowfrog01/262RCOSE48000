import { isValidSlug } from "../paths";
import { getServiceClient, supabaseEnabled } from "../supabase";
import {
  ContentTargetPromptListSchema,
  isContentVisibleToCustomer,
  type ContentStatus,
  type ContentTargetPrompt,
  type ContentTargetView,
} from "./contracts";

export type ContentTargetSource = "auto" | "manual";

const TARGET_COLUMNS = "content_item_id, prompt_id, intent_id, source";

type SupabaseError = { code?: string; message?: string };

function isMissingTargetsTable(error: unknown): boolean {
  const candidate = error as SupabaseError;
  const message = String(candidate?.message ?? "").toLowerCase();
  return (
    candidate?.code === "42P01" ||
    candidate?.code === "PGRST204" ||
    candidate?.code === "PGRST205" ||
    (message.includes("content_item_prompt_targets") &&
      (message.includes("does not exist") || message.includes("schema cache")))
  );
}

function parseTargetRow(row: Record<string, unknown>): ContentTargetView {
  return {
    prompt_id: String(row.prompt_id ?? ""),
    intent_id: String(row.intent_id ?? ""),
    source: row.source === "auto" ? "auto" : "manual",
  };
}

/**
 * Targets for many items at once (one query per page render). A missing
 * 0015 migration degrades to "no targets" instead of breaking the page —
 * the workspace still works, attribution simply stays empty.
 */
export async function listContentTargetsByItem(
  brand: string,
  itemIds: readonly string[],
): Promise<Map<string, ContentTargetView[]>> {
  const result = new Map<string, ContentTargetView[]>();
  if (!isValidSlug(brand) || itemIds.length === 0 || !supabaseEnabled()) {
    return result;
  }
  const { data, error } = await getServiceClient()
    .from("content_item_prompt_targets")
    .select(TARGET_COLUMNS)
    .eq("brand_slug", brand)
    .in("content_item_id", itemIds as string[])
    .order("created_at", { ascending: true });
  if (error) {
    if (isMissingTargetsTable(error)) return result;
    throw error;
  }
  for (const row of (data ?? []) as Record<string, unknown>[]) {
    const itemId = String(row.content_item_id ?? "");
    if (!itemId) continue;
    const list = result.get(itemId) ?? [];
    list.push(parseTargetRow(row));
    result.set(itemId, list);
  }
  return result;
}

export interface TargetingContent {
  id: string;
  title: string;
  status: string;
  published_url: string | null;
  updated_at: string;
  source: ContentTargetSource;
  /** 고객에게 보이면 안 되는 글(제목 포함). 판단은 고객 화면 전체와 같은 isContentVisibleToCustomer 로 한다. */
  hidden_batch: boolean;
}

export function targetingContentFromRow(row: Record<string, unknown>): TargetingContent | null {
  const raw = row.content_items;
  const item = (Array.isArray(raw) ? raw[0] : raw) as Record<string, unknown> | null | undefined;
  if (!item?.id) return null;
  return {
    id: String(item.id),
    title: String(item.title ?? ""),
    status: String(item.status ?? ""),
    published_url: item.published_url == null ? null : String(item.published_url),
    updated_at: String(item.updated_at ?? ""),
    source: row.source === "auto" ? "auto" : "manual",
    hidden_batch: !isContentVisibleToCustomer({
      status: item.status as ContentStatus,
      version: Number(item.version),
      qa_passed_version: item.qa_passed_version == null ? null : Number(item.qa_passed_version),
      batch_month: item.batch_month == null ? null : String(item.batch_month),
      visible_at: item.visible_at == null ? null : String(item.visible_at),
    }),
  };
}

/** Content items (same brand) that target one prompt — the reverse view. */
export async function listContentItemsTargetingPrompt(
  brand: string,
  promptId: string,
): Promise<TargetingContent[]> {
  if (!isValidSlug(brand) || !promptId.trim() || !supabaseEnabled()) return [];
  const { data, error } = await getServiceClient()
    .from("content_item_prompt_targets")
    .select("source, content_items!inner(id, title, status, published_url, updated_at, batch_month, visible_at, version, qa_passed_version)")
    .eq("brand_slug", brand)
    .eq("prompt_id", promptId)
    .order("created_at", { ascending: false });
  if (error) {
    if (isMissingTargetsTable(error)) return [];
    throw error;
  }
  return ((data ?? []) as Array<Record<string, unknown>>).flatMap((row) => targetingContentFromRow(row) ?? []);
}

/**
 * Replace one item's target list. Delete-then-insert keeps the unique
 * constraint simple; the list is small (≤10) and only operators call this.
 * Throws on real storage errors; a missing table surfaces as an error here
 * (unlike reads) because the caller explicitly asked to persist targets.
 */
export async function replaceContentTargets(
  brand: string,
  itemId: string,
  targets: readonly ContentTargetPrompt[],
  source: ContentTargetSource,
): Promise<ContentTargetView[]> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
  const safeTargets = ContentTargetPromptListSchema.parse(targets);
  const client = getServiceClient();

  const { error: deleteError } = await client
    .from("content_item_prompt_targets")
    .delete()
    .eq("brand_slug", brand)
    .eq("content_item_id", itemId);
  if (deleteError) throw deleteError;

  if (safeTargets.length === 0) return [];
  const { data, error } = await client
    .from("content_item_prompt_targets")
    .insert(
      safeTargets.map((target) => ({
        brand_slug: brand,
        content_item_id: itemId,
        prompt_id: target.prompt_id,
        intent_id: target.intent_id,
        source,
      })),
    )
    .select(TARGET_COLUMNS);
  if (error) throw error;
  return ((data ?? []) as Record<string, unknown>[]).map(parseTargetRow);
}

/**
 * Best-effort write used right after content creation: the item must survive
 * even if the 0015 migration is not applied yet, so failures only log.
 */
export async function attachContentTargets(
  brand: string,
  itemId: string,
  targets: readonly ContentTargetPrompt[],
  source: ContentTargetSource,
): Promise<ContentTargetView[]> {
  if (targets.length === 0) return [];
  try {
    return await replaceContentTargets(brand, itemId, targets, source);
  } catch (error) {
    console.error("[content-targets] failed to attach targets", {
      brand,
      itemId,
      error,
    });
    return [];
  }
}
