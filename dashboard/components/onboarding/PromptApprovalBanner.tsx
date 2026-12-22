"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, Clock, Loader2 } from "lucide-react";
import { onboardingCheckingMessage, type OnboardingStatus } from "@/lib/onboarding/contracts";
import { CLINIC_PROMPT_COUNT } from "@/lib/onboarding/prompt-limits";

/**
 * 질문 확인 배너. 고객이 '확인했습니다'를 눌러야만 첫 측정이 시작된다.
 * 시간이 지나도 자동으로 넘어가지 않는다. 승인 뒤에는 질문이 잠긴다.
 */
export function PromptApprovalBanner({
  brand,
  status,
  version,
  canApprove,
  activeCount,
}: {
  brand: string;
  status: OnboardingStatus;
  version: number;
  canApprove: boolean;
  /** 지금 켜져 있는 질문 수. 30개일 때만 확인할 수 있다. */
  activeCount: number;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const countOk = activeCount === CLINIC_PROMPT_COUNT;

  async function approve() {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/brands/${encodeURIComponent(brand)}/onboarding/prompts-approve`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ version }),
        },
      );
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(
          body?.error === "onboarding_transition_conflict"
            ? "상태가 바뀌었습니다 — 새로고침해주세요."
            : body?.error === "prompt_count"
              ? `질문이 ${body.active}개입니다. 30개가 되어야 확인할 수 있습니다.`
              : body?.error === "prompt_duplicate"
                ? "같은 질문이 겹쳐 있습니다. 하나만 남겨주세요."
                : "확인에 실패했습니다.",
        );
      }
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const checking = onboardingCheckingMessage(status);
  if (checking) {
    return (
      <div className="mb-4 flex items-center gap-2 rounded-md border border-teal-200 bg-accent-soft px-4 py-3 text-sm text-teal-900">
        <Clock size={15} />
        {checking}
      </div>
    );
  }

  if (status !== "prompts_review") {
    return (
      <div className="mb-4 flex items-center gap-2 rounded-md border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300">
        <CheckCircle2 size={15} />
        질문 검수가 완료됐습니다. 곧 첫 진단이 실행됩니다.
      </div>
    );
  }

  return (
    <div className="mb-4 rounded-md border border-teal-200 bg-accent-soft px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm text-teal-900">
          <div className="font-medium">AI에게 물어볼 진단 질문입니다 — 검토해주세요</div>
          <div className="mt-0.5 flex items-center gap-1 text-xs text-teal-700">
            <Clock size={12} />
            질문 {activeCount}/{CLINIC_PROMPT_COUNT}개 · 아래에서 질문을 고치거나 빼거나 더할 수 있습니다.
            확인 버튼을 누르기 전에는 측정이 시작되지 않고, 누른 뒤에는 질문을 바꿀 수 없습니다
          </div>
        </div>
        {canApprove ? (
          <button
            type="button"
            onClick={approve}
            disabled={busy || !countOk}
            className="inline-flex items-center gap-2 rounded-md bg-accent px-3.5 py-2 text-sm font-medium text-white transition hover:opacity-90 disabled:opacity-50"
          >
            {busy ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
            확인했습니다 — 진단 시작해도 좋아요
          </button>
        ) : null}
      </div>
      {canApprove && !countOk ? (
        <p className="mt-2 text-xs text-amber-700">
          질문이 정확히 {CLINIC_PROMPT_COUNT}개여야 확인할 수 있습니다. 지금 {activeCount}개이니{" "}
          {activeCount > CLINIC_PROMPT_COUNT
            ? `${activeCount - CLINIC_PROMPT_COUNT}개를 빼`
            : `${CLINIC_PROMPT_COUNT - activeCount}개를 더`}
          주세요.
        </p>
      ) : null}
      {error ? <p className="mt-2 text-xs text-red-600">{error}</p> : null}
    </div>
  );
}
