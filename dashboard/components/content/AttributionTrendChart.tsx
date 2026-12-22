"use client";

import {
  Area,
  AreaChart,
  CartesianGrid,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { AttributionRunPoint } from "@/lib/content/attribution";
import { LOW_SAMPLE_N } from "@/lib/prompts/metrics";
import { koMonthDay } from "@/lib/format-ko";

// PromptTrendChart 와 동일한 단일 색상(teal) 영역 차트 하우스 스타일.
// 세로 점선 오른쪽이 발행 후 관측이다. 표본이 작으므로 툴팁에 건수를 병기한다.
const COLOR = "#14b8a6";
const GID = "attribution-trend-grad";

interface TrendRow {
  label: string;
  value: number;
  successes: number;
  denom: number;
  phase: "before" | "after";
}

/** 유형별 대표 지표를 0~100 비율로 환산 — TargetAttributionPanel.metricLabel 과 동일 기준. */
function metricOf(
  point: AttributionRunPoint,
  categoryCode: string,
): { successes: number; denom: number } {
  const category = categoryCode.toUpperCase();
  if (category === "H2H" || point.h2hObserved > 0) {
    return { successes: point.wins, denom: point.h2hObserved };
  }
  if (category === "COMP_ONLY" || point.surfacingObserved > 0) {
    return { successes: point.surfaced, denom: point.surfacingObserved };
  }
  return { successes: point.recommended, denom: point.n };
}

export function attributionMetricName(categoryCode: string): string {
  const category = categoryCode.toUpperCase();
  if (category === "H2H") return "승률";
  if (category === "COMP_ONLY") return "소환률";
  return "추천률";
}

export function AttributionTrendChart({
  baseline,
  after,
  categoryCode,
}: {
  baseline: AttributionRunPoint | null;
  after: AttributionRunPoint[];
  categoryCode: string;
}) {
  const ordered: Array<{ point: AttributionRunPoint; phase: "before" | "after" }> = [
    ...(baseline ? [{ point: baseline, phase: "before" as const }] : []),
    ...after.map((point) => ({ point, phase: "after" as const })),
  ];
  if (ordered.length < 2) return null;

  const seen = new Map<string, number>();
  const rows: TrendRow[] = ordered.map(({ point, phase }) => {
    const { successes, denom } = metricOf(point, categoryCode);
    let label = point.published_at ? koMonthDay(point.published_at) : point.run_id.slice(0, 8);
    const dup = seen.get(label) ?? 0;
    seen.set(label, dup + 1);
    if (dup > 0) label = `${label}(${dup + 1})`;
    return {
      label,
      value: denom > 0 ? Math.round((successes / denom) * 1000) / 10 : 0,
      successes,
      denom,
      phase,
    };
  });
  const firstAfter = rows.find((row) => row.phase === "after");
  const metricName = attributionMetricName(categoryCode);

  return (
    <div className="mt-2">
      <ResponsiveContainer width="100%" height={148}>
        <AreaChart data={rows} margin={{ top: 14, right: 8, left: -18, bottom: 0 }}>
          <defs>
            <linearGradient id={GID} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={COLOR} stopOpacity={0.2} />
              <stop offset="100%" stopColor={COLOR} stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid stroke="#eef0f2" strokeDasharray="3 3" vertical={false} />
          <XAxis
            dataKey="label"
            tick={{ fontSize: 10, fill: "#646a73" }}
            axisLine={{ stroke: "#e4e4e7" }}
            tickLine={false}
          />
          <YAxis
            domain={[0, 100]}
            unit="%"
            tick={{ fontSize: 10, fill: "#646a73" }}
            axisLine={{ stroke: "#e4e4e7" }}
            tickLine={false}
            width={40}
          />
          <Tooltip
            contentStyle={{ fontSize: 12, borderRadius: 10, borderColor: "#e4e4e7" }}
            labelStyle={{ fontWeight: 600 }}
            formatter={(value: number | string, _name, item) => {
              const row = item?.payload as TrendRow | undefined;
              const suffix = row
                ? row.denom === 0
                  ? " (관측 없음)"
                  : ` (${row.successes}/${row.denom}${row.denom < LOW_SAMPLE_N ? " ⚠ 표본 적음" : ""})`
                : "";
              const phase = row?.phase === "before" ? " · 발행 전" : "";
              return [`${Number(value).toFixed(1)}%${suffix}${phase}`, metricName];
            }}
          />
          {firstAfter ? (
            <ReferenceLine
              x={firstAfter.label}
              stroke="#a1a1aa"
              strokeDasharray="4 3"
              label={{
                value: "발행 후 →",
                position: "top",
                fontSize: 10,
                fill: "#71717a",
              }}
            />
          ) : null}
          <Area
            type="monotone"
            dataKey="value"
            name={metricName}
            stroke={COLOR}
            strokeWidth={2}
            fill={`url(#${GID})`}
            dot={{ r: 2.5, strokeWidth: 0, fill: COLOR }}
            activeDot={{ r: 4 }}
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
      <p className="mt-0.5 text-[10px] leading-relaxed text-ink-400">
        {metricName} 회차별 추이 — 세로 점선 오른쪽이 발행 후 관측입니다. 표본이
        작은 회차(⚠)는 변동이 클 수 있습니다.
      </p>
    </div>
  );
}
