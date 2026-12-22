"use client";

import { useState } from "react";
import { PromptTrendChart } from "@/components/prompts/PromptTrendChart";
import type { PromptTrendPoint } from "@/lib/trends/prompt";

export interface MetricCard {
  key: string;
  label: string;
  value: string; // 포맷된 퍼센트 문자열
}

// 미니지표 = 클릭 가능한 버튼. 누르면 아래 추이 그래프가 그 지표로 바뀐다.
// 숫자는 검은색으로 통일·크기 축소(요청), 선택된 지표는 테두리/배경으로 강조.
export function PromptMetricsTrend({
  metrics,
  trends,
  defaultKey,
}: {
  metrics: MetricCard[];
  trends: Record<string, PromptTrendPoint[]>;
  defaultKey: string;
}) {
  const initial = metrics.some((m) => m.key === defaultKey)
    ? defaultKey
    : metrics[0]?.key ?? defaultKey;
  const [selected, setSelected] = useState(initial);
  const selectedLabel = metrics.find((m) => m.key === selected)?.label ?? "";

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-5 lg:items-stretch">
      {/* Left Column: Stacked Indicators */}
      <div className="flex flex-col gap-2 lg:col-span-2 justify-between">
        {metrics.map((m) => {
          const active = m.key === selected;
          return (
            <button
              key={m.key}
              type="button"
              onClick={() => setSelected(m.key)}
              aria-pressed={active}
              className={`rounded-2xl p-4 text-left transition-colors flex items-center justify-between gap-3 border ${
                active
                  ? "border-accent bg-accent-soft/10 text-accent dark:border-accent"
                  : "border-hairline bg-surface hover:border-ink-300 dark:hover:border-ink-600"
              }`}
            >
              <div className="flex flex-col">
                <span className={`text-[11px] font-semibold uppercase tracking-wider ${
                  active ? "text-accent" : "text-ink-500 dark:text-ink-400"
                }`}>
                  {m.label}
                </span>
                <span className="mt-1.5 text-2xl font-bold tabular-nums text-ink-900 dark:text-ink-50 leading-none">
                  {m.value}
                </span>
              </div>
              {active ? (
                <span className="h-2 w-2 rounded-full bg-accent shrink-0" aria-hidden />
              ) : null}
            </button>
          );
        })}
      </div>

      {/* Right Column: Chart matching the height */}
      <div className="lg:col-span-3 min-h-0 h-full">
        <PromptTrendChart points={trends[selected] ?? []} metricLabel={selectedLabel} fill />
      </div>
    </div>
  );
}
