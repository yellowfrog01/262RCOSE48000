"use client";

import { useState } from "react";
import { ChevronDown, Scale } from "lucide-react";
import { Card } from "@/components/primitives/Card";
import type { AxisScoreboardRow } from "@/lib/value-axes/report";

/**
 * 가치 축별 AI 어필 현황 — "어떤 가치에서 이기고 지는가"의 원장.
 * 약한 축 우선 정렬. 유형별 지표는 합산하지 않고 나란히, 항상 n 병기.
 * 전체 진단 공통 영역의 카드 문법(재현성·개선 병목과 동일)을 따른다.
 */

export interface AxisPromptRow {
  prompt_id: string;
  prompt_text: string;
  category_code: string;
  metric: string;
  losing: boolean;
}

function RateCell({
  label,
  count,
  denom,
  low,
  high,
}: {
  label: string;
  count: number;
  denom: number;
  low: number;
  high: number;
}) {
  if (denom <= 0) {
    return (
      <div className="text-[11px] text-ink-300">
        <span className="block text-[10px] font-medium text-ink-400">{label}</span>—
      </div>
    );
  }
  const pct = (count / denom) * 100;
  return (
    <div className="min-w-[110px]">
      <span className="block text-[10px] font-medium text-ink-400">{label}</span>
      <div className="flex items-baseline gap-1">
        <span className="text-sm font-bold tabular-nums text-ink-900 dark:text-ink-50">
          {pct.toFixed(0)}%
        </span>
        <span className="text-[10px] tabular-nums text-ink-400">
          {count}/{denom}회
        </span>
      </div>
      <div className="relative mt-1 h-1.5 overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800">
        {/* Wilson 95% CI 밴드 + 점추정 마커 */}
        <div
          className="absolute inset-y-0 rounded-full bg-accent/25"
          style={{ left: `${low * 100}%`, width: `${Math.max(1, (high - low) * 100)}%` }}
        />
        <div
          className="absolute inset-y-0 w-1 rounded-full bg-accent"
          style={{ left: `calc(${Math.min(99, pct)}% - 2px)` }}
        />
      </div>
    </div>
  );
}

export function ValueAxisScoreboard({
  rows,
  promptsByAxis,
  untaggedPrompts,
}: {
  rows: AxisScoreboardRow[];
  promptsByAxis: Record<string, AxisPromptRow[]>;
  untaggedPrompts: number;
}) {
  const [openAxis, setOpenAxis] = useState<string | null>(null);
  if (rows.length === 0) return null;
  const weakCount = rows.filter((row) => row.weak).length;

  return (
    <Card className="border border-ink-200 dark:border-ink-700" padding="md">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="text-[10px] font-medium uppercase tracking-wider text-ink-500 dark:text-ink-400">
            가치 축별 AI 어필 현황
          </div>
          <h3 className="mt-1 text-sm font-semibold text-ink-900 dark:text-ink-50">
            어떤 가치가 AI 답변에 전달되고 있는가
          </h3>
        </div>
        <span
          className={`rounded-full px-3 py-1 text-xs font-semibold tabular-nums ${
            weakCount > 0
              ? "bg-rose-50 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300"
              : "bg-accent-soft text-accent dark:bg-accent/15"
          }`}
        >
          {weakCount > 0 ? `보강 필요 ${weakCount}축` : `${rows.length}개 축 추적`}
        </span>
      </div>
      <p className="mt-3 text-xs leading-relaxed text-ink-600 dark:text-ink-300">
        모든 진단 질문은 하나의 가치 축을 시험합니다. 약한 축부터 보여주며, 지표는
        유형별로 분리되어 있고 항상 관측수를 병기합니다.
      </p>

      <div className="mt-3 space-y-2">
        {rows.map((row) => {
          const open = openAxis === row.axisId;
          const prompts = promptsByAxis[row.axisId] ?? [];
          return (
            <div
              key={row.axisId}
              className={`rounded-xl border transition ${
                row.weak
                  ? "border-rose-100 bg-rose-50/40 dark:border-rose-500/30 dark:bg-rose-500/10"
                  : "border-ink-100 bg-ink-50/70 dark:border-ink-700 dark:bg-ink-900/50"
              }`}
            >
              <button
                type="button"
                onClick={() => setOpenAxis(open ? null : row.axisId)}
                className="flex w-full flex-wrap items-center gap-x-5 gap-y-2 px-4 py-3 text-left"
              >
                <div className="flex min-w-[150px] items-center gap-2">
                  <Scale className={`h-4 w-4 ${row.weak ? "text-rose-500" : "text-ink-300"}`} />
                  <div>
                    <div className="flex items-center gap-1.5">
                      <span className="text-sm font-semibold text-ink-900 dark:text-ink-50">
                        {row.label}
                      </span>
                      <span className="rounded bg-ink-100 px-1 py-0.5 text-[9px] font-semibold text-ink-500 dark:bg-ink-800 dark:text-ink-300">
                        {row.kind === "brand" ? "브랜드" : row.kind === "universal" ? "보편" : "구버전"}
                      </span>
                      {row.weak ? (
                        <span className="rounded bg-rose-100 px-1 py-0.5 text-[9px] font-semibold text-rose-700 dark:bg-rose-500/20 dark:text-rose-300">
                          보강 필요
                        </span>
                      ) : null}
                    </div>
                    <span className="text-[10px] tabular-nums text-ink-400">
                      질문 {row.promptCount}개 · 관측 {row.totalRuns}회
                    </span>
                  </div>
                </div>
                <RateCell
                  label="중립 추천률"
                  count={row.neutralRecommend.count}
                  denom={row.neutralRecommend.denom}
                  low={row.neutralRecommend.ci.low}
                  high={row.neutralRecommend.ci.high}
                />
                <RateCell
                  label="브랜드 긍정률"
                  count={row.brandPositive.count}
                  denom={row.brandPositive.denom}
                  low={row.brandPositive.ci.low}
                  high={row.brandPositive.ci.high}
                />
                <div className="min-w-[90px]">
                  <span className="block text-[10px] font-medium text-ink-400">직접 비교</span>
                  {row.h2h.observed > 0 ? (
                    <span className="text-sm font-bold tabular-nums text-ink-900 dark:text-ink-50">
                      {row.h2h.wins}승 {row.h2h.draws}무 {row.h2h.losses}패
                    </span>
                  ) : (
                    <span className="text-[11px] text-ink-300">—</span>
                  )}
                </div>
                <RateCell
                  label="대안 등장률"
                  count={row.compSurface.count}
                  denom={row.compSurface.denom}
                  low={row.compSurface.ci.low}
                  high={row.compSurface.ci.high}
                />
                <ChevronDown
                  className={`ml-auto h-4 w-4 shrink-0 text-ink-300 transition ${open ? "rotate-180" : ""}`}
                />
              </button>
              {open && prompts.length > 0 ? (
                <div className="border-t border-ink-100/70 px-4 py-3 dark:border-ink-700/70">
                  <ul className="space-y-1">
                    {prompts.map((prompt) => (
                      <li
                        key={prompt.prompt_id}
                        className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-white/70 px-3 py-1.5 text-xs dark:bg-ink-800/60"
                      >
                        <span className="shrink-0 rounded bg-ink-100 px-1.5 py-0.5 text-[9px] font-semibold text-ink-500 dark:bg-ink-700 dark:text-ink-300">
                          {prompt.category_code}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-ink-700 dark:text-ink-200">
                          {prompt.prompt_text || prompt.prompt_id}
                        </span>
                        <span
                          className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${
                            prompt.losing
                              ? "bg-rose-50 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300"
                              : "bg-ink-100 text-ink-600 dark:bg-ink-700 dark:text-ink-300"
                          }`}
                        >
                          {prompt.metric}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      {untaggedPrompts > 0 ? (
        <p className="mt-2 text-[11px] text-ink-400">
          가치 축 태그가 없는 질문 {untaggedPrompts}개는 이 표에서 제외됩니다 (v8
          이전 질문셋).
        </p>
      ) : null}
    </Card>
  );
}
