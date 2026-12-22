import { randomBytes } from "node:crypto";
import { getServiceClient, supabaseEnabled } from "../supabase";
import { getPrompts, type PromptItem } from "../prompts";
import { langFromPromptId } from "../engines";
import { getOnboardingRow, OnboardingStorageUnavailableError } from "./index";
import type { OnboardingView } from "./contracts";
import type { ApprovalResult } from "./prompts-approval";

/**
 * 질문 확인 단계에서 고객이 직접 하는 일: 문장 고치기, 빼기(비활성), 한 개 더하기.
 * prompts_review 이고 prompts_locked_at 이 비어 있을 때만 된다. 30개는 여기서 강제하지 않고 승인 시점에 확인한다.
 */

import { MAX_PROMPT_CHARS, MIN_PROMPT_CHARS } from "./prompt-limits";
export { MAX_PROMPT_CHARS, MIN_PROMPT_CHARS };
/** 한 번에 너무 많이 늘리지 못하게 하는 상한(승인은 정확히 30개). */
export const MAX_ACTIVE_PROMPTS = 60;

export type ReviewInput =
  | { action: "edit"; prompt_id: string; prompt_text: string }
  | { action: "deactivate"; prompt_id: string }
  | { action: "add"; prompt_text: string };

type Row = Pick<PromptItem, "prompt_id" | "prompt_text" | "active"> &
  Partial<Pick<PromptItem, "category_code" | "target_competitor">>;

export interface ReviewDeps {
  read: (brand: string) => Promise<OnboardingView | null>;
  listPrompts: (brand: string) => Promise<Row[]>;
  updatePrompt: (brand: string, promptId: string, patch: Record<string, unknown>) => Promise<Row | null>;
  insertPrompt: (brand: string, row: Record<string, unknown>) => Promise<Row>;
  newId: () => string;
}

export const defaultReviewDeps: ReviewDeps = {
  read: getOnboardingRow,
  listPrompts: getPrompts,
  updatePrompt: async (brand, promptId, patch) => {
    if (!supabaseEnabled()) throw new OnboardingStorageUnavailableError();
    const { data, error } = await getServiceClient()
      .from("prompts")
      .update(patch)
      .eq("brand_slug", brand)
      .eq("prompt_id", promptId)
      .select("*")
      .maybeSingle();
    if (error) throw new OnboardingStorageUnavailableError(error);
    return (data as Row | null) ?? null;
  },
  insertPrompt: async (brand, row) => {
    if (!supabaseEnabled()) throw new OnboardingStorageUnavailableError();
    const { data, error } = await getServiceClient()
      .from("prompts")
      .insert({ ...row, brand_slug: brand })
      .select("*")
      .single();
    if (error) throw new OnboardingStorageUnavailableError(error);
    return data as Row;
  },
  newId: () => `CUSTOMER-${randomBytes(4).toString("hex")}`,
};

/** 줄바꿈·탭은 공백으로, 나머지 제어문자는 지우고, 공백을 하나로 모은다. */
export function cleanPromptText(text: string): string {
  return String(text ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\p{Cc}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function compareKey(text: string): string {
  return cleanPromptText(text).normalize("NFKC").toLowerCase();
}

function fail(status: ApprovalResult["status"] | 400, error: string, extra: Record<string, unknown> = {}) {
  return { status, body: { error, ...extra } } as { status: number; body: Record<string, unknown> };
}

/** 이름이 빠져 의미가 달라질 때 경고만 한다(막지 않는다). */
function warningsFor(row: Row, text: string, brandName: string): string[] {
  const out: string[] = [];
  const lowered = text.toLowerCase();
  if (row.category_code === "BRAND_ONLY" && brandName && !lowered.includes(brandName.toLowerCase())) {
    out.push(`이 질문은 '${brandName}'을 직접 묻는 질문인데 병원 이름이 빠졌습니다.`);
  }
  if ((row.category_code === "COMP_ONLY" || row.category_code === "H2H") && row.target_competitor) {
    if (!lowered.includes(String(row.target_competitor).toLowerCase())) {
      out.push(`이 질문은 '${row.target_competitor}'을 언급하는 질문인데 이름이 빠졌습니다.`);
    }
  }
  return out;
}

export async function reviewPrompts(
  brand: string,
  input: ReviewInput,
  deps: ReviewDeps = defaultReviewDeps,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const view = await deps.read(brand);
  if (!view) return fail(404, "onboarding_not_found");
  if (view.prompts_locked_at) return fail(409, "prompts_locked");
  if (view.status !== "prompts_review") return fail(409, "prompts_not_editable");

  const action = (input as { action?: unknown })?.action;
  if (action !== "edit" && action !== "deactivate" && action !== "add") return fail(400, "invalid_action");

  const all = await deps.listPrompts(brand);
  const active = all.filter((p) => p.active !== false);

  let text = "";
  if (input.action !== "deactivate") {
    text = cleanPromptText(input.prompt_text);
    if (text.length < MIN_PROMPT_CHARS || text.length > MAX_PROMPT_CHARS) {
      return fail(400, "prompt_text_length", { min: MIN_PROMPT_CHARS, max: MAX_PROMPT_CHARS });
    }
    const key = compareKey(text);
    const selfId = input.action === "edit" ? input.prompt_id : null;
    if (active.some((p) => p.prompt_id !== selfId && compareKey(p.prompt_text) === key)) {
      return fail(422, "prompt_duplicate");
    }
  }

  if (input.action === "add") {
    if (active.length >= MAX_ACTIVE_PROMPTS) return fail(422, "prompt_limit", { max: MAX_ACTIVE_PROMPTS });
    const id = deps.newId();
    const created = await deps.insertPrompt(brand, {
      prompt_id: id,
      category_code: "NEUTRAL",
      category: "중립",
      subcategory: "CUSTOMER",
      prompt_text: text,
      target_competitor: "",
      persona: "",
      change_note: "고객 추가",
      intent_id: id,
      intent_source: "CUSTOMER",
      source_volume: null,
      is_longtail: false,
      lang: langFromPromptId(id),
      value_axis: "",
      active: true,
    });
    return { status: 200, body: { ok: true, prompt: created, active_count: active.length + 1, warnings: [] } };
  }

  const target = all.find((p) => p.prompt_id === input.prompt_id);
  if (!target) return fail(404, "prompt_not_found");

  if (input.action === "deactivate") {
    if (target.active === false) return { status: 200, body: { ok: true, active_count: active.length, warnings: [] } };
    await deps.updatePrompt(brand, target.prompt_id, { active: false });
    return { status: 200, body: { ok: true, active_count: active.length - 1, warnings: [] } };
  }

  if (target.active === false) return fail(404, "prompt_not_found");
  const updated = await deps.updatePrompt(brand, target.prompt_id, { prompt_text: text, change_note: "고객 수정" });
  return {
    status: 200,
    body: { ok: true, prompt: updated, active_count: active.length, warnings: warningsFor(target, text, view.display_name) },
  };
}
