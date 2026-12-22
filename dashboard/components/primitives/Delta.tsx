import { pct } from "@/lib/format";
import { mde80Pct } from "@/lib/stats";
import type { CategoryCard } from "@/types";

export interface ComparableCategoryMetric {
  primary_metric_value: number;
  effective_primary_value?: number;
  effective_denom?: number;
  clarification_count?: number;
  off_topic_count?: number;
}

// MDE 미만 델타는 ▲/▼ 로 승격하지 않음 (method 페이지 독트린) — 폴백 임계값.
const FALLBACK_MDE_PP = 3.0;

/** 카드의 표시용 대표 metric(off-topic 보정 반영) — 회차 비교 기준값. */
export function cardPrimaryValue(card: ComparableCategoryMetric | undefined | null): number | null {
  if (!card) return null;
  const excluded = (card.clarification_count || 0) + (card.off_topic_count || 0);
  const isSnapshotMetric =
    card.clarification_count === undefined && card.off_topic_count === undefined;
  const hasCorrection =
    (card.effective_denom ?? 0) > 0 && (excluded > 0 || isSnapshotMetric);
  return hasCorrection
    ? card.effective_primary_value ?? card.primary_metric_value
    : card.primary_metric_value;
}

/** 카드의 primary 지표에 대한 델타 승격 임계값 = max(카드 MDE, 3pp).
 *  SectionDelta/PctDelta 의 `mdePp` prop 에 넘겨 검출 한계 미만 변화를
 *  "관찰 범위 내 변동"으로 강등한다. */
export function cardMdePp(card: CategoryCard | undefined | null): number {
  if (!card) return FALLBACK_MDE_PP;
  const useEffective = card.effective_denom > 0;
  const denom = useEffective
    ? card.effective_denom
    : card.primary_metric_denom || card.total_rows;
  const count = useEffective
    ? card.effective_primary_count
    : card.primary_metric_count;
  const nEff = useEffective ? card.effective_n_eff : card.primary_metric_n_eff;
  if (!denom || denom <= 0) return FALLBACK_MDE_PP;
  const res = mde80Pct(count, denom, nEff);
  return Math.max(res.hasData ? res.mdePp : 0, FALLBACK_MDE_PP);
}

/** 섹션 상단 회차 비교 배너 — "지표명 before → after (Δ)". */
export function SectionDelta({
  label,
  before,
  after,
  previousLabel,
  higherIsBetter = true,
  mdePp = null,
}: {
  label: string;
  before: number | null | undefined;
  after: number | null | undefined;
  previousLabel: string | null;
  higherIsBetter?: boolean;
  // 검출 한계(%p) — cardMdePp(card) 로 계산해 전달. |Δ| < mdePp 면 ▲/▼ 대신
  // 중립("관찰 범위 내 변동 · 검출 한계 미만") 표기. null 이면 기존 동작 유지.
  mdePp?: number | null;
}) {
  if (after === null || after === undefined || !Number.isFinite(after)) return null;
  const hasPrev = before !== null && before !== undefined && Number.isFinite(before);
  const d = hasPrev ? after - (before as number) : 0;
  const eps = 0.05;
  const belowMde =
    hasPrev && mdePp !== null && Number.isFinite(mdePp) && Math.abs(d) < mdePp;
  const arrow = belowMde ? "▬" : d > eps ? "▲" : d < -eps ? "▼" : "▬";
  const good = !belowMde && (higherIsBetter ? d > eps : d < -eps);
  const flat = Math.abs(d) <= eps || belowMde;
  const tone = !hasPrev
    ? "border-ink-200 bg-ink-50 dark:border-ink-800 dark:bg-ink-900/40"
    : flat
      ? "border-ink-200 bg-ink-50 dark:border-ink-800 dark:bg-ink-900/40"
      : good
        ? "border-emerald-200 bg-emerald-50/60 dark:border-emerald-900/40 dark:bg-emerald-900/10"
        : "border-rose-200 bg-rose-50/60 dark:border-rose-900/40 dark:bg-rose-900/10";
  const deltaColor = flat
    ? "text-ink-500 dark:text-ink-400"
    : good
      ? "text-emerald-700 dark:text-emerald-300"
      : "text-rose-700 dark:text-rose-300";
  return (
    <div className={`flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-xl border px-4 py-3 ${tone}`}>
      <span className="text-xs font-medium text-ink-600 dark:text-ink-300">{label}</span>
      {hasPrev ? (
        <span className="text-sm tabular-nums text-ink-500 dark:text-ink-400">
          {pct(before)} <span className="text-ink-400">→</span>{" "}
          <span className="font-semibold text-ink-900 dark:text-ink-50">{pct(after)}</span>
        </span>
      ) : (
        <span className="text-sm font-semibold tabular-nums text-ink-900 dark:text-ink-50">
          {pct(after)}
        </span>
      )}
      {hasPrev ? (
        <span
          className={`text-xs font-semibold tabular-nums ${deltaColor}`}
          title={
            belowMde
              ? `관찰 범위 내 변동 — 검출 한계(±${Number(mdePp).toFixed(1)}pp, 80% 검정력) 미만이라 개선/악화 근거로 쓰지 않음`
              : undefined
          }
        >
          {arrow} {d > 0 ? "+" : ""}
          {d.toFixed(1)}pp
          {belowMde ? (
            <span className="ml-1 font-normal text-ink-400 dark:text-ink-500">
              검출 한계 미만
            </span>
          ) : null}
        </span>
      ) : (
        <span className="text-[10px] text-ink-400 dark:text-ink-500">직전 회차 없음 · 신규</span>
      )}
      {previousLabel ? (
        <span className="text-[10px] text-ink-400 dark:text-ink-500">vs {previousLabel}</span>
      ) : null}
    </div>
  );
}

/**
 * before → after 퍼센트포인트 변화 표시 (세부 섹션 회차 비교용).
 * before 가 null/undefined 면 "신규" 표기. higherIsBetter 로 색 방향 결정.
 */
export function PctDelta({
  before,
  after,
  higherIsBetter = true,
  digits = 1,
  mdePp = null,
}: {
  before: number | null | undefined;
  after: number;
  higherIsBetter?: boolean;
  digits?: number;
  // 검출 한계(%p). |Δ| < mdePp 면 색·화살표 강조 없이 중립 표기.
  // 행 단위(경쟁사별 등) 소표본 델타는 호출부에서 mdePp 를 못 구하면 기존
  // 동작 유지 — 그런 셀은 참고용 관찰 지표로만 읽어야 한다.
  mdePp?: number | null;
}) {
  if (before === null || before === undefined || !Number.isFinite(before)) {
    return (
      <span className="block text-[10px] tabular-nums text-ink-400 dark:text-ink-500">
        직전 — · 신규
      </span>
    );
  }
  const d = after - before;
  const eps = 0.05;
  const belowMde = mdePp !== null && Number.isFinite(mdePp) && Math.abs(d) < mdePp;
  const arrow = belowMde ? "▬" : d > eps ? "▲" : d < -eps ? "▼" : "▬";
  const good = !belowMde && (higherIsBetter ? d > eps : d < -eps);
  const flat = Math.abs(d) <= eps || belowMde;
  const color = flat
    ? "text-ink-400 dark:text-ink-500"
    : good
      ? "text-emerald-600 dark:text-emerald-400"
      : "text-rose-600 dark:text-rose-400";
  return (
    <span
      className={`block text-[10px] tabular-nums ${color}`}
      title={
        belowMde
          ? `관찰 범위 내 변동 — 검출 한계(±${Number(mdePp).toFixed(1)}pp) 미만`
          : undefined
      }
    >
      <span className="text-ink-400 dark:text-ink-500">{pct(before, digits)} →</span>{" "}
      {arrow} {d > 0 ? "+" : ""}
      {d.toFixed(digits)}pp
    </span>
  );
}

/** 정수 카운트 before → after (질문 수·승 등). */
export function CountDelta({
  before,
  after,
  higherIsBetter = true,
}: {
  before: number | null | undefined;
  after: number;
  higherIsBetter?: boolean;
}) {
  if (before === null || before === undefined || !Number.isFinite(before)) {
    return null;
  }
  const d = after - before;
  if (d === 0) return null;
  const good = higherIsBetter ? d > 0 : d < 0;
  const color = good
    ? "text-emerald-600 dark:text-emerald-400"
    : "text-rose-600 dark:text-rose-400";
  return (
    <span className={`ml-1 text-[10px] tabular-nums ${color}`}>
      ({d > 0 ? "+" : ""}
      {d})
    </span>
  );
}
