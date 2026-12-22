"use client";

import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { LOW_SAMPLE_N } from "@/lib/prompts/metrics";
import type { PromptTrendPoint } from "@/lib/trends/prompt";

// 인용출처 도메인 추이(DomainTrendChart)와 동일한 그래프 UI — accent(주황) 영역 차트.
const COLOR = "#14b8a6";
const GID = "prompt-trend-grad";

// 단일 프롬프트의 핵심 지표 회차별 추이.
// 프롬프트 단위는 표본(n)이 작아 변동이 큼 → 캡션에 정직하게 표기.
export function PromptTrendChart({
  points,
  metricLabel,
  fill = false,
  title,
  headingClassName = "text-[15px] font-bold text-ink-900",
  headerExtra,
}: {
  points: PromptTrendPoint[];
  metricLabel: string;
  // true면 부모 셀 높이를 가득 채움(grid items-stretch와 함께 옆 카드와 높이 정렬).
  fill?: boolean;
  // 제목 텍스트 override (기본: "{metricLabel} 회차별 추이")
  title?: string;
  // 제목 스타일 override (다른 카드 제목과 통일할 때 사용)
  headingClassName?: string;
  // 제목 우측에 끼울 추가 컨트롤 (예: 경쟁사 선택 드롭다운)
  headerExtra?: React.ReactNode;
}) {
  const heading = title ?? `${metricLabel} 회차별 추이`;
  if (points.length < 2) {
    return (
      <div className={`rounded-2xl bg-surface px-5 py-4 ${fill ? "flex h-full flex-col" : ""}`}>
        <div className="mb-3 flex items-center justify-between gap-2">
          <span className={headingClassName}>{heading}</span>
          {headerExtra}
        </div>
        <div className={`rounded-2xl border border-dashed border-hairline bg-surface-2 px-5 py-8 text-center ${fill ? "flex min-h-[190px] flex-1 items-center justify-center" : ""}`}>
          <p className="mx-auto max-w-md text-[12px] leading-relaxed text-ink-500">
            {points.length === 1
              ? `현재 ${metricLabel} 측정값 1개가 기준점으로 기록됐습니다. 다음 회차부터 변화가 선그래프로 이어집니다.`
              : `회차가 누적되면 ${metricLabel} 변화가 이 위치에 선그래프로 표시됩니다.`}
          </p>
        </div>
      </div>
    );
  }

  const rows = points.map((p) => ({
    label: p.label,
    value: Math.round(p.value * 10) / 10,
    n: p.n,
    successes: p.successes,
  }));
  const values = rows.map((r) => r.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = Math.max(10, max - min);
  const lo = Math.max(0, Math.floor((min - span * 0.25) / 5) * 5);
  const hi = Math.min(100, Math.ceil((max + span * 0.25) / 5) * 5);

  return (
    <div className={`rounded-2xl bg-surface px-5 py-4 ${fill ? "flex h-full flex-col" : ""}`}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <span className={headingClassName}>{heading}</span>
        {headerExtra}
      </div>
      <div className={fill ? "min-h-0 flex-1" : ""}>
      <ResponsiveContainer width="100%" height={fill ? "100%" : 264}>
        <AreaChart data={rows} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
          <defs>
            <linearGradient id={GID} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={COLOR} stopOpacity={0.22} />
              <stop offset="100%" stopColor={COLOR} stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid stroke="#eef0f2" strokeDasharray="3 3" vertical={false} />
          <XAxis
            dataKey="label"
            tick={{ fontSize: 11, fill: "#646a73" }}
            axisLine={{ stroke: "#e4e4e7" }}
            tickLine={false}
          />
          <YAxis
            domain={[lo, hi]}
            unit="%"
            tick={{ fontSize: 11, fill: "#646a73" }}
            axisLine={{ stroke: "#e4e4e7" }}
            tickLine={false}
            width={44}
          />
          <Tooltip
            contentStyle={{ fontSize: 12, borderRadius: 10, borderColor: "#e4e4e7" }}
            labelStyle={{ fontWeight: 600 }}
            formatter={(v: number | string, _name, item) => {
              const p = item?.payload as { n: number; successes: number } | undefined;
              const suffix = p
                ? ` (${p.successes}/${p.n}${p.n > 0 && p.n < LOW_SAMPLE_N ? " ⚠" : ""})`
                : "";
              return [`${Number(v).toFixed(1)}%${suffix}`, metricLabel];
            }}
          />
          <Area
            type="monotone"
            dataKey="value"
            name={metricLabel}
            stroke={COLOR}
            strokeWidth={2}
            fill={`url(#${GID})`}
            dot={{ r: 2.5, strokeWidth: 0, fill: COLOR }}
            activeDot={{ r: 4 }}
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
      </div>
    </div>
  );
}
