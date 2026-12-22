"use client";

import { useEffect, useRef, useState } from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Card } from "@/components/primitives/Card";
import { SegmentBar } from "@/components/category/SegmentBar";
import { PctDelta } from "@/components/primitives/Delta";
import { num, pct } from "@/lib/format";
import { COMP_TREND_ALL } from "@/lib/constants";
import type { H2HTrendPoint } from "@/lib/trends/h2h-competitor";
import type { H2HByCompetitor } from "@/types";

const WIN_COLOR = "#14b8a6"; // 승 (민트)
const DRAW_COLOR = "#d4d4d8"; // 무 (회색)
const LOSS_COLOR = "#f43f5e"; // 패 (빨강)

const segs = (p: { wins: number; draws: number; losses: number; total: number }) => {
  const r = (v: number) => (p.total > 0 ? (v / p.total) * 100 : 0);
  return [
    { label: "승", count: p.wins, rate: r(p.wins), color: WIN_COLOR },
    { label: "무", count: p.draws, rate: r(p.draws), color: DRAW_COLOR, dark: true },
    { label: "패", count: p.losses, rate: r(p.losses), color: LOSS_COLOR },
  ];
};

// 경쟁사별 직접 비교 막대 + 승/무/패 구성 회차 추이 — 선택 상태 공유.
// 기본 = 전체 합산, 상단 드롭다운/막대 클릭으로 경쟁사별로 전환.
export function H2HTrendSection({
  rows,
  trends,
  previousByCompetitor = {},
}: {
  rows: H2HByCompetitor[];
  trends: Record<string, H2HTrendPoint[]>;
  previousByCompetitor?: Record<string, H2HByCompetitor>;
}) {
  const [selected, setSelected] = useState(COMP_TREND_ALL);
  const [open, setOpen] = useState(false);
  const compRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (compRef.current && !compRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [open]);

  const competitors = Object.keys(trends).filter((k) => k !== COMP_TREND_ALL);
  const hasTrend = (trends[COMP_TREND_ALL]?.length ?? 0) >= 2;
  const points = trends[selected] ?? [];

  const pick = (c: string) => setSelected((cur) => (cur === c ? COMP_TREND_ALL : c));

  const dropdown = (
    <div className="relative" ref={compRef}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex max-w-[180px] items-center gap-1 rounded-lg border border-hairline px-2.5 py-1 text-[12px] font-medium transition hover:bg-ink-100 ${
          selected !== COMP_TREND_ALL ? "text-rose-600" : "text-ink-600"
        }`}
      >
        <span className="truncate">{selected === COMP_TREND_ALL ? "전체 경쟁사" : selected}</span>
        <svg width="8" height="8" viewBox="0 0 8 8" fill="none" aria-hidden className="shrink-0">
          <path d="M2 3l2 2 2-2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open ? (
        <div className="absolute right-0 top-full z-30 mt-1 max-h-72 w-56 overflow-auto rounded-xl border border-hairline bg-surface p-1.5 shadow-xl">
          <button
            type="button"
            onClick={() => { setSelected(COMP_TREND_ALL); setOpen(false); }}
            className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] ${
              selected === COMP_TREND_ALL ? "bg-accent-soft font-semibold text-accent" : "text-ink-700 hover:bg-ink-100"
            }`}
          >
            전체 경쟁사
          </button>
          {competitors.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => { setSelected(c); setOpen(false); }}
              className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] ${
                selected === c ? "bg-rose-50 font-semibold text-rose-600" : "text-ink-700 hover:bg-ink-100"
              }`}
            >
              <span className="h-2 w-2 shrink-0 rounded-full bg-rose-500" />
              <span className="truncate">{c}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );

  return (
    <div className="space-y-4">
      {/* 현재 회차 — 경쟁사별 막대 (클릭 시 아래 추이가 그 경쟁사로 전환) */}
      <Card padding="md" className="flex h-[280px] min-h-0 flex-col overflow-hidden">
        <div className="flex items-center justify-between">
          <h4 className="text-sm font-semibold text-ink-900 dark:text-ink-50">경쟁사별 직접 비교</h4>
          <div className="flex items-center gap-3 text-[11px] text-ink-500 dark:text-ink-400">
            <LegendDot color={WIN_COLOR} label="승" />
            <LegendDot color={DRAW_COLOR} label="무" />
            <LegendDot color={LOSS_COLOR} label="패" />
          </div>
        </div>

        <div className="mt-4 min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-1">
          {rows.length === 0 ? (
            <div className="flex h-full items-center justify-center rounded-xl border border-dashed border-hairline bg-ink-50/60 px-5 text-center dark:bg-ink-900/30">
              <p className="max-w-sm text-xs leading-relaxed text-ink-500 dark:text-ink-400">
                직접 비교할 등록 경쟁사 데이터가 아직 없습니다. 데이터가 생기면 이 영역에 동일한 높이로 표시됩니다.
              </p>
            </div>
          ) : rows.map((r) => {
            const active = selected === r.target_competitor;
            return (
              <div
                key={r.target_competitor}
                role={hasTrend ? "button" : undefined}
                tabIndex={hasTrend ? 0 : undefined}
                onClick={hasTrend ? () => pick(r.target_competitor) : undefined}
                onKeyDown={
                  hasTrend
                    ? (e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          pick(r.target_competitor);
                        }
                      }
                    : undefined
                }
                className={`flex items-center gap-3 rounded-lg px-1.5 py-1 transition ${
                  hasTrend ? "cursor-pointer hover:bg-ink-100/60" : ""
                } ${active ? "bg-rose-50 ring-1 ring-rose-200 dark:bg-rose-900/20" : ""}`}
              >
                <div className="w-44 shrink-0">
                  <div
                    className={`truncate text-[13px] font-medium ${
                      active ? "text-rose-600" : "text-ink-900 dark:text-ink-50"
                    }`}
                    title={r.target_competitor}
                  >
                    {r.target_competitor}
                  </div>
                  <div className="text-[10px] tabular-nums text-ink-400 dark:text-ink-500">
                    총 {num(r.total_rows)}건 · 승률 {pct(r.win_rate)}
                  </div>
                  <PctDelta
                    before={previousByCompetitor[r.target_competitor]?.win_rate}
                    after={r.win_rate}
                    higherIsBetter
                  />
                </div>
                <div className="flex-1">
                  <SegmentBar segments={segs({ wins: r.wins, draws: r.draws, losses: r.losses, total: r.total_rows })} />
                </div>
              </div>
            );
          })}
        </div>
      </Card>

      {/* 회차별 승/무/패 구성 추이 — 시점마다 막대 한 줄 */}
        <Card padding="md" className="min-h-[310px]">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-sm font-semibold text-ink-900 dark:text-ink-50">
              {selected === COMP_TREND_ALL ? "전체" : selected} 승/무/패 추이
            </h4>
            {dropdown}
          </div>

          {points.length < 2 ? (
            <p className="mt-2 text-[11px] leading-relaxed text-ink-500 dark:text-ink-400">
              {points.length === 1
                ? "현재 회차를 기준점으로 표시했습니다. 다음 진단부터 승·무·패 변화가 이어집니다."
                : "직접 비교가 측정되면 이 위치에 승·무·패 추이가 표시됩니다."}
            </p>
          ) : null}

          {points.length > 0 ? (
          <div className="mt-3 grid gap-5 lg:grid-cols-2">
            {/* 좌: 구성비 — 100% 스택 영역(승 하단 고정·패·무 상단) */}
            <div>
              <div className="mb-1 text-[12px] font-medium text-ink-600 dark:text-ink-300">승/무/패 구성비</div>
              <StackedAreaTrend points={points} />
            </div>
            {/* 우: 이기고 있나 — 승−패 net 단일 라인(0 기준 위=우세) */}
            <div>
              <div className="mb-1 text-[12px] font-medium text-ink-600 dark:text-ink-300">승−패 그래프</div>
              <NetAdvantageTrend points={points} />
            </div>
          </div>
          ) : (
            <div className="mt-3 flex h-[225px] items-center justify-center rounded-xl border border-dashed border-hairline bg-ink-50/60 px-5 text-center dark:bg-ink-900/30">
              <p className="text-xs text-ink-500 dark:text-ink-400">첫 직접 비교 측정을 기다리고 있습니다.</p>
            </div>
          )}
        </Card>
    </div>
  );
}

// 100% 스택 영역 추이. 승을 0 기준 맨 아래, 패를 그 위, 무를 맨 위로 쌓아
// 승·패가 안정된 기준선을 갖고 "나머지"인 무가 위에서 출렁이게 한다.
function StackedAreaTrend({ points }: { points: H2HTrendPoint[] }) {
  const data = points.map((p) => {
    const r1 = (v: number) => (p.total > 0 ? Math.round((v / p.total) * 1000) / 10 : 0);
    const win = r1(p.wins);
    const loss = r1(p.losses);
    return { label: p.label, win, loss, draw: Math.max(0, 100 - win - loss) };
  });
  return (
    <div className="h-[210px] w-full">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id="h2hWin" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={WIN_COLOR} stopOpacity={0.9} />
              <stop offset="100%" stopColor={WIN_COLOR} stopOpacity={0.45} />
            </linearGradient>
            <linearGradient id="h2hLoss" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={LOSS_COLOR} stopOpacity={0.9} />
              <stop offset="100%" stopColor={LOSS_COLOR} stopOpacity={0.45} />
            </linearGradient>
            <linearGradient id="h2hDraw" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#d4d4d8" stopOpacity={0.55} />
              <stop offset="100%" stopColor="#d4d4d8" stopOpacity={0.2} />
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
            domain={[0, 100]}
            ticks={[0, 25, 50, 75, 100]}
            unit="%"
            allowDecimals={false}
            tick={{ fontSize: 11, fill: "#646a73" }}
            axisLine={{ stroke: "#e4e4e7" }}
            tickLine={false}
            width={44}
          />
          <Tooltip
            contentStyle={{ fontSize: 12, borderRadius: 10, borderColor: "#e4e4e7" }}
            labelStyle={{ fontWeight: 600 }}
            formatter={(v: number | string, name) => [`${Number(v).toFixed(1)}%`, name]}
          />
          {/* 렌더 순서 = 아래→위: 승 → 패 → 무. 직선 보간(점 3개 곡선 오버슈트 방지) */}
          <Area type="linear" dataKey="win" name="승" stackId="s" stroke={WIN_COLOR} fill="url(#h2hWin)" fillOpacity={1} isAnimationActive={false} />
          <Area type="linear" dataKey="loss" name="패" stackId="s" stroke={LOSS_COLOR} fill="url(#h2hLoss)" fillOpacity={1} isAnimationActive={false} />
          <Area type="linear" dataKey="draw" name="무" stackId="s" stroke="#d4d4d8" fill="url(#h2hDraw)" fillOpacity={1} isAnimationActive={false} />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

// 승−패 net 단일 라인. 0 기준선 위=우세, 아래=열세. 경쟁사 대비 추세를 즉시 읽는 용도.
function NetAdvantageTrend({ points }: { points: H2HTrendPoint[] }) {
  const data = points.map((p) => ({ label: p.label, net: p.wins - p.losses }));
  const maxAbs = Math.max(3, ...data.map((d) => Math.abs(d.net)));
  const dom = maxAbs + 1;
  return (
    <div className="h-[210px] w-full">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
          <CartesianGrid stroke="#eef0f2" strokeDasharray="3 3" vertical={false} />
          <XAxis
            dataKey="label"
            tick={{ fontSize: 11, fill: "#646a73" }}
            axisLine={{ stroke: "#e4e4e7" }}
            tickLine={false}
          />
          <YAxis
            domain={[-dom, dom]}
            allowDecimals={false}
            tick={{ fontSize: 11, fill: "#646a73" }}
            axisLine={{ stroke: "#e4e4e7" }}
            tickLine={false}
            width={44}
          />
          <ReferenceLine y={0} stroke="#a1a1aa" strokeDasharray="4 3" />
          <Tooltip
            contentStyle={{ fontSize: 12, borderRadius: 10, borderColor: "#e4e4e7" }}
            labelStyle={{ fontWeight: 600 }}
            formatter={(v: number | string) => {
              const n = Number(v);
              return [`${n > 0 ? "+" : ""}${n} (${n >= 0 ? "우세" : "열세"})`, "승−패"];
            }}
          />
          <Line
            type="monotone"
            dataKey="net"
            name="승−패"
            stroke="#14b8a6"
            strokeWidth={2}
            dot={{ r: 3, strokeWidth: 0, fill: "#14b8a6" }}
            activeDot={{ r: 4 }}
            isAnimationActive={false}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

function LegendDot({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="h-2.5 w-2.5 rounded-sm" style={{ background: color }} />
      {label}
    </span>
  );
}
