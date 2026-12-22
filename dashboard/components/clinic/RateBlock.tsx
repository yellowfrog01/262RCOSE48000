import { Pill } from "@/components/primitives/Pill";
import { COMPARE_LABEL, rateParts } from "@/lib/clinic/diagnosis-copy";
import type { Comparison, RateWithCi } from "@/lib/clinic/monthly-metrics";
import { MetricHelp } from "./MetricHelp";

export const COMPARE_TONE = { first: "muted", no_change: "neutral", up: "win", down: "warn", unavailable: "muted" } as const;

export function compareText(c: Comparison): string {
  if (c.status !== "up" && c.status !== "down") return COMPARE_LABEL[c.status];
  return `${COMPARE_LABEL[c.status]} ${c.delta > 0 ? "+" : ""}${c.delta.toFixed(1)}%p`;
}

/** 숫자 한 덩이: 제목 + 큰 비율과 표본 수 + 뜻 한 줄 + (선택) 변화 뱃지. */
export function RateBlock({
  title,
  meaning,
  rate,
  help,
  comparison,
}: {
  title: string;
  meaning: string;
  rate: RateWithCi;
  help: string;
  comparison?: Comparison;
}) {
  const parts = rateParts(rate);
  return (
    <div className="min-w-0 rounded-2xl border border-hairline bg-surface p-5 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h3 className="break-keep text-[15px] font-semibold text-ink-800 dark:text-ink-100">{title}</h3>
          <MetricHelp text={help} />
        </div>
        {comparison ? <Pill size="md" tone={COMPARE_TONE[comparison.status]}>{compareText(comparison)}</Pill> : null}
      </div>
      {parts ? (
        <p className="mt-3 flex flex-wrap items-baseline gap-x-2.5">
          <span className="text-stat font-bold tabular-nums text-ink-900 dark:text-ink-50">{parts.percent}</span>
          <span className="text-[15px] tabular-nums text-ink-600 dark:text-ink-300">{parts.count}</span>
        </p>
      ) : (
        <p className="mt-3 text-xl font-semibold text-ink-600 dark:text-ink-300">측정 못 함</p>
      )}
      <p className="mt-2 break-keep text-[15px] leading-relaxed text-ink-600 dark:text-ink-300">{meaning}</p>
    </div>
  );
}
