import { Card } from "@/components/primitives/Card";
import type { OnboardingStatus } from "@/lib/onboarding/contracts";

/**
 * 질문 검수 탭 — 생성 완료 전 안내 카드.
 * 고객 시점에서 운영자 확정·프롬프트 생성은 전부 "질문 준비"다.
 */
export function PromptsPendingCard({ status }: { status: OnboardingStatus }) {
  const beforeSubmit =
    status === "created" ||
    status === "researching" ||
    status === "research_failed" ||
    status === "awaiting_customer";
  return (
    <Card className="p-6">
      <h1 className="text-lg font-semibold">진단 질문 준비 중</h1>
      <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-300">
        {beforeSubmit
          ? "정보 확인을 제출해주시면, 그 내용을 바탕으로 AI에게 물어볼 진단 질문을 만들어 검수를 요청드립니다."
          : "제출해주신 내용을 바탕으로 진단 질문을 만들고 있습니다. 준비되면 이 탭에서 검수를 요청드릴게요."}
      </p>
    </Card>
  );
}
