import { notFound, redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { getOnboardingState, transitionOnboarding } from "@/lib/onboarding";
import { isValidSlug } from "@/lib/paths";
import { ConfirmView } from "@/components/onboarding/ConfirmView";

export const dynamic = "force-dynamic";

/** 운영자 확정 화면 — 고객 답변 검토 + 측정 설계 번역. admin 전용. */
export default async function OnboardingConfirmPage({
  params,
}: {
  params: { brand: string };
}) {
  if (!isValidSlug(params.brand)) notFound();
  const session = await getSession();
  if (!session?.admin) redirect(`/${params.brand}/onboarding`);

  let state = await getOnboardingState(params.brand);
  if (!state) notFound();

  // 고객 제출을 열람하는 순간 "검토 중"으로 — 고객 화면에 상태가 반영된다.
  if (state.status === "submitted") {
    try {
      state = await transitionOnboarding(
        params.brand,
        ["submitted"],
        "operator_confirming",
        state.version,
      );
    } catch {
      state = (await getOnboardingState(params.brand)) ?? state;
    }
  }

  return <ConfirmView brand={params.brand} state={state} />;
}
