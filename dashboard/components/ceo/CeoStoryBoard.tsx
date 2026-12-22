"use client";

import { useState } from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  CEO_METRICS,
  type CeoDetailPanels,
  type CeoMetricCode,
  type CeoSparkPoint,
  type CeoTile,
  type CeoTrendPoint,
} from "@/lib/ceo-home/contracts";

function signedDelta(delta: number | null): string {
  if (delta === null) return "";
  const sign = delta > 0 ? "+" : "";
  return `${sign}${delta.toFixed(1)}%p`;
}

function axisDomain(points: CeoTrendPoint[]): [number, number] {
  const values = points
    .flatMap((point) => CEO_METRICS.map((metric) => point[metric.code]))
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (values.length === 0) return [0, 100];
  const min = Math.min(...values);
  const max = Math.max(...values);
  const pad = Math.max(3, (max - min) * 0.25);
  return [
    Math.max(0, Math.floor((min - pad) / 5) * 5),
    Math.min(100, Math.ceil((max + pad) / 5) * 5),
  ];
}

/** x축 눈금: 날짜 + 해당 구간 발행 마커(▲n) */
function MarkerTick(props: {
  x?: number;
  y?: number;
  payload?: { value?: string };
  publishedByLabel: Map<string, number>;
}) {
  const { x = 0, y = 0, payload, publishedByLabel } = props;
  const label = payload?.value ?? "";
  const published = publishedByLabel.get(label) ?? 0;
  return (
    <g transform={`translate(${x},${y})`}>
      <text dy={12} textAnchor="middle" fontSize={11} fill="#646a73">
        {label}
      </text>
      {published > 0 ? (
        <text dy={26} textAnchor="middle" fontSize={10} fill="#0d9488" fontWeight={700}>
          ▲{published}
        </text>
      ) : null}
    </g>
  );
}

const LINE_COLORS = ["#94a3b8", "#c4b5fd", "#fca5a5", "#fcd34d", "#a5b4fc", "#86efac"];
const OURS_COLOR = "#14B8A6";

function lineColor(index: number, emphasize: boolean): string {
  return emphasize ? OURS_COLOR : LINE_COLORS[index % LINE_COLORS.length];
}

interface TrendSeries {
  name: string;
  values: Array<number | null>;
  emphasize?: boolean;
  /** 행 색 점과의 매핑 유지를 위해 호출부에서 원래 인덱스 기준 색을 고정해 넘긴다. */
  color?: string;
}

/**
 * 세 패널이 공유하는 회차별 멀티라인 — 공유 % 축이라 선 간 크기 비교가 정직하다.
 * 강조 선(우리)은 굵은 청록, 나머지는 인덱스 색(아래 목록의 색 점과 동일 매핑).
 * 시점이 2개 미만이면 선이 될 수 없으므로 렌더하지 않는다.
 */
function TrendLinesChart({
  labels,
  series,
  height = 130,
  fill = false,
}: {
  labels: string[];
  series: TrendSeries[];
  height?: number;
  /** true면 고정 px 대신 부모의 남는 높이를 채운다 (부모가 높이를 가져야 함). */
  fill?: boolean;
}) {
  const usable = labels.filter((_, i) =>
    series.some((s) => s.values[i] !== null && s.values[i] !== undefined),
  ).length;
  if (series.length === 0 || usable < 2) return null;
  const data = labels.map((label, i) => {
    const row: Record<string, string | number | null> = { label };
    for (const s of series) row[s.name] = s.values[i] ?? null;
    return row;
  });
  return (
    <div className={fill ? "h-full min-h-[60px]" : "mb-3 last:mb-0"}>
      <ResponsiveContainer width="100%" height={fill ? "100%" : height}>
        <LineChart data={data} margin={{ top: 6, right: 6, left: -28, bottom: 0 }}>
          <XAxis dataKey="label" tick={{ fontSize: 9, fill: "#94a3b8" }} axisLine={false} tickLine={false} />
          <YAxis unit="%" tick={{ fontSize: 9, fill: "#94a3b8" }} axisLine={false} tickLine={false} />
          <Tooltip
            formatter={(v: number | string) => (v == null ? "—" : `${Number(v).toFixed(1)}%`)}
            contentStyle={{ fontSize: 11, borderRadius: 8, borderColor: "#e4e4e7" }}
          />
          {series.map((s, i) => {
            const color = s.color ?? lineColor(i, Boolean(s.emphasize));
            return (
              <Line
                key={s.name}
                dataKey={s.name}
                stroke={color}
                strokeWidth={s.emphasize ? 2.5 : 1.2}
                dot={{ r: s.emphasize ? 2.5 : 1.5, strokeWidth: 0, fill: color }}
                connectNulls
              />
            );
          })}
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

/** 경쟁사별 trend 배열(각자 시점 목록 보유)을 공유 라벨 축 + 시리즈로 변환. */
function competitorTrendAxis(
  rows: Array<{ competitor: string; trend: CeoSparkPoint[] }>,
): { labels: string[]; series: TrendSeries[] } {
  const labels: string[] = [];
  for (const row of rows) {
    for (const point of row.trend) {
      if (!labels.includes(point.label)) labels.push(point.label);
    }
  }
  return {
    labels,
    series: rows.map((row) => ({
      name: row.competitor,
      values: labels.map(
        (label) => row.trend.find((point) => point.label === label)?.value ?? null,
      ),
    })),
  };
}

/** 경쟁사가 많아도 차트가 스파게티가 되지 않도록: 기본 상위 N개만 켜고 행 클릭으로 토글. */
const DEFAULT_VISIBLE_LINES = 3;

function useVisibleLines(allNames: string[], alwaysOn: string[] = []) {
  const [visible, setVisible] = useState<Set<string>>(
    () => new Set([...alwaysOn, ...allNames.slice(0, DEFAULT_VISIBLE_LINES)]),
  );
  const toggle = (name: string) => {
    if (alwaysOn.includes(name)) return;
    setVisible((current) => {
      const next = new Set(current);
      if (next.has(name)) {
        // 최소 한 선은 항상 유지 — 마지막 선은 끌 수 없다.
        if (next.size <= 1) return current;
        next.delete(name);
      } else {
        next.add(name);
      }
      return next;
    });
  };
  return { visible, toggle };
}

function NeutralPanel({ panels }: { panels: CeoDetailPanels }) {
  const { rows, ourRank, previousOurRank, shareTrend } = panels.neutralRanking;
  const allSeries: TrendSeries[] = shareTrend.series.map((s, i) => ({
    name: s.brand,
    values: s.values,
    emphasize: s.isOurs,
    color: lineColor(i, s.isOurs),
  }));
  const oursNames = allSeries.filter((s) => s.emphasize).map((s) => s.name);
  const { visible, toggle } = useVisibleLines(
    allSeries.filter((s) => !s.emphasize).map((s) => s.name),
    oursNames,
  );
  const seriesByName = new Map(allSeries.map((s) => [s.name, s]));
  // 우리 브랜드 선이 없는 추이(경쟁사만 남은 차트)는 오독을 낳으므로 통째로 숨긴다.
  const hasOurLine = oursNames.length > 0;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="text-xs font-semibold text-ink-800 dark:text-ink-100">
        업종 질문에서 AI가 올린 브랜드 순위
      </div>
      {ourRank !== null ? (
        <p className="mt-1 text-[11px] text-ink-500">
          우리 순위 <span className="font-bold text-accent">{ourRank}위</span>
          {previousOurRank !== null && previousOurRank !== ourRank
            ? ` (전회 ${previousOurRank}위)`
            : ""}
        </p>
      ) : null}
      <div className="mt-3">
        {hasOurLine ? (
          <TrendLinesChart
            labels={shareTrend.labels}
            series={allSeries.filter((s) => visible.has(s.name))}
          />
        ) : null}
      </div>
      {/* 순위 행 = 차트 범례 겸 토글 (경쟁대안/직접비교 패널과 동일한 상호작용). */}
      <ul className="mt-1 min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-1">
        {rows.map((row) => {
          const series = seriesByName.get(row.brand);
          const hasLine = hasOurLine && Boolean(series);
          const on = hasLine && visible.has(row.brand);
          const toggleable = hasLine && !row.isOurs;
          return (
            <li key={`${row.rank}-${row.brand}`}>
              <button
                type="button"
                onClick={() => toggle(row.brand)}
                disabled={!toggleable}
                title={toggleable ? (on ? "차트에서 숨기기" : "차트에 표시") : undefined}
                className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                  row.isOurs
                    ? "bg-accent-soft/70 font-semibold text-teal-900 dark:text-teal-200"
                    : !toggleable
                      ? "text-ink-600 dark:text-ink-300"
                      : on
                        ? "text-ink-600 hover:bg-ink-100 dark:text-ink-300 dark:hover:bg-ink-800/40"
                        : "text-ink-400 hover:bg-ink-50"
                }`}
              >
                <span className="w-5 tabular-nums text-ink-400">{row.rank}</span>
                {hasLine ? (
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{
                      background: on ? series?.color : "transparent",
                      boxShadow: on ? undefined : `inset 0 0 0 1.5px ${series?.color}`,
                    }}
                  />
                ) : null}
                <span className="truncate">{row.brand}</span>
                <span className="ml-auto tabular-nums text-[11px]">{row.share.toFixed(1)}%</span>
              </button>
            </li>
          );
        })}
        {rows.length === 0 ? (
          <li className="text-[11px] leading-relaxed text-ink-400">
            아직 순위 데이터가 없습니다 — 다음 진단부터 이 자리에 브랜드 순위와
            점유 추이가 표시됩니다.
          </li>
        ) : null}
      </ul>
    </div>
  );
}

function BrandOnlyPanel({ panels }: { panels: CeoDetailPanels }) {
  const { positive, neutral, negative, insufficient, total } = panels.brandOnly;
  // 고정 높이 카드 안에서 추이 차트가 남는 공간을 채운다 (공백/스크롤 방지).
  const rows = [
    { label: "긍정적으로 답함", value: positive, color: "bg-teal-500" },
    { label: "중립적으로 답함", value: neutral, color: "bg-ink-300" },
    { label: "부정적으로 답함", value: negative, color: "bg-rose-400" },
    { label: "정보가 부족해 제대로 답 못함", value: insufficient, color: "bg-amber-400" },
  ];
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="text-xs font-semibold text-ink-800 dark:text-ink-100">
        우리를 콕 집어 물었을 때 AI의 답변 구성
      </div>
      <p className="mt-1 text-[11px] text-ink-500">유효 응답 {total}건 기준</p>
      {total > 0 ? (
        <div className="mt-2 flex h-2.5 overflow-hidden rounded-full bg-ink-100">
          {rows.map((row) =>
            row.value > 0 ? (
              <div
                key={row.label}
                className={row.color}
                style={{ width: `${(row.value / total) * 100}%` }}
              />
            ) : null,
          )}
        </div>
      ) : null}
      <ul className="mt-2 space-y-1">
        {rows.map((row) => (
          <li key={row.label} className="flex items-center gap-2 text-xs text-ink-600 dark:text-ink-300">
            <span className={`h-2 w-2 rounded-full ${row.color}`} />
            <span>{row.label}</span>
            <span className="ml-auto tabular-nums">
              {row.value}건{total > 0 ? ` · ${((row.value / total) * 100).toFixed(0)}%` : ""}
            </span>
          </li>
        ))}
      </ul>
      {panels.brandOnly.insufficientTrend.length >= 2 ? (
        <div className="mt-2.5 flex min-h-[100px] flex-1 flex-col">
          <div className="text-[11px] font-semibold text-ink-600 dark:text-ink-300">
            정보 부족 비율 추이
          </div>
          <div className="mt-0.5 min-h-0 flex-1">
            <TrendLinesChart
              fill
              labels={panels.brandOnly.insufficientTrend.map((point) => point.label)}
              series={[
                {
                  name: "정보 부족",
                  values: panels.brandOnly.insufficientTrend.map((point) => point.value),
                  emphasize: true,
                  color: "#f59e0b",
                },
              ]}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** 경쟁사 행 = 차트 범례 겸 토글. 색 점이 채워져 있으면 표시 중, 테두리만이면 숨김. */
function CompetitorRow({
  color,
  on,
  onToggle,
  children,
}: {
  color: string;
  on: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onToggle}
        className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition ${
          on
            ? "bg-ink-50/70 text-ink-700 hover:bg-ink-100 dark:bg-ink-800/40 dark:text-ink-200"
            : "text-ink-400 hover:bg-ink-50"
        }`}
        title={on ? "차트에서 숨기기" : "차트에 표시"}
      >
        <span
          className="h-2 w-2 shrink-0 rounded-full"
          style={{
            background: on ? color : "transparent",
            boxShadow: on ? undefined : `inset 0 0 0 1.5px ${color}`,
          }}
        />
        {children}
      </button>
    </li>
  );
}

function CompOnlyPanel({ panels }: { panels: CeoDetailPanels }) {
  const axis = competitorTrendAxis(panels.compOnly);
  const { visible, toggle } = useVisibleLines(panels.compOnly.map((r) => r.competitor));
  const series = axis.series.map((s, i) => ({ ...s, color: lineColor(i, false) }));
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="text-xs font-semibold text-ink-800 dark:text-ink-100">
        대안으로 등장한 비율
      </div>
      {panels.compOnlyRank.ourRank !== null ? (
        <p className="mt-1 text-[11px] text-ink-500">
          대안 후보 순위에서 우리{" "}
          <span className="font-bold text-accent">{panels.compOnlyRank.ourRank}위</span>
          {panels.compOnlyRank.previousOurRank !== null &&
          panels.compOnlyRank.previousOurRank !== panels.compOnlyRank.ourRank
            ? ` (전회 ${panels.compOnlyRank.previousOurRank}위)`
            : ""}
        </p>
      ) : null}
      <div className="mt-3">
        <TrendLinesChart
          labels={axis.labels}
          series={series.filter((s) => visible.has(s.name))}
        />
      </div>
      <ul className="mt-1 min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-1 lg:max-h-none max-h-56">
        {panels.compOnly.map((row, i) => (
          <CompetitorRow
            key={row.competitor}
            color={lineColor(i, false)}
            on={visible.has(row.competitor)}
            onToggle={() => toggle(row.competitor)}
          >
            <span className="truncate">{row.competitor}를 찾는 질문</span>
            <span className="ml-auto tabular-nums">
              <span className="font-semibold text-teal-700">{row.appearedRate.toFixed(0)}%</span>
            </span>
          </CompetitorRow>
        ))}
        {panels.compOnly.length === 0 ? (
          <li className="text-[11px] text-ink-400">경쟁사 대상 질문 데이터가 없습니다.</li>
        ) : null}
      </ul>
    </div>
  );
}

function H2HPanel({ panels }: { panels: CeoDetailPanels }) {
  const axis = competitorTrendAxis(panels.h2h);
  const { visible, toggle } = useVisibleLines(panels.h2h.map((r) => r.competitor));
  const series = axis.series.map((s, i) => ({ ...s, color: lineColor(i, false) }));
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="text-xs font-semibold text-ink-800 dark:text-ink-100">
        직접 비교 승률
      </div>
      <div className="mt-3">
        <TrendLinesChart
          labels={axis.labels}
          series={series.filter((s) => visible.has(s.name))}
        />
      </div>
      <ul className="mt-1 min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-1 lg:max-h-none max-h-56">
        {panels.h2h.map((row, i) => (
          <CompetitorRow
            key={row.competitor}
            color={lineColor(i, false)}
            on={visible.has(row.competitor)}
            onToggle={() => toggle(row.competitor)}
          >
            <span className="truncate">{row.competitor}</span>
            <span className="ml-auto tabular-nums">
              <span className="font-semibold text-teal-700">승 {row.wins}</span>
              {" · "}무 {row.draws}
              {" · "}
              <span className="text-rose-600">패 {row.losses}</span>
            </span>
          </CompetitorRow>
        ))}
        {panels.h2h.length === 0 ? (
          <li className="text-[11px] text-ink-400">직접 비교 질문 데이터가 없습니다.</li>
        ) : null}
      </ul>
    </div>
  );
}

export function CeoStoryBoard({
  tiles,
  points,
  panels,
}: {
  tiles: CeoTile[];
  points: CeoTrendPoint[];
  panels: CeoDetailPanels;
}) {
  const [selected, setSelected] = useState<CeoMetricCode>("NEUTRAL");
  const domain = axisDomain(points);
  const publishedByLabel = new Map(
    points.map((point) => [point.label, point.publishedCount]),
  );
  const hasMarkers = points.some((point) => point.publishedCount > 0);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {CEO_METRICS.map((metric) => {
          const tile = tiles.find((row) => row.code === metric.code);
          const active = selected === metric.code;
          return (
            <button
              key={metric.code}
              type="button"
              onClick={() => setSelected(metric.code)}
              className={`rounded-2xl border px-4 py-3 text-left transition ${
                active
                  ? "border-transparent bg-white shadow-md ring-2 dark:bg-ink-900"
                  : "border-hairline bg-surface hover:bg-white dark:hover:bg-ink-900"
              }`}
              style={active ? { ["--tw-ring-color" as string]: metric.color } : undefined}
            >
              <div className="flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full" style={{ background: metric.color }} />
                <span className="text-xs font-semibold text-ink-800 dark:text-ink-100">
                  {metric.label}
                </span>
              </div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="text-2xl font-bold tabular-nums tracking-tight text-ink-900 dark:text-ink-50">
                  {tile?.value !== null && tile?.value !== undefined
                    ? `${tile.value.toFixed(1)}%`
                    : "—"}
                </span>
                {tile?.delta !== null && tile?.delta !== undefined ? (
                  <span
                    className={`text-[11px] font-semibold tabular-nums ${
                      tile.delta > 0
                        ? "text-teal-600"
                        : tile.delta < 0
                          ? "text-rose-500"
                          : "text-ink-400"
                    }`}
                  >
                    {signedDelta(tile.delta)}
                  </span>
                ) : null}
              </div>
              <p className="mt-1 line-clamp-2 text-[10px] leading-snug text-ink-400">
                {metric.question}
                {tile && tile.denom > 0 ? ` (${tile.count}/${tile.denom}건)` : ""}
              </p>
            </button>
          );
        })}
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.8fr)_minmax(0,1fr)]">
        <div className="rounded-2xl border border-hairline bg-surface px-5 py-4 lg:flex lg:h-[clamp(280px,35vh,400px)] lg:flex-col">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-ink-900 dark:text-ink-50">
              회차별 변화
            </h3>
            {hasMarkers ? (
              <span className="text-[10px] font-medium text-teal-700">
                ▲ = 해당 기간 콘텐츠 발행
              </span>
            ) : null}
          </div>
          <div className="h-[280px] lg:h-auto lg:min-h-0 lg:flex-1">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={points} margin={{ top: 8, right: 12, left: -10, bottom: hasMarkers ? 14 : 0 }}>
              <defs>
                {CEO_METRICS.map((metric) => (
                  <linearGradient key={metric.code} id={`ceo-${metric.code}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={metric.color} stopOpacity={0.14} />
                    <stop offset="100%" stopColor={metric.color} stopOpacity={0} />
                  </linearGradient>
                ))}
              </defs>
              <CartesianGrid stroke="#eef0f2" strokeDasharray="3 3" vertical={false} />
              <XAxis
                dataKey="label"
                tick={(props) => (
                  <MarkerTick {...props} publishedByLabel={publishedByLabel} />
                )}
                axisLine={{ stroke: "#e4e4e7" }}
                tickLine={false}
                height={hasMarkers ? 34 : 22}
              />
              <YAxis
                unit="%"
                domain={domain}
                tick={{ fontSize: 11, fill: "#646a73" }}
                axisLine={{ stroke: "#e4e4e7" }}
                tickLine={false}
                width={44}
              />
              <Tooltip
                formatter={(value: number | string) =>
                  value == null ? "—" : `${Number(value).toFixed(1)}%`
                }
                contentStyle={{ fontSize: 12, borderRadius: 10, borderColor: "#e4e4e7" }}
                labelStyle={{ fontWeight: 600 }}
              />
              {CEO_METRICS.map((metric) => {
                const active = selected === metric.code;
                return (
                  <Area
                    key={metric.code}
                    type="monotone"
                    dataKey={metric.code}
                    name={metric.label}
                    stroke={metric.color}
                    strokeWidth={active ? 2.5 : 1.5}
                    strokeOpacity={active ? 1 : 0.25}
                    fill={active ? `url(#ceo-${metric.code})` : "transparent"}
                    dot={{ r: active ? 3 : 2, strokeWidth: 0, fill: metric.color, fillOpacity: active ? 1 : 0.3 }}
                    connectNulls
                  />
                );
              })}
            </AreaChart>
          </ResponsiveContainer>
          </div>
        </div>

        {/* 카드 전체가 아니라 각 패널의 목록 영역만 스크롤한다 (그래프는 고정). */}
        <div className="rounded-2xl border border-hairline bg-surface px-5 py-4 lg:flex lg:h-[clamp(280px,35vh,400px)] lg:flex-col lg:overflow-hidden">
          {selected === "NEUTRAL" ? <NeutralPanel panels={panels} /> : null}
          {selected === "BRAND_ONLY" ? <BrandOnlyPanel panels={panels} /> : null}
          {selected === "COMP_ONLY" ? <CompOnlyPanel panels={panels} /> : null}
          {selected === "H2H" ? <H2HPanel panels={panels} /> : null}
        </div>
      </div>
    </div>
  );
}
