import type { CategoryCard } from "@/types";
import type { PreviousCard } from "@/components/core/CoreCards";
import { mde80Pct } from "@/lib/stats";

const CARD_LABELS: Record<string, string> = {
  NEUTRAL: "중립 질문 언급률",
  BRAND_ONLY: "브랜드 질문 긍정 비율",
  COMP_ONLY: "경쟁사 대안 노출률",
  H2H: "직접 비교 승률",
};

// "핵심 변화"(▲/▼) 승격 임계값 = max(그 카드의 MDE, FALLBACK_MDE_PP).
// method 페이지 독트린과 동일: MDE(80% 검정력) 미만의 변화는 우연과 구분할 수
// 없으므로 개선/악화 근거로 쓰지 않는다. MDE 를 계산할 수 없으면 3pp 폴백.
const FALLBACK_MDE_PP = 3.0;
// 이 값 미만의 변화는 목록에도 올리지 않음 (순수 노이즈 제거용 표시 하한).
const MIN_OBSERVED_PP = 1.0;

function currentValue(c: CategoryCard): number {
  return c.effective_primary_value || c.primary_metric_value;
}

function prevValue(p: PreviousCard): number {
  return p.effective_primary_value || p.primary_metric_value;
}

// 카드의 표시 축(보정/원시)과 동일한 축으로 MDE 임계값 산출.
function thresholdFor(c: CategoryCard): number {
  const useEffective = c.effective_denom > 0;
  const denom = useEffective
    ? c.effective_denom
    : c.primary_metric_denom || c.total_rows;
  const count = useEffective ? c.effective_primary_count : c.primary_metric_count;
  const nEff = useEffective ? c.effective_n_eff : c.primary_metric_n_eff;
  if (!denom || denom <= 0) return FALLBACK_MDE_PP;
  const res = mde80Pct(count, denom, nEff);
  if (!res.hasData) return FALLBACK_MDE_PP;
  return Math.max(res.mdePp, FALLBACK_MDE_PP);
}

interface Mover {
  code: string;
  label: string;
  current: number;
  previous: number;
  delta: number;
  thresholdPp: number;
}

function computeMovers(
  cards: CategoryCard[],
  previousByCode: Record<string, PreviousCard>,
): { up: Mover | null; down: Mover | null; subMde: Mover[] } {
  const significant: Mover[] = [];
  const subMde: Mover[] = [];
  for (const c of cards) {
    const code = c.category_code;
    const prev = previousByCode[code];
    if (!prev) continue;
    const cur = currentValue(c);
    const pv = prevValue(prev);
    const delta = cur - pv;
    if (Math.abs(delta) < MIN_OBSERVED_PP) continue;
    const thresholdPp = thresholdFor(c);
    const mover: Mover = {
      code,
      label: CARD_LABELS[code] ?? code,
      current: cur,
      previous: pv,
      delta,
      thresholdPp,
    };
    // MDE(검출 한계) 미만 → "핵심 변화"로 승격하지 않고 중립 표기로 강등.
    if (Math.abs(delta) < thresholdPp) subMde.push(mover);
    else significant.push(mover);
  }
  const sorted = [...significant].sort((a, b) => b.delta - a.delta);
  const up = sorted[0] && sorted[0].delta > 0 ? sorted[0] : null;
  const last = sorted[sorted.length - 1];
  const down = last && last.delta < 0 ? last : null;
  subMde.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  return { up, down, subMde };
}

function MoverPill({ mover, tone }: { mover: Mover; tone: "up" | "down" }) {
  const palette =
    tone === "up"
      ? "border-teal-200 bg-teal-50/80 text-teal-900 dark:border-teal-900/50 dark:bg-teal-900/20 dark:text-teal-200"
      : "border-rose-200 bg-rose-50/80 text-rose-900 dark:border-rose-900/50 dark:bg-rose-900/20 dark:text-rose-200";
  const arrow = tone === "up" ? "▲" : "▼";
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs ${palette}`}
      title={`검출 한계 ±${mover.thresholdPp.toFixed(1)}pp(80% 검정력) 이상의 변화`}
    >
      <span className="font-semibold">{arrow}</span>
      <span className="font-medium">{mover.label}</span>
      <span className="tabular-nums opacity-80">
        {mover.previous.toFixed(1)}% → {mover.current.toFixed(1)}%
      </span>
      <span className="font-semibold tabular-nums">
        ({mover.delta > 0 ? "+" : ""}
        {mover.delta.toFixed(1)}pp)
      </span>
    </span>
  );
}

// MDE 미만 변화 — ▲/▼ 없이 중립 스타일. "관찰 범위 내 변동(검출 한계 미만)".
function SubMdePill({ mover }: { mover: Mover }) {
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-md border border-ink-200 bg-ink-50/80 px-2 py-1 text-xs text-ink-600 dark:border-ink-700 dark:bg-ink-900/40 dark:text-ink-300"
      title={`검출 한계 ±${mover.thresholdPp.toFixed(1)}pp(80% 검정력) 미만 — 우연과 구분 불가, 개선/악화 근거로 쓰지 않음`}
    >
      <span className="font-medium">{mover.label}</span>
      <span className="tabular-nums opacity-80">
        {mover.previous.toFixed(1)}% → {mover.current.toFixed(1)}%
      </span>
      <span className="tabular-nums">
        ({mover.delta > 0 ? "+" : ""}
        {mover.delta.toFixed(1)}pp)
      </span>
      <span className="text-[10px] text-ink-400 dark:text-ink-500">
        관찰 범위 내 변동 · 검출 한계 미만
      </span>
    </span>
  );
}

export function ChangeBanner({
  cards,
  previousByCode,
  previousLabel,
}: {
  cards: CategoryCard[];
  previousByCode: Record<string, PreviousCard>;
  previousLabel: string | null;
}) {
  // 직전 회차 자체가 없거나 비교 대상 카드가 0개면 숨김
  if (!previousLabel || Object.keys(previousByCode).length === 0) {
    return null;
  }
  const { up, down, subMde } = computeMovers(cards, previousByCode);
  // R3-D: 의미있는 변화가 전혀 없으면 인라인 한 줄로 강등 — 빨간 ⚠심각 배너 위계 보호.
  if (!up && !down && subMde.length === 0) {
    return (
      <p className="px-1 text-[11px] text-ink-500 dark:text-ink-400">
        직전 회차({previousLabel}) 대비 핵심 지표 변화 없음 (±{MIN_OBSERVED_PP}pp 이내)
      </p>
    );
  }
  // 검출 한계 이상 변화가 없고 한계 미만 변동만 있으면 — 배너 위계를 낮춰 중립 표기.
  if (!up && !down) {
    return (
      <div className="flex flex-wrap items-center gap-2 px-1">
        <span className="text-[11px] text-ink-500 dark:text-ink-400">
          직전 회차({previousLabel}) 대비 검출 한계 이상의 변화 없음 —
        </span>
        {subMde.map((m) => (
          <SubMdePill key={m.code} mover={m} />
        ))}
      </div>
    );
  }
  return (
    <div className="rounded-xl border border-ink-200 bg-white px-5 py-4 dark:border-ink-800 dark:bg-ink-950/50">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="text-[10px] font-medium uppercase tracking-wider text-ink-500 dark:text-ink-400">
          이번 회차 핵심 변화
        </span>
        <span className="text-[10px] text-ink-400 dark:text-ink-500">
          vs {previousLabel}
        </span>
      </div>
      <div className="mt-2.5 flex flex-wrap gap-2">
        {up ? <MoverPill mover={up} tone="up" /> : null}
        {down ? <MoverPill mover={down} tone="down" /> : null}
        {subMde.map((m) => (
          <SubMdePill key={m.code} mover={m} />
        ))}
      </div>
    </div>
  );
}
