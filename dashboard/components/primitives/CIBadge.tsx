import { autoCI95Pct, isNEffValid } from "@/lib/stats";

interface CIBadgeProps {
  successes: number;
  n: number;
  // 질문-군집 보정 유효표본 n_eff = n/DEFF (파이프라인 05 산출). 없으면 n 폴백.
  nEff?: number | null;
  className?: string;
}

// 점추정 뒤에 붙는 95% CI 배지. n 없으면 렌더 안 함.
// 방법 자동 선택 (lib/stats.ts:autoCI95Pct 단일 독트린):
//   k≥5 & p̂≥5% → Wilson / 희귀 결과(k<5 또는 p̂<5%) → Jeffreys — 둘 다 n_eff 기준.
// 툴팁에 방법("Jeffreys, 군집 보정" 등)과 보정 여부를 명시.
export function CIBadge({ successes, n, nEff = null, className = "" }: CIBadgeProps) {
  if (!Number.isFinite(n) || n <= 0) return null;
  const adjusted = isNEffValid(n, nEff);
  const ci = autoCI95Pct(successes, n, nEff);
  const title = adjusted
    ? `n=${n} · n_eff=${Number(nEff).toFixed(1)} · 95% CI (${ci.methodLabel}) · 질문-군집 보정(DEFF) 반영`
    : `n=${ci.n} · 95% CI (${ci.methodLabel})`;
  return (
    <span
      className={`inline-flex items-center gap-1 text-[10px] tabular-nums text-ink-500 dark:text-ink-400 ${className}`}
      title={title}
    >
      <span>95% CI</span>
      <span className="font-medium">
        [{ci.low.toFixed(1)}, {ci.high.toFixed(1)}]
      </span>
    </span>
  );
}
