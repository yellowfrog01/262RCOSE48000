import Link from "next/link";
import { Section } from "@/components/primitives/Section";
import { EmptyState } from "@/components/primitives/EmptyState";
import { CoreCards } from "@/components/core/CoreCards";
import { ChangeBanner } from "@/components/core/ChangeBanner";
import {
  StabilitySummary,
  type StabilityDigest,
} from "@/components/core/StabilitySummary";
import {
  BottleneckPortfolio,
  type BottleneckPortfolioData,
} from "@/components/core/BottleneckPortfolio";
import { TrendChart } from "@/components/core/TrendChart";
import { ActionItems } from "@/components/core/ActionItems";
import { NeutralDetail } from "@/components/category/NeutralDetail";
import { BrandOnlyDetail } from "@/components/category/BrandOnlyDetail";
import { CompOnlyDetail } from "@/components/category/CompOnlyDetail";
import { H2HDetail } from "@/components/category/H2HDetail";
import { CitationSources } from "@/components/sources/CitationSources";
import { Card } from "@/components/primitives/Card";
import { num } from "@/lib/format";
import { deriveReportContext, formatPreviousLabel } from "@/lib/report/derive";
import type { BrandData } from "@/lib/report/data";
import type { Snapshot } from "@/lib/report/history";

export function BrandReportBody({
  brand,
  data,
  previous = null,
  previousData = null,
  history = [],
}: {
  brand: string;
  data: BrandData;
  previous?: Snapshot | null;
  previousData?: BrandData | null;
  history?: Snapshot[];
}) {
  const summary = data.summary;
  // SummarySchema가 구버전 산출물도 읽을 수 있도록 유지되는 동안 선택 필드만 로컬에서 좁혀 쓴다.
  const diagnosticSummary = summary as
    | (typeof summary & {
        stability_digest?: StabilityDigest;
        bottleneck_portfolio?: BottleneckPortfolioData;
      })
    | undefined;
  const stabilityDigest = diagnosticSummary?.stability_digest;
  const bottleneckPortfolio = diagnosticSummary?.bottleneck_portfolio;
  const prevLabel = previous ? formatPreviousLabel(previous.timestamp) : null;
  // 직전 회차 per-competitor / 카드 인덱스 (세부 섹션 델타용)
  const prevH2HByComp = Object.fromEntries(
    (previousData?.h2hByCompetitor ?? []).map((r) => [r.target_competitor, r]),
  );
  const prevCompOnlyByComp = Object.fromEntries(
    (previousData?.compOnlyByCompetitor ?? []).map((r) => [r.target_competitor, r]),
  );
  const prevCardByCode = Object.fromEntries(
    (previousData?.categoryCards ?? []).map((c) => [c.category_code, c]),
  );

  // 파생값은 개요(OverviewBody)와 공유 — 유형마다 척도가 다른 4유형 진단 컨텍스트.
  const ctx = deriveReportContext(data, previous);
  const {
    cards,
    cardByCode,
    neutralLeader,
    compOnlyLeader,
    weakestH2H,
    previousCardByCode,
    previousLabel,
    spotlights,
    exampleScenarios,
    zeroCards,
    zeroCategoryNames,
    totalPrompts,
    totalRuns,
  } = ctx;

  return (
    <>
      <Section
        id="core-cards"
        title="핵심 진단"
        caption="질문 유형마다 의미가 다르기 때문에 각각의 카드가 분리된 질문에 답합니다"
      >
        {cards.length > 0 ? (
          <div className="space-y-4">
            {history.length > 0 ? (
              <TrendChart
                brand={brand}
                history={history}
                currentCards={cards}
                currentAuditEnd={data.auditMetadata?.audit_end ?? null}
              />
            ) : null}
            <ChangeBanner
              cards={cards}
              previousByCode={previousCardByCode}
              previousLabel={previousLabel}
            />
            {zeroCards.length > 0 ? (
              <div className="rounded-xl border border-rose-200 bg-rose-50/60 px-5 py-4 dark:border-rose-900/40 dark:bg-rose-900/10">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="text-2xl font-semibold tabular-nums text-rose-700 dark:text-rose-300">
                    {zeroCards.length}/{cards.length}
                  </span>
                  <span className="text-sm font-medium text-rose-900 dark:text-rose-200">
                    진단이 ⚠ 심각 — {zeroCategoryNames}에서 우리 브랜드가 등장하지 않습니다
                  </span>
                </div>
              </div>
            ) : (
              <div className="rounded-xl border border-teal-200 bg-teal-50/60 px-5 py-4 dark:border-teal-900/40 dark:bg-teal-900/10">
                <span className="text-sm font-medium text-teal-900 dark:text-teal-200">
                  {cards.length}개 진단 모두 측정값이 잡혔습니다.
                </span>
              </div>
            )}
            <CoreCards
              brand={brand}
              cards={cards}
              exampleScenarios={exampleScenarios}
              leaders={{
                ...(neutralLeader ? { NEUTRAL: neutralLeader } : {}),
                ...(compOnlyLeader ? { COMP_ONLY: compOnlyLeader } : {}),
              }}
              weakestH2H={weakestH2H}
              previousCardByCode={previousCardByCode}
              previousLabel={previousLabel}
            />
            <StabilitySummary digest={stabilityDigest} />
            <BottleneckPortfolio portfolio={bottleneckPortfolio} />
          </div>
        ) : (
          <EmptyState message="category_cards.csv 를 찾을 수 없습니다." />
        )}
      </Section>

      <Section
        id="neutral"
        title="중립 질문 성과"
        caption="브랜드를 모르는 상태의 질문에서 우리 브랜드가 얼마나 자연스럽게 등장하는가"
      >
        <NeutralDetail
          brand={brand}
          card={cardByCode["NEUTRAL"]}
          previousCard={prevCardByCode["NEUTRAL"]}
          previousLabel={prevLabel}
          strong={spotlights.neutral_strong}
          weak={spotlights.neutral_weak}
          brandRanking={data.neutralBrandRanking}
          subcategoryBreakdown={summary?.neutral_by_subcategory ?? []}
        />
      </Section>

      <Section
        id="brand-only"
        title="브랜드 직접 질문 성과"
        caption="브랜드명을 직접 물었을 때 AI가 어떤 톤으로 소개하는가"
      >
        <BrandOnlyDetail
          brand={brand}
          card={cardByCode["BRAND_ONLY"]}
          previousCard={prevCardByCode["BRAND_ONLY"]}
          previousLabel={prevLabel}
          negativeSpotlight={spotlights.brand_only_negative}
        />
      </Section>

      <Section
        id="comp-only"
        title="경쟁사 대안 질문 성과"
        caption="경쟁사 대신 다른 대안을 찾을 때 우리 브랜드가 끼어드는가"
      >
        <CompOnlyDetail
          brand={brand}
          rows={data.compOnlyByCompetitor}
          previousByCompetitor={prevCompOnlyByComp}
          previousCard={prevCardByCode["COMP_ONLY"]}
          previousLabel={prevLabel}
          card={cardByCode["COMP_ONLY"]}
          surfacedSpotlight={spotlights.comp_only_surfaced}
          notSurfacedSpotlight={spotlights.comp_only_not_surfaced}
          brandRanking={data.compOnlyBrandRanking}
        />
      </Section>

      <Section
        id="h2h"
        title="직접 비교 성과"
        caption="경쟁사와 정면 비교하는 질문에서 이기는가 지는가"
      >
        <H2HDetail
          brand={brand}
          rows={data.h2hByCompetitor}
          previousByCompetitor={prevH2HByComp}
          previousCard={prevCardByCode["H2H"]}
          previousLabel={prevLabel}
          card={cardByCode["H2H"]}
          winSpotlight={spotlights.h2h_win}
          lossSpotlight={spotlights.h2h_loss}
        />
      </Section>

      {data.citationSummary ? (
        <Section
          id="sources"
          title="AI가 어떤 자료를 보고 답하는가"
          caption="응답에 첨부된 외부 링크를 큰 범주(유튜브 · 네이버 블로그 · 뉴스 등)로 묶어서 보여드립니다"
        >
          <CitationSources data={data.citationSummary} brand={brand} />
        </Section>
      ) : null}

      <Section
        id="action-items"
        title="다음 단계"
        caption="이 진단을 바탕으로 AiEO가 함께 진행할 일 — 진단 / 원인 가설 / 함께 진행할 일"
      >
        <ActionItems
          items={summary?.action_items ?? []}
          citationActionCount={
            data.citationSummary?.actionPlan?.nextActions?.length ?? 0
          }
        />
      </Section>

      <Section
        id="reference"
        title="분석가용 — 검증 자료"
        caption="원본 응답·프롬프트 상세·감사 메타. 일반 검토에는 필요하지 않습니다."
      >
        {/* 응답 검토 페이지 진입 — 사이드바로 모든 프롬프트·응답을 빠르게 훑으며 분류 검증 */}
        <Link
          href={`/${brand}/review`}
          className="group mb-4 flex items-center justify-between gap-3 rounded-xl border border-accent/40 bg-accent-soft px-5 py-4 transition hover:border-accent hover:shadow-sm dark:bg-accent/10"
        >
          <div>
            <div className="text-sm font-semibold text-ink-900 dark:text-ink-50">
              응답 검토 페이지 →
            </div>
            <p className="mt-0.5 text-xs text-ink-600 dark:text-ink-300">
              사이드바에서 프롬프트를 클릭하면 모든 run의 AI 응답 원문 + 분류 결과를 한 화면에서 확인할 수 있습니다.
              자동 분류가 옳은지 spot-check 할 때 사용하세요.
            </p>
          </div>
          <span className="shrink-0 rounded-full border border-accent bg-white px-3 py-1.5 text-xs font-medium text-accent dark:bg-ink-950">
            바로가기
          </span>
        </Link>

        {summary?.audit_metadata || data.auditMetadata ? (
          <Card padding="md" className="mt-4">
            <div className="text-[10px] uppercase tracking-wider text-ink-500 dark:text-ink-400">
              감사 메타 정보
            </div>
            <dl className="mt-2 grid grid-cols-2 gap-x-6 gap-y-2 text-xs text-ink-700 dark:text-ink-200 md:grid-cols-4">
              <Meta label="총 프롬프트 수" value={num(totalPrompts)} />
              <Meta label="총 응답 수" value={num(totalRuns)} />
              <Meta label="반복 횟수" value={num(data.auditMetadata?.repeat_count ?? 0)} />
              <Meta label="사용 모델" value={data.auditMetadata?.model || "—"} />
            </dl>
          </Card>
        ) : null}
      </Section>
    </>
  );
}

function Meta({ label, value }: { label: string; value: string | number }) {
  return (
    <div>
      <dt className="text-[10px] uppercase tracking-wider text-ink-500 dark:text-ink-400">{label}</dt>
      <dd className="mt-0.5 tabular-nums">{value}</dd>
    </div>
  );
}
