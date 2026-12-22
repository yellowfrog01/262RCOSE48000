import { getPrompts, type PromptItem } from "../prompts";
import type { OnboardingStatus, OnboardingView } from "./contracts";
import {
  OnboardingTransitionConflictError,
  getOnboardingRow,
  transitionOnboarding,
} from "./index";

/**
 * 질문 확인(명시 승인). 첫 유료 측정은 고객이 이 버튼을 누른 뒤에만 시작한다.
 * 시간이 지나도 자동으로 넘어가지 않는다 — 재촉은 ops/tick.py 가 메일로만 한다.
 */

import { CLINIC_PROMPT_COUNT } from "./prompt-limits";
export { CLINIC_PROMPT_COUNT };

export interface ApprovalResult {
  status: 200 | 404 | 409 | 422;
  body: Record<string, unknown>;
}

export interface ApprovalDeps {
  read: (brand: string) => Promise<OnboardingView | null>;
  listPrompts: (brand: string) => Promise<Pick<PromptItem, "prompt_id" | "prompt_text" | "active">[]>;
  /** 조건부 업데이트. 상태·버전이 어긋나면 null. */
  transition: (
    brand: string,
    from: OnboardingStatus[],
    to: OnboardingStatus,
    version: number,
    patch: Record<string, unknown>,
  ) => Promise<OnboardingView | null>;
  now: () => Date;
}

export const defaultApprovalDeps: ApprovalDeps = {
  read: getOnboardingRow,
  listPrompts: getPrompts,
  transition: async (brand, from, to, version, patch) => {
    try {
      return await transitionOnboarding(brand, from, to, version, patch);
    } catch (error) {
      if (error instanceof OnboardingTransitionConflictError) return null;
      throw error;
    }
  },
  now: () => new Date(),
};

function normalizeText(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

export type PromptSetCheck =
  | { ok: true }
  | { ok: false; error: "prompt_count" | "prompt_duplicate"; active: number; duplicates?: string[] };

/** 활성 질문이 정확히 30개이고 같은 질문이 없어야 승인할 수 있다. */
export function validatePromptSet(
  prompts: Pick<PromptItem, "prompt_id" | "prompt_text" | "active">[],
): PromptSetCheck {
  const active = prompts.filter((prompt) => prompt.active !== false);
  if (active.length !== CLINIC_PROMPT_COUNT) {
    return { ok: false, error: "prompt_count", active: active.length };
  }
  const seenText = new Map<string, string>();
  const seenId = new Set<string>();
  const duplicates: string[] = [];
  for (const prompt of active) {
    const key = normalizeText(prompt.prompt_text);
    if (seenText.has(key) || seenId.has(prompt.prompt_id)) duplicates.push(prompt.prompt_id);
    seenText.set(key, prompt.prompt_id);
    seenId.add(prompt.prompt_id);
  }
  if (duplicates.length > 0) {
    return { ok: false, error: "prompt_duplicate", active: active.length, duplicates };
  }
  return { ok: true };
}

const ALREADY_APPROVED: OnboardingStatus[] = ["audit_ready", "auditing", "gate", "held", "live"];

function alreadyApproved(view: OnboardingView): boolean {
  return ALREADY_APPROVED.includes(view.status) && view.prompts_approval_mode === "explicit";
}

export async function approvePrompts(
  brand: string,
  version: number,
  deps: ApprovalDeps = defaultApprovalDeps,
): Promise<ApprovalResult> {
  const current = await deps.read(brand);
  if (!current) return { status: 404, body: { error: "onboarding_not_found" } };
  // 더블클릭·재시도: 이미 눌렸으면 아무것도 바꾸지 않고 성공으로 답한다.
  if (alreadyApproved(current)) return { status: 200, body: { ok: true, already: true, state: current } };
  if (current.status !== "prompts_review") {
    return { status: 409, body: { error: "onboarding_transition_conflict" } };
  }

  const check = validatePromptSet(await deps.listPrompts(brand));
  if (!check.ok) return { status: 422, body: check };

  const stamp = deps.now().toISOString();
  const next = await deps.transition(brand, ["prompts_review"], "audit_ready", version, {
    prompts_approval_mode: "explicit",
    prompts_approved_at: stamp,
    prompts_locked_at: stamp,
  });
  if (next) return { status: 200, body: { ok: true, state: next } };

  // 조건부 업데이트가 졌다: 병렬 요청이 먼저 승인했는지 확인한다.
  const after = await deps.read(brand);
  if (after && alreadyApproved(after)) return { status: 200, body: { ok: true, already: true, state: after } };
  return { status: 409, body: { error: "onboarding_transition_conflict" } };
}

/** 승인 뒤에는 누구도(고객·운영자 모두) 질문을 바꾸지 못한다. 온보딩 행이 없는 기존 브랜드는 막지 않는다. */
export async function guardPromptMutation(
  brand: string,
  deps: Pick<ApprovalDeps, "read"> = defaultApprovalDeps,
): Promise<ApprovalResult | null> {
  const view = await deps.read(brand);
  if (view?.prompts_locked_at) {
    return { status: 409, body: { error: "prompts_locked" } };
  }
  return null;
}
