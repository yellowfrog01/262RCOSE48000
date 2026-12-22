import { Card } from "@/components/primitives/Card";
import {
  onboardingCheckingMessage,
  ONBOARDING_STATUS_LABELS,
  type OnboardingView,
} from "@/lib/onboarding/contracts";

/** 고객 입력 단계가 아닐 때의 진행 안내 화면. */
export function OnboardingProgress({
  state,
  isAdmin,
}: {
  state: OnboardingView;
  isAdmin: boolean;
}) {
  const messages: Partial<Record<OnboardingView["status"], string>> = {
    created: "온보딩이 준비되고 있습니다. 잠시 후 다시 확인해주세요.",
    researching:
      "저희가 먼저 공개된 정보를 조사하고 있습니다. 조사가 끝나면 확인 요청을 드릴게요 — 보통 하루 안에 끝납니다.",
    research_failed: isAdmin
      ? "사전 조사가 실패했습니다. 아래 오류를 확인하고 재시도하세요."
      : "조사 준비가 조금 지연되고 있습니다. 준비되면 확인 요청을 드릴게요.",
    operator_confirming:
      "제출해주신 내용을 담당 컨설턴트가 검토하고 있습니다. 검토가 끝나면 AI 진단 질문 검수를 요청드릴게요.",
    generating:
      "제출해주신 내용을 바탕으로 진단 질문을 만들고 있습니다. 준비되면 검수를 요청드릴게요.",
    prompts_review: "진단 질문이 준비됐습니다 — 상단의 '질문 검수'에서 확인해주세요.",
    audit_ready: "질문 검수가 끝났습니다. 곧 첫 진단이 실행됩니다.",
    auditing: "첫 AI 진단이 실행되고 있습니다. 완료되면 대시보드가 열립니다.",
  };
  return (
    <Card className="p-6">
      <h1 className="text-lg font-semibold">
        {ONBOARDING_STATUS_LABELS[state.status]}
      </h1>
      <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-300">
        {onboardingCheckingMessage(state.status) ?? messages[state.status] ?? "진행 중입니다."}
      </p>
      {isAdmin && state.status === "research_failed" && state.research_error ? (
        <div className="mt-4 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          <div className="font-medium">research_error</div>
          <div className="mt-1 whitespace-pre-wrap">{state.research_error}</div>
          <div className="mt-2 text-xs text-red-700 dark:text-red-400">
            재시도: <code>tsx scripts/onboard.ts --research-only {state.brand_slug}</code>
          </div>
        </div>
      ) : null}
      {isAdmin && state.status === "generating" ? (
        <div className="mt-4 rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
          다음 단계(로컬 실행): <code>tsx scripts/onboard-generate.ts --brand {state.brand_slug}</code>
        </div>
      ) : null}
    </Card>
  );
}
