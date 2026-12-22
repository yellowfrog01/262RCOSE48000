"use client";

import { useMemo } from "react";
import { num } from "@/lib/format";
import { bucketColor, CANON_BUCKETS } from "@/components/sources/citation-style";
import type { CitationBucket } from "@/lib/citations";

// 출처(행) × 주체(열) 인용 히트맵.
// 셀 = 그 출처에서 해당 주체(우리/경쟁사/공백)가 인용된 건수. 색 진하기 = 그룹 내 상대 강도.
//  · 우리(민트) 많을수록 우위  · 경쟁사(빨강) 많을수록 위협  · 공백(앰버) 많을수록 기회
// 경쟁사가 많으면 인용 합계 Top-N 만 개별 열로, 나머지는 "나머지" 한 열로 묶는다.

const TOP_N = 5;

// 그룹별 기준 색 (rgb) — 우리·경쟁사 민트 통일, 기회=amber
const RGB = {
  ours: "20,184,166", // teal-500 #14b8a6
  comp: "20,184,166", // teal-500 #14b8a6 (우리와 동일 톤)
  gap: "245,158,11", // amber    #f59e0b
} as const;
const TEXT_DARK = { ours: "#0f766e", comp: "#0f766e", gap: "#b45309" } as const;

type Kind = "ours" | "comp" | "gap";

// 열 → 필터 주체 키. 우리="ours", 경쟁사=경쟁사명(c: 접두 제거), 그 외(나머지/공백)=필터 불가(null).
function subjectKeyOf(col: { key: string; label: string }): string | null {
  if (col.key === "ours") return "ours";
  if (col.key.startsWith("c:")) return col.label;
  return null;
}

// 값 → 배경/글자색. 0 은 옅은 점, 나머지는 그룹 최댓값 대비 alpha.
function heat(value: number, max: number, kind: Kind) {
  if (value <= 0) return { bg: "transparent", fg: "var(--ink-300, #d4d4d8)", faint: true };
  const t = max > 0 ? value / max : 0;
  const alpha = 0.14 + t * 0.86;
  return {
    bg: `rgba(${RGB[kind]}, ${alpha.toFixed(3)})`,
    fg: alpha >= 0.5 ? "#ffffff" : TEXT_DARK[kind],
    faint: false,
  };
}

export function SourceHeatmap({
  buckets,
  competitors,
  selectedSubject = null,
  onSelectSubject,
}: {
  buckets: CitationBucket[];
  competitors: string[];
  // 도메인 순위 필터 연동 — "ours" | 경쟁사명 | null
  selectedSubject?: string | null;
  onSelectSubject?: (key: string | null) => void;
}) {
  const model = useMemo(() => {
    // 표준 카테고리 라벨/색 유지 + 인용 있는 행만, 많은 순.
    const byKey = new Map(buckets.map((b) => [b.key, b]));
    const rows = CANON_BUCKETS.map((c) => byKey.get(c.key))
      .filter((b): b is CitationBucket => !!b && b.count > 0)
      .sort((a, b) => b.count - a.count);

    // 경쟁사를 전체 인용 합계로 랭킹 → Top-N 개별 열, 나머지 묶음.
    const ranked = competitors
      .map((name) => ({ name, total: rows.reduce((s, r) => s + (r.brandCounts[name] ?? 0), 0) }))
      .filter((c) => c.total > 0)
      .sort((a, b) => b.total - a.total);
    const topComps = ranked.slice(0, TOP_N);
    const restComps = ranked.slice(TOP_N);
    const hasRest = restComps.length > 0;

    // 행별 셀 값.
    const cellRows = rows.map((r) => {
      const ours = r.subjectOursCount;
      const comps = topComps.map((c) => r.brandCounts[c.name] ?? 0);
      const rest = restComps.reduce((s, c) => s + (r.brandCounts[c.name] ?? 0), 0);
      const compSum = ranked.reduce((s, c) => s + (r.brandCounts[c.name] ?? 0), 0);
      const gap = Math.max(0, r.count - ours - compSum);
      return { row: r, ours, comps, rest, gap, total: r.count };
    });

    const maxOurs = Math.max(1, ...cellRows.map((c) => c.ours));
    const maxComp = Math.max(1, ...cellRows.flatMap((c) => [...c.comps, c.rest]));
    const maxGap = Math.max(1, ...cellRows.map((c) => c.gap));

    return { cellRows, topComps, hasRest, restComps, maxOurs, maxComp, maxGap };
  }, [buckets, competitors]);

  const { cellRows, topComps, hasRest, restComps, maxOurs, maxComp, maxGap } = model;
  if (cellRows.length === 0) return null;

  // 열 정의: 출처 | 우리 | Top-N 경쟁사 | (나머지) | 공백 | 경쟁 구도
  const valueCols = [
    { key: "ours", label: "우리", kind: "ours" as Kind },
    ...topComps.map((c) => ({ key: `c:${c.name}`, label: c.name, kind: "comp" as Kind })),
    ...(hasRest ? [{ key: "rest", label: "나머지", kind: "comp" as Kind }] : []),
    { key: "gap", label: "공백", kind: "gap" as Kind },
  ];

  // 합계
  const sum = {
    ours: cellRows.reduce((s, c) => s + c.ours, 0),
    comps: topComps.map((_, i) => cellRows.reduce((s, c) => s + c.comps[i], 0)),
    rest: cellRows.reduce((s, c) => s + c.rest, 0),
    gap: cellRows.reduce((s, c) => s + c.gap, 0),
    total: cellRows.reduce((s, c) => s + c.total, 0),
  };

  const gridCols = `minmax(96px,1.1fr) repeat(${valueCols.length},minmax(54px,0.8fr))`;
  const minWidth = 96 + valueCols.length * 60;

  const valueOf = (c: (typeof cellRows)[number], col: (typeof valueCols)[number], i: number): number => {
    if (col.key === "ours") return c.ours;
    if (col.key === "rest") return c.rest;
    if (col.key === "gap") return c.gap;
    return c.comps[i - 1]; // 첫 열(우리) 이후가 경쟁사
  };
  const maxOf = (kind: Kind) => (kind === "ours" ? maxOurs : kind === "gap" ? maxGap : maxComp);

  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-[15px] font-bold text-ink-900">인용 출처 히트맵</span>
      </div>
      <div className="mt-3 overflow-x-auto">
        <div className="grid items-stretch gap-1 text-[12px]" style={{ gridTemplateColumns: gridCols, minWidth }}>
          {/* 헤더 — 우리/경쟁사 열은 클릭하면 아래 도메인 순위가 그 주체로 필터됨 */}
          <div className="px-1 pb-1 text-[11px] font-medium text-ink-400">출처</div>
          {valueCols.map((col) => {
            const subj = subjectKeyOf(col);
            const active = subj !== null && subj === selectedSubject;
            const clickable = subj !== null && !!onSelectSubject;
            return (
              <button
                key={col.key}
                type="button"
                disabled={!clickable}
                onClick={clickable ? () => onSelectSubject!(active ? null : subj) : undefined}
                title={clickable ? `${col.label} 다루는 도메인만 보기` : col.label}
                className={`truncate rounded px-1 pb-1 text-center text-[11px] font-medium transition ${
                  active
                    ? "bg-accent/15 text-accent"
                    : clickable
                    ? "text-ink-500 hover:bg-ink-100 hover:text-ink-700"
                    : "text-ink-500"
                }`}
              >
                {col.label}
              </button>
            );
          })}

          {/* 행 */}
          {cellRows.map((c, ri) => (
            <Row key={c.row.key}>
              <div className="flex items-center gap-1.5 px-1">
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: bucketColor(c.row.key, ri) }} />
                <span className="truncate text-[12px] font-medium text-ink-800" title={c.row.label}>
                  {c.row.label}
                </span>
              </div>
              {valueCols.map((col, ci) => {
                const v = valueOf(c, col, ci);
                const h = heat(v, maxOf(col.kind), col.kind);
                return (
                  <div
                    key={col.key}
                    className="flex h-9 items-center justify-center rounded-md text-[13px] font-semibold tabular-nums"
                    style={{ background: h.bg, color: h.fg }}
                  >
                    {h.faint ? <span className="text-ink-300">·</span> : num(v)}
                  </div>
                );
              })}
            </Row>
          ))}

          {/* 합계 */}
          <div className="flex items-baseline gap-1.5 px-1 pt-2">
            <span className="text-[11px] font-semibold text-ink-500">합계</span>
            <span className="text-[10px] font-medium text-ink-400">총 {num(sum.total)}</span>
          </div>
          <Total v={sum.ours} />
          {topComps.map((_, i) => (
            <Total key={i} v={sum.comps[i]} />
          ))}
          {hasRest ? <Total v={sum.rest} /> : null}
          <Total v={sum.gap} />
        </div>
      </div>

      {hasRest ? (
        <p className="mt-2 text-[11px] text-ink-400">
          나머지 = 인용 적은 경쟁사 {restComps.length}곳 합계 ({restComps.map((c) => c.name).join(", ")})
        </p>
      ) : null}
    </div>
  );
}

function Row({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}

function Total({ v }: { v: number }) {
  return (
    <div className="flex items-center justify-center px-1 pt-2 text-[13px] font-bold tabular-nums text-ink-800">
      {v > 0 ? num(v) : <span className="text-ink-300">·</span>}
    </div>
  );
}
