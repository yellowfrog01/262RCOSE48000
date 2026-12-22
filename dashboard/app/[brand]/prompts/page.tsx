import { LatestRunNotice } from "@/components/clinic/LatestRunNotice";
import { notFound } from "next/navigation";
import { loadBrandData } from "@/lib/report/data";
import { isValidSlug } from "@/lib/paths";
import { loadPromptTrend, buildPrevValueMap } from "@/lib/trends/prompt";
import { loadPausedPrompts } from "@/lib/prompts/measurement";
import { getValueAxes } from "@/lib/value-axes";
import { resolveValueAxes } from "@/lib/value-axes/contracts";
import { PromptTable } from "@/components/prompts/PromptTable";
import { PromptDefinitionList } from "@/components/prompts/PromptDefinitionList";
import { PromptReviewList } from "@/components/onboarding/PromptReviewList";
import { PromptApprovalBanner } from "@/components/onboarding/PromptApprovalBanner";
import { PromptsPendingCard } from "@/components/onboarding/PromptsPendingCard";
import { EmptyState } from "@/components/primitives/EmptyState";
import { getSession } from "@/lib/auth";
import { getOnboardingState, onboardingShowsPrompts } from "@/lib/onboarding";
import { getPrompts } from "@/lib/prompts";

export const dynamic = "force-dynamic";

export default async function PromptsPage({
  params,
  searchParams,
}: {
  params: { brand: string };
  searchParams?: { engine?: string; engines?: string };
}) {
  if (!isValidSlug(params.brand)) notFound();
  const engine = searchParams?.engines || searchParams?.engine || null;
  const data = await loadBrandData(params.brand, null, engine, {
    includeCitationSummary: false,
  });

  if (!data || !data.byPrompt || data.byPrompt.length === 0) {
    // 감사 결과가 아직 없는 브랜드 — 온보딩 중이면 질문 검수 탭이 된다.
    const onboarding = await getOnboardingState(params.brand);
    if (onboarding && onboarding.status !== "live") {
      // 생성 완료 전(정보 확인~생성 중)에는 준비 중 안내만 보여준다.
      if (!onboardingShowsPrompts(onboarding.status)) {
        return <PromptsPendingCard status={onboarding.status} />;
      }
      const [prompts, session] = await Promise.all([getPrompts(params.brand), getSession()]);
      return (
        <div>
          <PromptApprovalBanner
            brand={params.brand}
            status={onboarding.status}
            version={onboarding.version}
            canApprove={Boolean(session)}
            activeCount={prompts.filter((p) => p.active !== false).length}
          />
          {onboarding.status === "prompts_review" && !onboarding.prompts_locked_at && session ? (
            <PromptReviewList brand={params.brand} prompts={prompts.filter((p) => p.active !== false)} />
          ) : (
            <PromptDefinitionList prompts={prompts} />
          )}
        </div>
      );
    }
    if (!data) notFound();
    return <EmptyState message="by_prompt.csv 를 찾을 수 없습니다." />;
  }

  // 직전 회차 대비 델타용 — 각 프롬프트의 직전 회차 핵심 지표 값.
  const trend = await loadPromptTrend(data.dir);
  const prevValues = buildPrevValueMap(trend, data.byPrompt, data.auditMetadata?.audit_end);
  const paused = await loadPausedPrompts(params.brand);
  const session = await getSession();

  // 축 칼럼 라벨용 — 보편 5축 + 이 브랜드의 확정 브랜드 축.
  const axes = resolveValueAxes(await getValueAxes(params.brand)).map((axis) => ({
    id: axis.id,
    label: axis.label,
    kind: axis.kind,
  }));

  return (
    <div className="h-full">
      {!session?.admin ? <LatestRunNotice /> : null}
      <PromptTable
        brand={params.brand}
        rows={data.byPrompt}
        axes={axes}
        prevValues={prevValues}
        pausedInit={paused}
        engineParam={engine}
        readOnly={!session?.admin}
      />
    </div>
  );
}
