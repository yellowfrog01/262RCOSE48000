"use client";

import { useMemo, useRef, useState, useEffect } from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { bucketColor } from "@/components/sources/citation-style";
import type { CitationTrendPoint } from "@/lib/trends/citation";

const PALETTE = ["#14b8a6", "#2563eb", "#16a34a", "#a855f7", "#ec4899", "#14b8a6"];
const BRAND_PALETTE = ["#2563eb", "#16a34a", "#a855f7", "#ec4899", "#14b8a6", "#f59e0b", "#0891b2"];
const OURS_COLOR = "#14b8a6";
const TOP_N = 6;
const TOP_N_BRAND = 7;

// 그래디언트 id — 시리즈 키별 고정. (인덱스 기반이면 필터/모드 변경 시 stale 참조로 채움이 어두워지는 버그)
const gid = (key: string) => `tg-${key.replace(/[^a-z0-9]/gi, "")}`;

export interface DomainMeta {
  bucketKey: string;
  bucketLabel: string;
}

export function DomainTrendChart({
  points,
  domainMeta = {},
  typeFilter = null,
  onTypeFilter,
  brandPoints = [],
  oursBrand = null,
}: {
  points: CitationTrendPoint[];
  domainMeta?: Record<string, DomainMeta>;
  typeFilter?: string | null;
  onTypeFilter?: (key: string | null) => void;
  brandPoints?: CitationTrendPoint[];
  oursBrand?: string | null;
}) {
  const [filterOpen, setFilterOpen] = useState(false);
  const [mode, setMode] = useState<"domain" | "brand">("domain");
  const filterRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!filterOpen) return;
    const onClick = (e: MouseEvent) => {
      if (filterRef.current && !filterRef.current.contains(e.target as Node)) setFilterOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [filterOpen]);

  // 첫 회차의 한 점도 실제 브랜드 측정값이다. 토글 슬롯을 유지하고,
  // 차트 본문에서 다음 회차 누적 안내를 보여준다.
  const hasBrand = brandPoints.length > 0;
  const isBrand = mode === "brand" && hasBrand;
  const activePoints = isBrand ? brandPoints : points;

  // 활성 시리즈(도메인 or 브랜드) 전 회차 합산 정렬
  const sortedKeys = useMemo(() => {
    const totals = new Map<string, number>();
    for (const p of activePoints) for (const d of p.domains) totals.set(d.domain, (totals.get(d.domain) ?? 0) + d.count);
    return Array.from(totals.entries()).sort((a, b) => b[1] - a[1]).map(([d]) => d);
  }, [activePoints]);

  // 채널유형 옵션은 도메인 데이터에서 항상 계산 — 브랜드 모드에서도 버튼 유지(공유 필터 제어).
  const typeOptions = useMemo(() => {
    const totals = new Map<string, number>();
    for (const p of points) for (const d of p.domains) totals.set(d.domain, (totals.get(d.domain) ?? 0) + d.count);
    const sorted = Array.from(totals.entries()).sort((a, b) => b[1] - a[1]).map(([d]) => d);
    const tm = new Map<string, string>();
    for (const d of sorted) {
      const m = domainMeta[d];
      if (m && !tm.has(m.bucketKey)) tm.set(m.bucketKey, m.bucketLabel);
    }
    return Array.from(tm, ([key, label]) => ({ key, label }));
  }, [points, domainMeta]);

  const filtered = !isBrand && typeFilter
    ? sortedKeys.filter((d) => domainMeta[d]?.bucketKey === typeFilter)
    : sortedKeys;
  let topKeys = filtered.slice(0, isBrand ? TOP_N_BRAND : TOP_N);
  // 브랜드 모드: 우리 브랜드는 상위 밖이어도 항상 포함(하이라이트 대상).
  if (isBrand && oursBrand && sortedKeys.includes(oursBrand) && !topKeys.includes(oursBrand)) {
    topKeys = [oursBrand, ...topKeys.slice(0, TOP_N_BRAND - 1)];
  }
  const activeLabel = typeFilter ? typeOptions.find((t) => t.key === typeFilter)?.label : null;

  const colorOf = (key: string, i: number) =>
    isBrand ? (key === oursBrand ? OURS_COLOR : BRAND_PALETTE[i % BRAND_PALETTE.length]) : PALETTE[i % PALETTE.length];

  const rows = activePoints.map((p) => {
    const row: Record<string, number | string> = { label: p.label };
    const byKey = new Map(p.domains.map((d) => [d.domain, d.count]));
    for (const k of topKeys) row[k] = byKey.get(k) ?? 0;
    return row;
  });

  const header = (
    <div className="mb-3 flex items-center justify-between gap-2">
      <span className="text-[15px] font-bold text-ink-900">{isBrand ? "브랜드별 인용 추이" : "도메인별 인용 추이"}</span>
      <div className="flex items-center gap-2">
        {/* 도메인 / 브랜드 토글 */}
        {hasBrand ? (
          <div className="inline-flex rounded-lg border border-hairline p-0.5 text-[12px] font-medium">
            <button
              type="button"
              onClick={() => setMode("domain")}
              className={`rounded-md px-2.5 py-0.5 transition ${mode === "domain" ? "bg-accent-soft text-accent" : "text-ink-500 hover:text-ink-700"}`}
            >
              도메인
            </button>
            <button
              type="button"
              onClick={() => setMode("brand")}
              className={`rounded-md px-2.5 py-0.5 transition ${mode === "brand" ? "bg-accent-soft text-accent" : "text-ink-500 hover:text-ink-700"}`}
            >
              브랜드
            </button>
          </div>
        ) : null}
        {/* 채널 유형 필터 — 양 모드에서 노출(공유 필터 제어) */}
        {typeOptions.length > 0 ? (
          <div className="relative" ref={filterRef}>
            <button
              type="button"
              onClick={() => setFilterOpen((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-lg border border-hairline px-2.5 py-1 text-[12px] font-medium transition hover:bg-ink-100 ${typeFilter ? "text-accent" : "text-ink-600"}`}
            >
              {activeLabel ?? "유형"}
              <svg width="8" height="8" viewBox="0 0 8 8" fill="none" aria-hidden>
                <path d="M2 3l2 2 2-2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            {filterOpen ? (
              <div className="absolute right-0 top-full z-30 mt-1 w-40 overflow-hidden rounded-xl border border-hairline bg-surface p-1.5 shadow-xl">
                <button
                  type="button"
                  onClick={() => { onTypeFilter?.(null); setFilterOpen(false); }}
                  className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] ${!typeFilter ? "bg-accent-soft font-semibold text-accent" : "text-ink-700 hover:bg-ink-100"}`}
                >
                  전체
                </button>
                {typeOptions.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    onClick={() => { onTypeFilter?.(t.key); setFilterOpen(false); }}
                    className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] ${typeFilter === t.key ? "bg-accent-soft font-semibold text-accent" : "text-ink-700 hover:bg-ink-100"}`}
                  >
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: bucketColor(t.key, 0) }} />
                    {t.label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );

  if (activePoints.length < 2) {
    return (
      <div>
        {header}
        <div className="rounded-2xl border border-dashed border-hairline bg-surface-2 px-5 py-8 text-center">
          <p className="mx-auto max-w-md text-[12px] leading-relaxed text-ink-500">
            회차가 누적되면 인용량 변화가 선그래프로 표시됩니다.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div>
      {header}
      {topKeys.length === 0 ? (
        <div className="py-12 text-center text-[12px] text-ink-400">표시할 데이터가 없습니다.</div>
      ) : (
        <>
          <ResponsiveContainer width="100%" height={264}>
            <AreaChart data={rows} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
              <defs>
                {topKeys.map((k, i) => (
                  <linearGradient key={k} id={gid(k)} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={colorOf(k, i)} stopOpacity={0.22} />
                    <stop offset="100%" stopColor={colorOf(k, i)} stopOpacity={0} />
                  </linearGradient>
                ))}
              </defs>
              <CartesianGrid stroke="#eef0f2" strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="label" tick={{ fontSize: 11, fill: "#646a73" }} axisLine={{ stroke: "#e4e4e7" }} tickLine={false} />
              <YAxis allowDecimals={false} domain={[0, (dataMax: number) => Math.ceil(dataMax / 4) * 4 + 4]} tick={{ fontSize: 11, fill: "#646a73" }} axisLine={{ stroke: "#e4e4e7" }} tickLine={false} width={36} />
              <Tooltip
                contentStyle={{ fontSize: 12, borderRadius: 10, borderColor: "#e4e4e7" }}
                labelStyle={{ fontWeight: 600 }}
                formatter={(v: number | string) => `${v}건`}
              />
              {topKeys.map((k, i) => {
                const ours = isBrand && k === oursBrand;
                return (
                  <Area
                    key={k}
                    type="monotone"
                    dataKey={k}
                    name={ours ? `${k} (우리)` : k}
                    stroke={colorOf(k, i)}
                    strokeWidth={ours ? 3 : 2}
                    fill={`url(#${gid(k)})`}
                    dot={{ r: ours ? 3 : 2.5, strokeWidth: 0, fill: colorOf(k, i) }}
                    activeDot={{ r: 4 }}
                    isAnimationActive={false}
                  />
                );
              })}
            </AreaChart>
          </ResponsiveContainer>
          {/* 범례 — 그래프 아래 */}
          <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1.5">
            {topKeys.map((k, i) => {
              const ours = isBrand && k === oursBrand;
              return (
                <span
                  key={k}
                  className={`inline-flex items-center gap-1.5 text-[12px] ${ours ? "font-bold" : "font-medium"}`}
                  style={{ color: colorOf(k, i) }}
                >
                  <span className="h-2.5 w-2.5 rounded-full" style={{ background: colorOf(k, i) }} />
                  {k}{ours ? " (우리)" : ""}
                </span>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
