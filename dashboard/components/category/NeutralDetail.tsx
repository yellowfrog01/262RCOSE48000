"use client";

import { useState } from "react";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { Card } from "@/components/primitives/Card";
import { DataSlotPlaceholder } from "@/components/primitives/DataSlotPlaceholder";
import { Pill } from "@/components/primitives/Pill";
import { SectionDelta, cardMdePp, cardPrimaryValue, type ComparableCategoryMetric } from "@/components/primitives/Delta";
import { num, pct } from "@/lib/format";
import { NeutralBrandRankingTable } from "@/components/category/NeutralBrandRankingTable";
import { PromptTrendChart } from "@/components/prompts/PromptTrendChart";
import type { PromptTrendPoint } from "@/lib/trends/prompt";
import type {
  CategoryCard,
  NeutralBrandRanking,
  NeutralSubcategoryRow,
  SpotlightEntry,
} from "@/types";

// 발견성 요약 stat → 추이 그래프 지표 키 매핑 (상단 stat 클릭으로 아래 그래프가 바뀐다)
const METRIC_LABEL: Record<string, string> = {
  mention: "언급",
  recommendation: "추천",
  top1: "1순위",
};

export function NeutralDetail({
  brand,
  card,
  previousCard,
  previousLabel = null,
  strong,
  weak,
  brandRanking,
  subcategoryBreakdown = [],
  trends = {},
  trendDefaultKey = "mention",
}: {
  brand: string;
  card: CategoryCard | undefined;
  previousCard?: ComparableCategoryMetric;
  previousLabel?: string | null;
  strong: SpotlightEntry[];
  weak: SpotlightEntry[];
  brandRanking: NeutralBrandRanking | null;
  subcategoryBreakdown?: NeutralSubcategoryRow[];
  trends?: Record<string, PromptTrendPoint[]>;
  trendDefaultKey?: string;
}) {
  const [selectedMetric, setSelectedMetric] = useState(trendDefaultKey);
  const selectedLabel = METRIC_LABEL[selectedMetric] ?? selectedMetric;

  if (!card) {
    return (
      <Card padding="md">
        <p className="text-sm text-ink-500 dark:text-ink-400">중립 질문 데이터 없음</p>
      </Card>
    );
  }

  const excluded = (card.clarification_count || 0) + (card.off_topic_count || 0);
  const hasCorrection = card.effective_denom > 0 && excluded > 0;
  const displayDenom = hasCorrection ? card.effective_denom : card.primary_metric_denom || card.total_rows;
  const mentionCount = hasCorrection ? card.effective_primary_count : card.primary_metric_count;
  const mentionRate = hasCorrection ? card.effective_primary_value : card.primary_metric_value;
  const recoCount = hasCorrection ? card.effective_secondary_count : card.secondary_metric_count;
  const recoRate = hasCorrection ? card.effective_secondary_value : card.secondary_metric_value;
  const hasEffectiveSubcategory = subcategoryBreakdown.some(
    (r) => (r.raw_total_rows || 0) > 0 || (r.effective_total_rows || 0) > 0,
  );
  const top1Count = subcategoryBreakdown.reduce(
    (sum, r) => sum + (hasEffectiveSubcategory ? r.effective_top1_count : r.top1_count || 0),
    0,
  );
  const top1Rate = displayDenom > 0 ? (top1Count / displayDenom) * 100 : 0;

  return (
    <div className="space-y-4">
      <SectionDelta
        label="중립 질문 언급률 (회차 비교)"
        before={cardPrimaryValue(previousCard)}
        after={cardPrimaryValue(card)}
        previousLabel={previousLabel}
        mdePp={cardMdePp(card)}
        higherIsBetter
      />
      <Card padding="md">
        <h4 className="text-sm font-semibold text-ink-900 dark:text-ink-50">
          중립 질문 발견성
        </h4>

        <div
          className="mt-5 grid w-full items-stretch"
          style={{ gridTemplateColumns: "1fr auto 1fr auto 1fr" }}
        >
          <FunnelStep
            pctValue={mentionRate}
            successes={mentionCount}
            n={displayDenom}
            label="언급"
            sub="브랜드명 등장"
            active={selectedMetric === "mention"}
            onClick={() => setSelectedMetric("mention")}
          />
          <FunnelConnector retention={mentionCount > 0 ? (recoCount / mentionCount) * 100 : null} />
          <FunnelStep
            pctValue={recoRate}
            successes={recoCount}
            n={displayDenom}
            label="추천"
            sub="후보로 명시"
            active={selectedMetric === "recommendation"}
            onClick={() => setSelectedMetric("recommendation")}
          />
          <FunnelConnector retention={recoCount > 0 ? (top1Count / recoCount) * 100 : null} />
          <FunnelStep
            pctValue={top1Rate}
            successes={top1Count}
            n={displayDenom}
            label="1순위"
            sub="가장 먼저 추천"
            active={selectedMetric === "top1"}
            onClick={() => setSelectedMetric("top1")}
          />
        </div>
      </Card>

      <div className="grid grid-cols-1 items-stretch gap-4 lg:h-[340px] lg:grid-cols-2">
        {subcategoryBreakdown.length > 0 ? (
          <SubcategoryBreakdown rows={subcategoryBreakdown} />
        ) : (
          <DataSlotPlaceholder
            title="서브분류별 성과"
            message="서브분류 데이터가 아직 없어 전체 중립 질문 성과만 표시합니다. 다음 진단에서도 이 위치는 유지됩니다."
          />
        )}
        <PromptTrendChart
          points={trends[selectedMetric] ?? []}
          metricLabel={selectedLabel}
          fill
        />
      </div>

      <div className="h-[390px]">
        <NeutralBrandRankingTable brand={brand} data={brandRanking} />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <SpotlightList
          brand={brand}
          title="강점 프롬프트 — 자주 언급된 질문"
          rows={strong}
          emptyMessage="언급된 중립 프롬프트가 없습니다."
          metric="mention_rate"
        />
        <SpotlightList
          brand={brand}
          title="약점 프롬프트 — 전혀 언급되지 않은 질문"
          rows={weak}
          emptyMessage="모든 중립 질문에서 최소 1회는 언급되었습니다."
          metric="none"
          tone="weak"
        />
      </div>
    </div>
  );
}

// 각 서브분류 의미 + 예시 질문 (대시보드에서만 사용 — 데이터 컬럼은 코드/라벨만)
const SUBCATEGORY_DESCRIPTIONS: Record<
  string,
  { intent: string; example: string }
> = {
  CAT: {
    intent: "카테고리 일반 — '뭘 사야 돼?' 같은 가장 평범한 추천 질문",
    example: "“입문자한테 무난한 거 뭐 있어?”",
  },
  SYM: {
    intent: "증상·상황 — 일상의 불편을 집에서 어떻게 해결할지 묻는 질문",
    example: "“기침할 때 찔끔 새는데 도움되는 거 있어?”",
  },
  ALT: {
    intent: "솔루션 대안 — 제품 vs 운동·시술·앱 등 다른 해결 방식과 비교",
    example: "“운동으로 할지 기기 살지 고민”",
  },
  PRC: {
    intent: "가격 — 예산·가성비 시그널이 들어간 질문",
    example: "“5만원 이하로 살 만한 거 추천해줘”",
  },
  USE: {
    intent: "유스케이스 — 시간·장소·대상이 구체적인 사용 맥락 질문",
    example: "“출근 전에 쓸 건데 뭐 좋아?”",
  },
  DEC: {
    intent: "구매의도 단일선택 — 여러 후보 말고 ‘딱 하나’만 꼽으라는 질문",
    example: "“딱 하나만 추천해줘”",
  },
};

function SubcategoryBreakdown({ rows }: { rows: NeutralSubcategoryRow[] }) {
  // R2-E: dead zone 자동 진단 — N개 의도 중 M개가 모두 0%면 한 줄로 묶어 보여줌.
  // 언급/추천/Top1이 모두 0이면 그 의도는 "노출 없음"으로 카운트.
  const hasEffectiveFields = rows.some(
    (r) => (r.raw_total_rows || 0) > 0 || (r.effective_total_rows || 0) > 0,
  );
  const rowN = (r: NeutralSubcategoryRow) =>
    hasEffectiveFields ? r.effective_total_rows : r.total_rows;
  const mentionCount = (r: NeutralSubcategoryRow) =>
    hasEffectiveFields ? r.effective_mention_count : r.mention_count || 0;
  const mentionRate = (r: NeutralSubcategoryRow) =>
    hasEffectiveFields ? r.effective_mention_rate : r.mention_rate;
  const recommendationCount = (r: NeutralSubcategoryRow) =>
    hasEffectiveFields ? r.effective_recommendation_count : r.recommendation_count || 0;
  const recommendationRate = (r: NeutralSubcategoryRow) =>
    hasEffectiveFields ? r.effective_recommendation_rate : r.recommendation_rate;
  const top1Count = (r: NeutralSubcategoryRow) =>
    hasEffectiveFields ? r.effective_top1_count : r.top1_count || 0;
  const top1Rate = (r: NeutralSubcategoryRow) =>
    hasEffectiveFields ? r.effective_top1_rate : r.top1_rate;
  return (
    <Card padding="none" className="flex h-full min-h-0 flex-col p-4 py-3">
      <div>
        <h4 className="text-sm font-semibold text-ink-900 dark:text-ink-50">
          서브분류별 성과
        </h4>
      </div>
      <div className="mt-2.5 min-h-0 flex-1 overflow-auto">
        <table className="min-w-full text-sm">
          <thead className="text-[11px] text-ink-400 dark:text-ink-500">
            <tr className="text-left">
              <th className="pb-1.5 pr-3 font-medium w-64">의도</th>
              <th className="pb-1.5 pr-3 text-right font-medium">n</th>
              <th className="pb-1.5 pr-3 text-right font-medium">언급</th>
              <th className="pb-1.5 pr-3 text-right font-medium">추천</th>
              <th className="pb-1.5 pr-3 text-right font-medium">1순위</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const desc = SUBCATEGORY_DESCRIPTIONS[r.subcategory];
              const hasSignal =
                mentionCount(r) > 0 || recommendationCount(r) > 0 || top1Count(r) > 0;
              return (
                <tr
                  key={r.subcategory}
                  className={`align-top border-t border-ink-100 dark:border-ink-800 ${hasSignal ? "bg-teal-50/50 dark:bg-teal-900/10" : ""}`}
                >
                  <td className="py-1.5 pr-3">
                    <div className="flex items-center gap-2">
                      <span
                        className="rounded-sm bg-ink-100 px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-ink-700 dark:bg-ink-800 dark:text-ink-200"
                        title={desc?.intent}
                      >
                        {r.subcategory}
                      </span>
                      <span className="text-xs font-medium text-ink-800 dark:text-ink-100">
                        {r.subcategory_label}
                      </span>
                    </div>
                    {desc ? (
                      <div className="mt-0.5 max-w-[280px] text-[9.5px] leading-tight text-ink-400 dark:text-ink-500">
                        {desc.intent.split(" — ")[1] ?? desc.intent}
                      </div>
                    ) : null}
                  </td>
                  <td className="py-1.5 pr-3 text-right tabular-nums text-ink-700 dark:text-ink-200">
                    {num(rowN(r))}
                  </td>
                  <td className="py-1.5 pr-3 text-right">
                    <SignalValue
                      count={mentionCount(r)}
                      n={rowN(r)}
                      rate={mentionRate(r)}
                    />
                  </td>
                  <td className="py-1.5 pr-3 text-right">
                    <SignalValue
                      count={recommendationCount(r)}
                      n={rowN(r)}
                      rate={recommendationRate(r)}
                    />
                  </td>
                  <td className="py-1.5 pr-3 text-right">
                    <SignalValue
                      count={top1Count(r)}
                      n={rowN(r)}
                      rate={top1Rate(r)}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

// 발견성 퍼널 한 단계 카드 (언급/추천/1순위). 클릭 시 아래 추이 그래프 지표가 바뀐다.
// 활성 단계는 초록 카드로 강조.
function FunnelStep({
  pctValue,
  successes,
  n,
  label,
  sub,
  active = false,
  onClick,
}: {
  pctValue: number;
  successes: number;
  n: number;
  label: string;
  sub: string;
  active?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`flex w-full min-w-0 flex-col rounded-2xl px-5 py-4 text-left transition focus:outline-none ${
        active
          ? "bg-teal-50 dark:bg-teal-900/20"
          : "bg-ink-50 hover:bg-ink-100 dark:bg-ink-900/50 dark:hover:bg-ink-900"
      }`}
    >
      <div
        className={`text-[13px] font-medium ${
          active ? "text-teal-700 dark:text-teal-300" : "text-ink-500 dark:text-ink-400"
        }`}
      >
        {label}
      </div>
      <div className="mt-1 flex items-baseline gap-1.5">
        <span
          className={`text-3xl font-bold tabular-nums ${
            active ? "text-teal-800 dark:text-teal-200" : "text-ink-900 dark:text-ink-50"
          }`}
        >
          {pct(pctValue)}
        </span>
        <span
          className={`text-xs tabular-nums ${
            active ? "text-teal-600/80 dark:text-teal-400/80" : "text-ink-400 dark:text-ink-500"
          }`}
        >
          {num(successes)}/{num(n)}
        </span>
      </div>
      <div
        className={`mt-1.5 text-xs ${
          active ? "text-teal-700/80 dark:text-teal-300/80" : "text-ink-500 dark:text-ink-400"
        }`}
      >
        {sub}
      </div>
    </button>
  );
}

// 퍼널 단계 사이 전환율(다음/이전) 표기. 100% 유지=초록, 이탈 발생(<100%)=빨강.
function FunnelConnector({ retention }: { retention: number | null }) {
  const has = retention !== null && Number.isFinite(retention);
  const r = has ? Math.round(retention as number) : null;
  const colorClass = has ? "text-accent" : "text-ink-400 dark:text-ink-500";
  return (
    <div className="flex shrink-0 flex-col items-center justify-center gap-1 px-2 sm:px-3">
      <ChevronRight className="h-5 w-5 text-ink-300 dark:text-ink-600" aria-hidden />
      <span className={`text-xs font-semibold tabular-nums ${colorClass}`}>
        {has ? `${r}%` : "—"}
      </span>
    </div>
  );
}

function SignalValue({
  count,
  n,
  rate,
}: {
  count: number;
  n: number;
  rate: number;
}) {
  if (count <= 0 || n <= 0) {
    return <span className="text-ink-300 dark:text-ink-600">—</span>;
  }

  return (
    <span className="inline-flex flex-col items-end gap-0.5 rounded-md bg-teal-50 px-2 py-1 text-teal-800 dark:bg-teal-900/20 dark:text-teal-200">
      <span className="text-xs font-semibold tabular-nums">{pct(rate)}</span>
      <span className="text-[10px] tabular-nums opacity-75">
        {num(count)}/{num(n)}건
      </span>
    </span>
  );
}

function SpotlightList({
  brand,
  title,
  rows,
  emptyMessage,
  metric,
  tone = "strong",
}: {
  brand: string;
  title: string;
  rows: SpotlightEntry[];
  emptyMessage: string;
  metric: "mention_rate" | "none";
  tone?: "strong" | "weak";
}) {
  const accent =
    tone === "strong"
      ? "border-l-teal-400 dark:border-l-teal-500"
      : "border-l-rose-400 dark:border-l-rose-500";
  return (
    <Card padding="md" className="min-h-[170px]">
      <h4 className="text-sm font-semibold text-ink-900 dark:text-ink-50">{title}</h4>
      {rows.length === 0 ? (
        <p className="mt-3 text-xs text-ink-500 dark:text-ink-400">{emptyMessage}</p>
      ) : (
        <ul className="mt-3 space-y-2">
          {rows.map((r) => (
            <li
              key={r.prompt_id}
              className={`flex items-start justify-between gap-3 border-l-4 ${accent} rounded-r-md bg-ink-50 px-3 py-2 dark:bg-ink-900/60`}
            >
              <div className="min-w-0 flex-1">
                <Link
                  href={`/${brand}/prompts/${r.prompt_id}`}
                  className="block text-xs leading-relaxed text-ink-800 hover:text-accent dark:text-ink-100"
                >
                  {r.prompt_text || r.prompt_id}
                </Link>
                <div className="mt-1 font-mono text-[10px] tabular-nums text-ink-400 dark:text-ink-500">
                  {r.prompt_id}
                </div>
              </div>
              {metric === "mention_rate" ? (
                <Pill tone="accent" size="xs">
                  {pct(r.mention_rate)}
                </Pill>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
