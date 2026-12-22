import Link from "next/link";
import { Card } from "@/components/primitives/Card";
import { CIBadge } from "@/components/primitives/CIBadge";
import { num, pct } from "@/lib/format";
import { CATEGORY_COLORS } from "@/lib/constants";
import { mde80Pct } from "@/lib/stats";
import type { CategoryCard } from "@/types";

// MDE(검출 한계) 미만 델타는 ▲/▼ 색 강조 금지 — method 페이지 독트린과 동일.
// MDE 를 계산할 수 없을 때의 폴백 임계값 (ChangeBanner/TrendChart 와 동일).
const FALLBACK_MDE_PP = 3.0;

const CARD_ORDER = ["NEUTRAL", "BRAND_ONLY", "COMP_ONLY", "H2H"] as const;

// 표본수 n 이 이 값 미만이면 신뢰도 경고 — 유형마다 분모가 다르므로 카드별로 판정.
const LOW_SAMPLE_N = 30;

export interface LeaderInfo {
  brand: string;
  share: number;
  isOurs: boolean;
  // 우리 브랜드 점유율 — 1위와의 격차 계산용
  ourShare?: number | null;
}

export interface WeakestH2H {
  competitor: string;
  winRate: number;
  totalRows: number;
}

// 직전 회차 카드 데이터 — 델타 pill 계산용. snapshot.json의 category_cards.
export interface PreviousCard {
  category_code: string;
  effective_primary_value: number;
  primary_metric_value: number;
}

// |delta| < EPS_PP 이면 "변화 없음"으로 간주, pill 숨김.
const EPS_PP = 0.5;

function formatDeltaPp(delta: number): string {
  const sign = delta > 0 ? "+" : "";
  return `${sign}${delta.toFixed(1)}pp`;
}

// 동사형/질문형 헤더 (분석가 추상명사 "~력" 제거)
const TITLES: Record<string, string> = {
  NEUTRAL: "카테고리 추천 질문에서 우리 브랜드가 등장하는가",
  BRAND_ONLY: "브랜드를 직접 물었을 때 어떤 톤으로 답하는가",
  COMP_ONLY: "경쟁사 대신 찾을 때 후보에 오르는가",
  H2H: "경쟁사와 직접 비교될 때 선택되는가",
};

// 카드 상단 카테고리 라벨 — "브랜드 지명" → "브랜드 긍정 톤"으로 교체.
// (CSV의 card.category 는 그대로 두고 표시만 override)
const CATEGORY_DISPLAY: Record<string, string> = {
  NEUTRAL: "중립",
  BRAND_ONLY: "브랜드 긍정 톤",
  COMP_ONLY: "경쟁사 대안",
  H2H: "직접 비교",
};

// 시나리오 폴백 (실제 prompt_text가 없을 때)
const SCENARIO_FALLBACKS: Record<string, string> = {
  NEUTRAL: "고객이 카테고리·상황·고민을 물었을 때",
  BRAND_ONLY: "고객이 우리 브랜드 이름을 직접 물었을 때",
  COMP_ONLY: "고객이 경쟁사 대신 다른 걸 찾을 때",
  H2H: "고객이 우리와 경쟁사를 정면 비교할 때",
};

// "{denom}건 중 {count}건" — context 문구 제거
const COUNT_CAPTIONS_NEW: Record<string, (denom: number, count: number) => string> = {
  NEUTRAL: (n, c) => `${num(n)}건 중 ${num(c)}건`,
  BRAND_ONLY: (n, c) => `${num(n)}건 중 ${num(c)}건`,
  COMP_ONLY: (n, c) => `${num(n)}건 중 ${num(c)}건`,
  H2H: (n, c) => `${num(n)}건 중 ${num(c)}건`,
};

// H2H 만 (승률, 무승부율) 둘 다 받음. 무승부가 과반이면 "박빙"이 아니라
// "AI가 비교 판단을 유보" — 차별 신호 부재가 더 정확한 진단.
type OneLinerFn = (winRate: number, drawRate?: number) => string;
const ONE_LINERS: Record<string, OneLinerFn> = {
  NEUTRAL: (v) =>
    v >= 20
      ? "브랜드를 모르는 질문에서도 자연스럽게 후보로 등장함"
      : v >= 5
      ? "브랜드를 모르는 질문에서 가끔 등장하는 수준"
      : "브랜드를 모르는 질문에서는 거의 떠오르지 않음",
  BRAND_ONLY: (v) =>
    v >= 50
      ? "브랜드 직접 질문 시 대부분 긍정적으로 소개됨"
      : v >= 20
      ? "중립적 설명 위주, 긍정 요소 보강 여지 있음"
      : "긍정 시그널이 약함 — 평판 콘텐츠 보강 필요",
  COMP_ONLY: (v) =>
    v >= 30
      ? "경쟁사 수요를 꽤 흡수하고 있음"
      : v >= 10
      ? "일부 소환되지만 흡수력 제한적"
      : "경쟁사 대안으로 거의 노출되지 않음",
  H2H: (v, draw = 0) => {
    // 무승부 > 60% — AI가 결정 유보. 승률 박빙으로 잘못 읽으면 안 됨.
    if (draw >= 60) return "AI가 비교 판단을 유보 — 차별 신호 부재";
    if (v >= 60) return "비교 질문에서 우위를 유지하고 있음";
    if (v >= 40) return "비교 결과는 박빙 — 특정 경쟁사에서 약점";
    return "비교 질문에서 열세 — 비교 메시지 보강 필요";
  },
};

// 진행 바 — NEUTRAL/COMP_ONLY 는 단일 색 fill, BRAND_ONLY/H2H 는 stacked.
// BRAND_ONLY: 긍정(category color) · 중립(gray) · 부정(red)
// H2H:        승  (category color) · 무   (gray) · 패  (red)
function CompositeBar({
  code,
  primary,
  neutralValue,
  negativeValue,
  primaryColor,
  compact = false,
}: {
  code: string;
  primary: number;
  neutralValue?: number;
  negativeValue?: number;
  primaryColor: string;
  compact?: boolean;
}) {
  const stacked = code === "BRAND_ONLY" || code === "H2H";
  const clamp = (v: number) => Math.max(0, Math.min(100, v));
  // 0% 라도 위치 인지를 위한 최소 도트 (image 의 좌측 점)
  const primaryWidth =
    primary === 0 ? 1.2 : clamp(primary);
  return (
    <div
      className={`relative w-full overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800 ${compact ? "h-1" : "h-1.5"}`}
      role="presentation"
    >
      <div className="absolute inset-y-0 left-0 flex h-full w-full">
        <span
          className="h-full"
          style={{ width: `${primaryWidth}%`, background: primaryColor }}
        />
        {stacked && neutralValue !== undefined ? (
          <span
            className="h-full bg-ink-300 dark:bg-ink-600"
            style={{ width: `${clamp(neutralValue)}%` }}
          />
        ) : null}
        {stacked && negativeValue !== undefined ? (
          <span
            className="h-full bg-rose-500"
            style={{ width: `${clamp(negativeValue)}%` }}
          />
        ) : null}
      </div>
    </div>
  );
}

export function CoreCards({
  brand,
  cards,
  exampleScenarios = {},
  leaders = {},
  weakestH2H = null,
  previousCardByCode = {},
  previousLabel = null,
  compact = false,
}: {
  brand: string;
  cards: CategoryCard[];
  exampleScenarios?: Record<string, string>;
  leaders?: Partial<Record<"NEUTRAL" | "COMP_ONLY", LeaderInfo>>;
  weakestH2H?: WeakestH2H | null;
  previousCardByCode?: Record<string, PreviousCard>;
  previousLabel?: string | null;
  // 압축 모드 — 라벨·수치·델타·표본만. 질문 제목·예시·한줄평·컨텍스트 생략 (그래프 위 요약 스트립용).
  compact?: boolean;
}) {
  const byCode = Object.fromEntries(cards.map((c) => [c.category_code, c]));

  return (
    <div className={compact ? "grid grid-cols-2 gap-3 xl:grid-cols-4" : "grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4"}>
      {CARD_ORDER.map((code) => {
        const card = byCode[code];
        const color = CATEGORY_COLORS[code];
        if (!card) {
          return (
            <Card
              key={code}
              padding="none"
              className={`flex h-full min-h-[92px] flex-col border border-dashed border-hairline ${compact ? "p-2.5" : "min-h-[300px] p-5"}`}
            >
              <div className={`inline-flex items-center gap-1 text-ink-500 ${compact ? "text-[9px] font-semibold" : "text-[11px] font-medium uppercase tracking-wider"}`}>
                <span className={`${compact ? "h-1 w-1" : "h-1.5 w-1.5"} rounded-full`} style={{ background: color }} />
                {CATEGORY_DISPLAY[code]} 질문
              </div>
              <div className="flex flex-1 items-center justify-center text-center">
                <p className={`${compact ? "text-[10px]" : "text-xs"} text-ink-400 dark:text-ink-500`}>
                  이번 회차 미측정
                </p>
              </div>
            </Card>
          );
        }

        // 보정값 기본 표시 — 노이즈성 응답 제외 후 분모/분자
        const excluded = (card.clarification_count || 0) + (card.off_topic_count || 0);
        const hasCorrection = card.effective_denom > 0 && excluded > 0;
        const displayValue = hasCorrection
          ? card.effective_primary_value
          : card.primary_metric_value;
        const displayCount = hasCorrection
          ? card.effective_primary_count
          : card.primary_metric_count;
        const displayDenom = hasCorrection
          ? card.effective_denom
          : card.primary_metric_denom || card.total_rows;
        // 질문-군집 보정 유효표본 — 표시 분모와 같은 축(보정/원시)을 선택. 구 데이터엔 null → n 폴백.
        const displayNEff = hasCorrection
          ? card.effective_n_eff
          : card.primary_metric_n_eff;

        // 0건은 시각적으로 가장 강하게 — ⚠ 심각 pill 분기
        const isZero = displayCount === 0 && displayDenom > 0;

        // 직전 회차 대비 primary metric 델타 (pp)
        const prev = previousCardByCode[code];
        const prevValue = prev
          ? prev.effective_primary_value || prev.primary_metric_value
          : null;
        const deltaPp =
          prevValue !== null && Number.isFinite(prevValue)
            ? displayValue - prevValue
            : null;
        const showDelta = deltaPp !== null && Math.abs(deltaPp) >= EPS_PP;
        const deltaGood = (deltaPp ?? 0) > 0;
        // 검출 한계(MDE) 미만의 변화는 개선/악화(▲/▼ 색)로 승격하지 않는다.
        const mdeRes = mde80Pct(displayCount, displayDenom, displayNEff);
        const mdeThresholdPp = Math.max(
          mdeRes.hasData ? mdeRes.mdePp : 0,
          FALLBACK_MDE_PP,
        );
        const deltaBelowMde =
          showDelta && Math.abs(deltaPp ?? 0) < mdeThresholdPp;

        // BRAND_ONLY / H2H 의 stacked bar 세그먼트.
        // BRAND_ONLY: secondary = 부정 비율, extra = 중립 비율
        // H2H:        secondary = 패배율,   extra = 무승부율
        const neutralValue =
          code === "BRAND_ONLY" || code === "H2H"
            ? Number(card.extra_metric_value || 0)
            : undefined;
        const negativeValue =
          code === "BRAND_ONLY" || code === "H2H"
            ? card.secondary_metric_value
            : undefined;
        const secondaryCount = hasCorrection
          ? card.effective_secondary_count
          : card.secondary_metric_count;
        const context = getContextLine({
          code,
          displayCount,
          secondaryCount,
          neutralValue,
          negativeValue,
          neutralLeader: leaders.NEUTRAL,
          compOnlyLeader: leaders.COMP_ONLY,
          weakestH2H,
        });

         return (
          <Link
            key={code}
            href={`/${brand}/diagnosis?tab=${code}`}
            className="block"
          >
            <Card
              padding="none"
              className={`relative flex h-full flex-col transition hover:border-accent/30 hover:bg-ink-100/40 cursor-pointer ${compact ? "p-2.5" : "p-5"}`}
            >
              {/* 헤더 — 카테고리 라벨은 옅은 검은색, 동그라미만 색상 유지 */}
              <div className="flex items-center justify-between gap-2">
                <div className={`inline-flex items-center gap-1 text-ink-700 dark:text-ink-300 ${compact ? "text-[9px] font-semibold tracking-tight" : "text-[11px] font-medium uppercase tracking-wider"}`}>
                  <span
                    className={`${compact ? "h-1 w-1" : "h-1.5 w-1.5"} rounded-full`}
                    style={{ background: color }}
                  />
                  {CATEGORY_DISPLAY[code] ?? card.category} 질문
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {showDelta ? (
                    deltaBelowMde ? (
                      // 관찰 범위 내 변동(검출 한계 미만) — 중립 스타일, ▲/▼ 금지
                      <span
                        className={`-translate-y-0.5 inline-flex items-center gap-0.5 rounded bg-ink-100 px-1 py-0.5 tabular-nums text-ink-500 dark:bg-ink-800 dark:text-ink-400 ${
                          compact ? "text-[8.5px]" : "text-[10px] font-medium"
                        }`}
                        title={`관찰 범위 내 변동 — 검출 한계(±${mdeThresholdPp.toFixed(1)}pp, 80% 검정력) 미만${previousLabel ? ` · vs ${previousLabel}` : ""}`}
                      >
                        <span>{formatDeltaPp(deltaPp!)}</span>
                        {compact ? null : <span>· 한계 미만</span>}
                      </span>
                    ) : (
                      <span
                        className={`-translate-y-0.5 inline-flex items-center gap-0.5 rounded px-1 py-0.5 tabular-nums ${
                          compact ? "text-[8.5px]" : "text-[10px] font-semibold"
                        } ${
                          deltaGood
                            ? "bg-teal-100 text-teal-700 dark:bg-teal-900/40 dark:text-teal-300"
                            : "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300"
                        }`}
                        title={previousLabel ? `vs ${previousLabel}` : "vs 직전 회차"}
                      >
                        <span>{deltaGood ? "▲" : "▼"}</span>
                        <span>{formatDeltaPp(deltaPp!)}</span>
                      </span>
                    )
                  ) : null}
                  {isZero ? (
                    <span className={`-translate-y-0.5 inline-flex items-center gap-1 rounded bg-rose-100 px-1.5 py-0.5 font-semibold text-rose-700 dark:bg-rose-900/40 dark:text-rose-300 ${compact ? "text-[9px]" : "text-[11px]"}`}>
                      ⚠ 심각
                    </span>
                  ) : null}
                </div>
              </div>

              {compact ? null : (
                <h3 className="mt-1 text-[13px] font-semibold leading-snug text-ink-900 dark:text-ink-50">
                  {TITLES[code]}
                </h3>
              )}

              {compact ? null : (
                <p className="mt-2 mb-3 h-[4.5em] overflow-hidden text-[11px] italic text-ink-500 dark:text-ink-400">
                  예) {exampleScenarios[code] || SCENARIO_FALLBACKS[code]}
                </p>
              )}

              {/* 메인 블록 — big %, 진행 바, 캡션 */}
              <div className={compact ? "mt-0.5" : "mt-2"}>
                <div className="flex items-baseline gap-0.5">
                  <span className={`${compact ? "text-xl font-bold" : "text-5xl font-bold"} tabular-nums text-ink-900 dark:text-ink-50`}>
                    {displayValue.toFixed(1)}
                  </span>
                  <span className={`${compact ? "text-[10px]" : "text-xl"} font-medium text-ink-400 dark:text-ink-500`}>
                    %
                  </span>
                </div>
                <div className={compact ? "mt-1.5" : "mt-3"}>
                  <CompositeBar
                    code={code}
                    primary={displayValue}
                    neutralValue={neutralValue}
                    negativeValue={negativeValue}
                    primaryColor="#14b8a6"
                    compact={compact}
                  />
                </div>
                <div className={`mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 ${compact ? "text-[9px] text-ink-400" : "text-xs text-ink-500 dark:text-ink-400"}`}>
                  <span>{COUNT_CAPTIONS_NEW[code](displayDenom, displayCount)}</span>
                  {!compact ? <CIBadge successes={displayCount} n={displayDenom} nEff={displayNEff} /> : null}
                </div>
                {displayDenom > 0 && displayDenom < LOW_SAMPLE_N && !compact ? (
                  <div className="mt-1.5 inline-flex items-center gap-1 rounded-md bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-700">
                    ⚠ 표본 {displayDenom}건 — 신뢰구간 넓음, 추세 해석 주의
                  </div>
                ) : null}
              </div>

              {compact ? null : (
                <p className="mt-3 text-xs leading-snug text-ink-600 dark:text-ink-300">
                  {code === "H2H"
                    ? ONE_LINERS.H2H(displayValue, Number(card.extra_metric_value || 0))
                    : ONE_LINERS[code](displayValue)}
                </p>
              )}

              {compact || !context ? null : <ContextLine {...context} />}
            </Card>
          </Link>
        );
      })}
    </div>
  );
}

type ContextLineTone = "danger" | "neutral" | "success";

function getContextLine({
  code,
  displayCount,
  secondaryCount,
  neutralValue,
  negativeValue,
  neutralLeader,
  compOnlyLeader,
  weakestH2H,
}: {
  code: string;
  displayCount: number;
  secondaryCount: number;
  neutralValue?: number;
  negativeValue?: number;
  neutralLeader?: LeaderInfo;
  compOnlyLeader?: LeaderInfo;
  weakestH2H?: WeakestH2H | null;
}): { label: string; value: string; detail?: string; tone: ContextLineTone } | null {
  if (code === "NEUTRAL" && neutralLeader) {
    const gap =
      !neutralLeader.isOurs && neutralLeader.ourShare !== null && neutralLeader.ourShare !== undefined
        ? neutralLeader.share - neutralLeader.ourShare
        : null;
    return {
      label: neutralLeader.isOurs ? "카테고리 추천 1위" : "현재 1위",
      value: `${neutralLeader.brand} ${pct(neutralLeader.share)}`,
      detail: gap !== null && gap >= 0.5 ? `${gap.toFixed(1)}pp 뒤짐` : undefined,
      tone: neutralLeader.isOurs ? "success" : "danger",
    };
  }

  if (code === "BRAND_ONLY") {
    return {
      label: "톤 분해",
      value: `중립 ${pct(Number(neutralValue || 0))}`,
      detail: `부정 ${pct(Number(negativeValue || 0))}`,
      tone: Number(negativeValue || 0) >= 15 ? "danger" : "neutral",
    };
  }

  if (code === "COMP_ONLY") {
    const coMentioned = Math.max(0, secondaryCount);
    const surfaced = Math.max(0, displayCount - coMentioned);
    if (compOnlyLeader) {
      const gap =
        !compOnlyLeader.isOurs && compOnlyLeader.ourShare !== null && compOnlyLeader.ourShare !== undefined
          ? compOnlyLeader.share - compOnlyLeader.ourShare
          : null;
      return {
        label: "대안 추천 1위",
        value: `${compOnlyLeader.brand} ${pct(compOnlyLeader.share)}`,
        detail:
          gap !== null && gap >= 0.5
            ? `${gap.toFixed(1)}pp 뒤짐 · 단독 ${num(surfaced)}건 · 공동 ${num(coMentioned)}건`
            : `단독 ${num(surfaced)}건 · 공동 ${num(coMentioned)}건`,
        tone: compOnlyLeader.isOurs ? "success" : "danger",
      };
    }
    return {
      label: "노출 분해",
      value: `단독 ${num(surfaced)}건`,
      detail: `공동 ${num(coMentioned)}건`,
      tone: "neutral",
    };
  }

  if (code === "H2H") {
    const drawRate = Number(neutralValue || 0);
    const lossRate = Number(negativeValue || 0);
    if (weakestH2H) {
      return {
        label: "가장 어려운 상대",
        value: `${weakestH2H.competitor}`,
        detail: `승률 ${pct(weakestH2H.winRate)} · 패배 ${pct(lossRate)} · 무승부 ${pct(drawRate)}`,
        tone: "danger",
      };
    }
    return {
      label: "비교 분해",
      value: `패배 ${pct(lossRate)}`,
      detail: `무승부 ${pct(drawRate)}`,
      tone: lossRate >= 30 ? "danger" : "neutral",
    };
  }

  return null;
}

function ContextLine({
  label,
  value,
  detail,
  tone,
}: {
  label: string;
  value: string;
  detail?: string;
  tone: ContextLineTone;
}) {
  const className =
    tone === "success"
      ? "border-teal-200 bg-teal-50/70 text-teal-900 dark:border-teal-900/40 dark:bg-teal-900/15 dark:text-teal-200"
      : tone === "danger"
      ? "border-rose-200 bg-rose-50/70 text-rose-900 dark:border-rose-900/40 dark:bg-rose-900/15 dark:text-rose-200"
      : "border-ink-200 bg-ink-50 text-ink-800 dark:border-ink-800 dark:bg-ink-900/40 dark:text-ink-200";

  return (
    <div className={`mt-3 rounded-md border px-3 py-2 ${className}`}>
      <div className="text-[10px] font-medium uppercase tracking-wider opacity-70">
        {label}
      </div>
      <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="text-sm font-semibold leading-tight">{value}</span>
        {detail ? (
          <span className="text-[11px] font-medium leading-tight opacity-85">
            {detail}
          </span>
        ) : null}
      </div>
    </div>
  );
}
