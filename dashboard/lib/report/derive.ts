import type { BrandData } from "@/lib/report/data";
import type { Snapshot } from "@/lib/report/history";
import type { CategoryCard } from "@/types";
import type { LeaderInfo, WeakestH2H, PreviousCard } from "@/components/core/CoreCards";

// 개요(OverviewBody)와 인쇄 리포트(BrandReportBody)가 공유하는 파생값.
// 카드 리더/격차, 가장 약한 H2H, 0건 카드, 시나리오 예시, 직전 회차 맵 등을 한 곳에서 계산.
export interface ReportContext {
  cards: CategoryCard[];
  cardByCode: Record<string, CategoryCard>;
  neutralLeader?: LeaderInfo;
  compOnlyLeader?: LeaderInfo;
  weakestH2H: WeakestH2H | null;
  previousCardByCode: Record<string, PreviousCard>;
  previousLabel: string | null;
  spotlights: NonNullable<BrandData["summary"]>["spotlights"];
  exampleScenarios: Record<string, string>;
  zeroCards: CategoryCard[];
  zeroCategoryNames: string;
  totalPrompts: number;
  totalRuns: number;
}

const EMPTY_SPOTLIGHTS = {
  neutral_strong: [],
  neutral_weak: [],
  h2h_win: [],
  h2h_loss: [],
  comp_only_surfaced: [],
  comp_only_not_surfaced: [],
  brand_only_negative: [],
};

// "YYYYMMDD-HHMMSS" → "M/D 회차"
export function formatPreviousLabel(ts: string): string {
  if (ts.length < 8) return "직전 회차";
  const m = Number(ts.slice(4, 6));
  const d = Number(ts.slice(6, 8));
  return `${m}/${d} 회차`;
}

export function deriveReportContext(
  data: BrandData,
  previous: Snapshot | null = null,
): ReportContext {
  const summary = data.summary;

  const neutralOurs = data.neutralBrandRanking?.rows.find((r) => r.is_ours);
  const compOnlyOurs = data.compOnlyBrandRanking?.rows.find((r) => r.is_ours);
  const neutralLeader = data.neutralBrandRanking?.rows[0]
    ? {
        brand: data.neutralBrandRanking.rows[0].brand,
        share: data.neutralBrandRanking.rows[0].share,
        isOurs: data.neutralBrandRanking.rows[0].is_ours,
        ourShare: neutralOurs?.share ?? null,
      }
    : undefined;
  const compOnlyLeader = data.compOnlyBrandRanking?.rows[0]
    ? {
        brand: data.compOnlyBrandRanking.rows[0].brand,
        share: data.compOnlyBrandRanking.rows[0].share,
        isOurs: data.compOnlyBrandRanking.rows[0].is_ours,
        ourShare: compOnlyOurs?.share ?? null,
      }
    : undefined;

  // H2H — 우리가 가장 약한 상대. draw_rate ≥ 60 은 "판단 유보"라 제외, 모두 그러면 fallback.
  const weakestH2H = (() => {
    const competing = data.h2hByCompetitor.filter((r) => r.total_rows > 0);
    if (competing.length === 0) return null;
    const realFights = competing.filter((r) => r.draw_rate < 60);
    const pool = realFights.length > 0 ? realFights : competing;
    const r = [...pool].sort((a, b) => a.win_rate - b.win_rate)[0];
    return r
      ? { competitor: r.target_competitor, winRate: r.win_rate, totalRows: r.total_rows }
      : null;
  })();

  const previousCardByCode = Object.fromEntries(
    (previous?.category_cards ?? []).map((c) => [c.category_code, c]),
  ) as Record<string, PreviousCard>;

  const cards = data.categoryCards;
  const cardByCode = Object.fromEntries(cards.map((c) => [c.category_code, c]));
  const spotlights = summary?.spotlights ?? EMPTY_SPOTLIGHTS;

  // 0건(⚠ 심각) 카드 — CoreCards 의 isZero 로직과 동일 기준.
  const zeroCards = cards.filter((card) => {
    const excluded = (card.clarification_count || 0) + (card.off_topic_count || 0);
    const hasCorrection = card.effective_denom > 0 && excluded > 0;
    const displayCount = hasCorrection ? card.effective_primary_count : card.primary_metric_count;
    const displayDenom = hasCorrection
      ? card.effective_denom
      : card.primary_metric_denom || card.total_rows;
    return displayCount === 0 && displayDenom > 0;
  });
  const zeroCategoryNames = zeroCards.map((c) => `${c.category} 질문`).join(" · ");

  const exampleScenarios: Record<string, string> = {};
  for (const row of data.byPrompt) {
    if (row.category_code && row.prompt_text && !exampleScenarios[row.category_code]) {
      exampleScenarios[row.category_code] = row.prompt_text;
    }
  }

  return {
    cards,
    cardByCode,
    neutralLeader,
    compOnlyLeader,
    weakestH2H,
    previousCardByCode,
    previousLabel: previous ? formatPreviousLabel(previous.timestamp) : null,
    spotlights,
    exampleScenarios,
    zeroCards,
    zeroCategoryNames,
    totalPrompts: data.byPrompt.length,
    totalRuns: data.auditMetadata?.total_responses ?? 0,
  };
}
