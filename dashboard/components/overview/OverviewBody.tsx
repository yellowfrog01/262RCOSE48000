import Link from "next/link";
import { CoreCards } from "@/components/core/CoreCards";
import { MeasurementQuality } from "@/components/core/MeasurementQuality";
import { PanelDeltaStrip } from "@/components/core/PanelDeltaStrip";
import { TrendChart } from "@/components/core/TrendChart";
import { AnswerSpotlight } from "@/components/overview/AnswerSpotlight";
import { NaverPreview } from "@/components/overview/NaverPreview";
import { CitationDigest } from "@/components/overview/CitationDigest";
import { NeutralBrandRankingTable } from "@/components/category/NeutralBrandRankingTable";
import { EmptyState } from "@/components/primitives/EmptyState";
import { DataSlotPlaceholder } from "@/components/primitives/DataSlotPlaceholder";
import { EngineRadarChart, type EngineRadarEntry } from "@/components/diagnosis/EngineRadarChart";
import { num, absoluteDate } from "@/lib/format";
import { deriveReportContext } from "@/lib/report/derive";
import type { BrandData } from "@/lib/report/data";
import type { Snapshot } from "@/lib/report/history";
import type { PanelAdjustment } from "@/lib/report/panel";


export function OverviewBody({
  brand,
  data,
  previous = null,
  history = [],
  panelAdjustment = null,
  currentEngine = null,
  engineMetrics = [],
}: {
  brand: string;
  data: BrandData;
  previous?: Snapshot | null;
  history?: Snapshot[];
  // W2: 레퍼런스 패널 DiD — 전후 비교 시 엔진 드리프트 차감 델타 (없으면 정직 폴백 표기)
  panelAdjustment?: PanelAdjustment | null;
  currentEngine?: string | null;
  // 엔진 비교 레이더 — 데이터가 있는 엔진만(page.tsx 가 거른다). 3개 미만이면 차트가 스스로 숨는다.
  engineMetrics?: EngineRadarEntry[];
}) {
  const ctx = deriveReportContext(data, previous);
  const summary = data.summary;
  const runNumber = history.length + 1;
  const meta = data.auditMetadata;
  const repeatCount = meta?.repeat_count || 1;

  const getDenomByCode = (code: string) => {
    const card = ctx.cardByCode[code];
    if (!card) return 0;
    const excluded = (card.clarification_count || 0) + (card.off_topic_count || 0);
    const hasCorrection = card.effective_denom > 0 && excluded > 0;
    return hasCorrection
      ? card.effective_denom
      : (card.primary_metric_denom || card.total_rows);
  };
  const neutralDenom = getDenomByCode("NEUTRAL");
  const brandOnlyDenom = getDenomByCode("BRAND_ONLY");
  const compOnlyDenom = getDenomByCode("COMP_ONLY");
  const h2hDenom = getDenomByCode("H2H");
  const totalDenom = neutralDenom + brandOnlyDenom + compOnlyDenom + h2hDenom || 1;
  const cCircum = 238.76;
  const s1 = neutralDenom / totalDenom;
  const s2 = brandOnlyDenom / totalDenom;
  const s3 = compOnlyDenom / totalDenom;
  const s4 = h2hDenom / totalDenom;
  const l1 = s1 * cCircum;
  const l2 = s2 * cCircum;
  const l3 = s3 * cCircum;
  const l4 = s4 * cCircum;
  const o1 = 0;
  const o2 = -l1;
  const o3 = -(l1 + l2);
  const o4 = -(l1 + l2 + l3);

  return (
    <div className="space-y-7 pb-12">

      {/* 핵심 진단 — 4유형 압축 카드 + 회차별 추이. 헤딩→배너→카드→그래프 간격 통일(space-y-4). */}
      <section className="space-y-4">
        <div>
          <h2 className="text-[16px] font-bold tracking-tight text-ink-900">핵심 진단</h2>
          <p className="mt-0.5 text-[12px] text-ink-500">
            4가지 질문 유형마다 의미가 다르기 때문에 각각의 카드가 분리된 질문에 답합니다.
          </p>
        </div>

        {ctx.cards.length > 0 ? (
          <>
              <div className={`rounded-xl border px-5 py-4 ${ctx.zeroCards.length > 0 ? "border-rose-200 bg-rose-50/60" : "border-teal-200 bg-teal-50/60 dark:border-teal-900/40 dark:bg-teal-900/10"}`}>
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className={`text-2xl font-semibold tabular-nums ${ctx.zeroCards.length > 0 ? "text-rose-700" : "text-teal-700 dark:text-teal-300"}`}>
                    {ctx.zeroCards.length > 0 ? `${ctx.zeroCards.length}/${ctx.cards.length}` : `${ctx.cards.length}/${ctx.cards.length}`}
                  </span>
                  <span className={`text-sm font-medium ${ctx.zeroCards.length > 0 ? "text-rose-900" : "text-teal-900 dark:text-teal-200"}`}>
                    {ctx.zeroCards.length > 0
                      ? `진단이 ⚠ 심각 — ${ctx.zeroCategoryNames}에서 우리 브랜드가 등장하지 않습니다`
                      : "4가지 진단 유형 모두에서 관측 신호가 확인됐습니다"}
                  </span>
                </div>
              </div>

            {/* 추이(좌, 넓게) + 브랜드 랭킹(우, 좁게) — 체인시프트 개요 ROW1 레이아웃 차용 */}
            <div className="grid gap-5 lg:min-h-[430px] lg:grid-cols-3">
                <div className="lg:col-span-2">
                  <TrendChart
                    brand={brand}
                    history={history}
                    currentCards={ctx.cards}
                    currentAuditEnd={meta?.audit_end ?? null}
                    showStats={false}
                    showCompactCards={true}
                    previousCardByCode={ctx.previousCardByCode}
                    previousLabel={ctx.previousLabel}
                  />
                </div>
                {/* 랭킹 유무와 무관하게 오른쪽 슬롯을 유지한다. */}
                <div className="relative lg:col-span-1">
                  <div className="lg:absolute lg:inset-0">
                      <NeutralBrandRankingTable
                        brand={brand}
                        data={data.neutralBrandRanking}
                        title="브랜드 랭킹"
                        compact
                      />
                  </div>
                </div>
              </div>

            {/* 패널 보정 델타 (W2) — 직전 회차 비교가 있을 때만 의미. 패널이 구간을
                덮으면 DiD 보정 델타 병기, 없으면 "패널 미보정" 정직 표기. */}
            {ctx.previousLabel ? <PanelDeltaStrip adjustment={panelAdjustment} /> : null}

            {/* 측정 품질 배너 — 되묻기/의도 미스매치 케이스의 분모 보정 안내.
                category_cards 에 보정 정보(clarification/off_topic)가 없으면 컴포넌트가 스스로 null 을 반환한다. */}
            <MeasurementQuality cards={ctx.cards} />
          </>
        ) : (
          <EmptyState message="category_cards.csv 를 찾을 수 없습니다." />
        )}
      </section>

      {/* 엔진 성과 비교 Radar Chart — 데이터가 있는 엔진만 축으로 */}
      <EngineRadarChart engines={engineMetrics} />

      {/* 네이버 AI 검색 노출 — 예시(로드맵) 미리보기. 실측 아님, "예시" 라벨 명시.
          네이버는 AI 브리핑용 공개 API가 없어 측정 연동은 개발 로드맵 상태. */}
      <NaverPreview brandName={summary?.brand_name || meta?.brand_name || undefined} />

      {/* 인용 출처 핵심 — 채널 막대 + 도메인 순위 가로 배치 (체인시프트 개요 인용 섹션 차용) */}
      {data.citationSummary?.totalCitations ? (
        <CitationDigest
          brand={brand}
          brandName={summary?.brand_name || meta?.brand_name || brand}
          buckets={data.citationSummary.buckets}
          domains={data.citationSummary.topDomains}
        />
      ) : (
        <section>
          <div className="mb-3">
            <h2 className="text-[16px] font-bold tracking-tight text-ink-900">인용 출처 핵심</h2>
            <p className="mt-0.5 text-[12px] text-ink-500">외부 citation이 없어도 다음 회차와 같은 위치를 유지합니다.</p>
          </div>
          <div className="grid gap-5 lg:h-[390px] lg:grid-cols-12">
            <DataSlotPlaceholder
              title="인용 출처 유형"
              message="이번 감사에서 외부 citation이 관측되지 않았습니다."
              className="lg:col-span-5"
            />
            <DataSlotPlaceholder
              title="도메인 순위"
              message="인용 도메인이 생기면 이 위치에 순위가 표시됩니다."
              className="lg:col-span-7"
            />
          </div>
        </section>
      )}

      {/* 브랜드가 언급된 AI 검색 답변 상세보기 */}
      <AnswerSpotlight
        brand={brand}
        brandName={summary?.brand_name || meta?.brand_name || brand}
        rows={data.byPrompt}
        model={meta?.model ?? null}
        engineParam={currentEngine}
      />

      {/* 진단 신뢰도 / 수집 요약 — 맨 아래 */}
      <section>
        <div className="mb-3">
          <h2 className="text-[16px] font-bold tracking-tight text-ink-900">AI 검색 데이터 수집 현황</h2>
          <p className="mt-0.5 text-[12px] text-ink-500">
            등록된 프롬프트 시나리오에 대해 수집·검증 완료된 AI 답변 데이터 현황입니다.
          </p>
        </div>

        <div className="mt-4 grid gap-4 lg:grid-cols-3">
          {/* 왼쪽 카드: 유형별 답변수 도넛 차트 */}
          <div className="rounded-xl border border-hairline bg-surface p-5 lg:col-span-2 flex flex-col sm:flex-row items-center gap-6">
            {/* SVG Circular Donut Chart */}
            <div className="relative flex items-center justify-center shrink-0 w-28 h-28 sm:w-32 sm:h-32">
              <svg className="w-full h-full transform -rotate-90" viewBox="0 0 100 100">
                {/* Background track circle */}
                <circle
                  cx="50"
                  cy="50"
                  r="38"
                  className="stroke-ink-100 dark:stroke-ink-800"
                  strokeWidth="14"
                  fill="transparent"
                />
                {/* Neutral */}
                {s1 > 0 && (
                  <circle
                    cx="50"
                    cy="50"
                    r="38"
                    className="stroke-[#3b82f6]"
                    strokeWidth="14"
                    fill="transparent"
                    strokeDasharray={`${l1} ${cCircum - l1}`}
                    strokeDashoffset={o1}
                  />
                )}
                {/* Brand Only */}
                {s2 > 0 && (
                  <circle
                    cx="50"
                    cy="50"
                    r="38"
                    className="stroke-[#8b5cf6]"
                    strokeWidth="14"
                    fill="transparent"
                    strokeDasharray={`${l2} ${cCircum - l2}`}
                    strokeDashoffset={o2}
                  />
                )}
                {/* Comp Only */}
                {s3 > 0 && (
                  <circle
                    cx="50"
                    cy="50"
                    r="38"
                    className="stroke-[#14b8a6]"
                    strokeWidth="14"
                    fill="transparent"
                    strokeDasharray={`${l3} ${cCircum - l3}`}
                    strokeDashoffset={o3}
                  />
                )}
                {/* H2H */}
                {s4 > 0 && (
                  <circle
                    cx="50"
                    cy="50"
                    r="38"
                    className="stroke-[#ef4444]"
                    strokeWidth="14"
                    fill="transparent"
                    strokeDasharray={`${l4} ${cCircum - l4}`}
                    strokeDashoffset={o4}
                  />
                )}
              </svg>
              {/* Central text */}
              <div className="absolute flex flex-col items-center justify-center text-center">
                <span className="text-[10px] font-medium uppercase tracking-wider text-ink-400">총 답변</span>
                <span className="text-lg font-extrabold text-ink-900 dark:text-ink-50 tabular-nums leading-tight">
                  {num(ctx.totalRuns)}
                </span>
              </div>
            </div>

            {/* Legend & Details */}
            <div className="flex-1 space-y-3 w-full">
              <div>
                <h3 className="text-sm font-semibold text-ink-900 dark:text-ink-50">유형별 답변 수</h3>
                <p className="text-xs text-ink-500 mt-0.5">각 질문 유형에 대한 답변 수집 분포입니다.</p>
              </div>
              <div className="grid grid-cols-2 gap-x-4 gap-y-2 border-t border-hairline pt-3 text-[12px] text-ink-700 dark:text-ink-300">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 truncate">
                    <span className="h-2 w-2 shrink-0 rounded-full bg-[#3b82f6]" />
                    <span className="truncate">중립 질문</span>
                  </div>
                  <strong className="font-semibold shrink-0 tabular-nums">{neutralDenom}건</strong>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 truncate">
                    <span className="h-2 w-2 shrink-0 rounded-full bg-[#8b5cf6]" />
                    <span className="truncate">브랜드 긍정 톤</span>
                  </div>
                  <strong className="font-semibold shrink-0 tabular-nums">{brandOnlyDenom}건</strong>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 truncate">
                    <span className="h-2 w-2 shrink-0 rounded-full bg-[#14b8a6]" />
                    <span className="truncate">경쟁사 대안</span>
                  </div>
                  <strong className="font-semibold shrink-0 tabular-nums">{compOnlyDenom}건</strong>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 truncate">
                    <span className="h-2 w-2 shrink-0 rounded-full bg-[#ef4444]" />
                    <span className="truncate">직접 비교</span>
                  </div>
                  <strong className="font-semibold shrink-0 tabular-nums">{h2hDenom}건</strong>
                </div>
              </div>
            </div>
          </div>

          {/* 오른쪽 카드들 */}
          <div className="lg:col-span-1 flex flex-col justify-between gap-3">
            {/* 1. 진단 날짜 */}
            <div className="rounded-xl border border-hairline bg-surface px-5 py-3.5 flex items-center justify-between flex-1">
              <span className="text-xs font-medium text-ink-500">진단 날짜</span>
              <span className="text-sm font-semibold text-ink-900 dark:text-ink-50 tabular-nums">
                {absoluteDate(data.mtime)}
              </span>
            </div>

            {/* 2. 반복 횟수 */}
            <div className="rounded-xl border border-hairline bg-surface px-5 py-3.5 flex items-center justify-between flex-1">
              <span className="text-xs font-medium text-ink-500">반복 횟수</span>
              <div className="flex items-baseline gap-1">
                <span className="text-[10px] text-ink-400">Total</span>
                <span className="text-sm font-semibold text-ink-900 dark:text-ink-50 tabular-nums">{repeatCount}회</span>
              </div>
            </div>

            {/* 3. 총 답변 수 */}
            <div className="rounded-xl border border-hairline bg-surface px-5 py-3.5 flex items-center justify-between flex-1">
              <span className="text-xs font-medium text-ink-500">총 답변 수</span>
              <div className="flex items-baseline gap-1">
                <span className="text-[10px] text-ink-400">Total</span>
                <span className="text-sm font-semibold text-ink-900 dark:text-ink-50 tabular-nums">{num(ctx.totalRuns)}건</span>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
