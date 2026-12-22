"use client";

import { useEffect, useRef, useState } from "react";
import { Card } from "@/components/primitives/Card";
import { SegmentBar } from "@/components/category/SegmentBar";
import { PromptTrendChart } from "@/components/prompts/PromptTrendChart";
import { PctDelta } from "@/components/primitives/Delta";
import { num } from "@/lib/format";
import { COMP_TREND_ALL } from "@/lib/constants";
import type { PromptTrendPoint } from "@/lib/trends/prompt";
import type { CompOnlyByCompetitor } from "@/types";

const SURFACED_COLOR = "#14b8a6"; // 대안 소환 (민트)
const CO_MENTIONED_COLOR = "#dcf4f2"; // 공동 언급 (톤다운 민트 — 사이드바와 동일)
const NOT_SURFACED_COLOR = "#d4d4d8"; // 미노출 (회색)

// 경쟁사별 대안 노출 막대 + 추이 — 선택 상태 공유.
// 막대 행 클릭 / 추이 드롭다운 어느 쪽으로 바꿔도 추이 시리즈가 함께 필터됨.
export function CompExposureSection({
  rows,
  trends,
  previousByCompetitor = {},
}: {
  rows: CompOnlyByCompetitor[];
  trends: Record<string, PromptTrendPoint[]>;
  previousByCompetitor?: Record<string, CompOnlyByCompetitor>;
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
    <div className="flex h-full flex-col gap-4">
      <Card padding="md" className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex items-center justify-between">
          <h4 className="text-sm font-semibold text-ink-900 dark:text-ink-50">경쟁사별 대안 노출</h4>
          <div className="flex items-center gap-3 text-[11px] text-ink-500 dark:text-ink-400">
            <LegendDot color={SURFACED_COLOR} label="대안 소환" />
            <LegendDot color={CO_MENTIONED_COLOR} label="공동 언급" />
            <LegendDot color={NOT_SURFACED_COLOR} label="미노출" />
          </div>
        </div>

        <div className="mt-4 min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-1">
          {rows.length === 0 ? (
            <div className="flex h-full min-h-[150px] items-center justify-center rounded-xl border border-dashed border-hairline bg-ink-50/60 px-5 text-center dark:bg-ink-900/30">
              <p className="max-w-sm text-xs leading-relaxed text-ink-500 dark:text-ink-400">
                타겟 경쟁사가 아직 지정되지 않아 경쟁사별 분해 데이터가 없습니다. 등록 후에도 이 영역의 높이는 유지됩니다.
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
                    총 {num(r.total_rows)}건
                    {r.avg_our_rank_when_ranked !== null ? ` · 평균 ${r.avg_our_rank_when_ranked.toFixed(2)}위` : ""}
                  </div>
                  <PctDelta
                    before={previousByCompetitor[r.target_competitor]?.surfaced_rate}
                    after={r.surfaced_rate}
                    higherIsBetter
                  />
                </div>
                <div className="flex-1">
                  <SegmentBar
                    segments={[
                      { label: "대안 소환", count: r.surfaced_count, rate: r.surfaced_rate, color: SURFACED_COLOR },
                      { label: "공동 언급", count: r.co_mentioned_count, rate: r.co_mentioned_rate, color: CO_MENTIONED_COLOR, dark: true },
                      { label: "미노출", count: r.not_surfaced_count, rate: r.not_surfaced_rate, color: NOT_SURFACED_COLOR, dark: true },
                    ]}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </Card>

        <div className="h-[235px] shrink-0">
          <PromptTrendChart
            points={points}
            metricLabel="노출률"
            title="대안 노출 추이"
            headingClassName="text-sm font-semibold text-ink-900 dark:text-ink-50"
            headerExtra={dropdown}
            fill
          />
        </div>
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
