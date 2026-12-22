"use client";

import { useState } from "react";
import type {
  CeoAxisBattleRow,
  CeoCitationBattlefield,
} from "@/lib/ceo-home/citation-battlefield";

/**
 * 인용 출처 — 가치 축별 인용 점유. "각 가치의 근거 자료 지면을 누가 깔았나"에 답하고,
 * 축 행 클릭 시 하단 "AI가 선호한 자료 형태"가 그 축 기준으로 바뀐다(재클릭 = 전체 복귀).
 * 집계 규칙(2026-07-29 합의): 발생 횟수 기준, 경쟁 점유 내림차순, 관측 부족(n<10) 강등,
 * 주체 미분류 인용은 집계 제외.
 */

const SEG_META = [
  { key: "ours", label: "우리 자료", chip: "bg-teal-600" },
  { key: "competitor", label: "경쟁사 자료", chip: "bg-rose-500" },
  { key: "neutral", label: "중립 자료", chip: "bg-slate-300 dark:bg-slate-600" },
] as const;

function Segment({
  pct,
  count,
  label,
  className,
  textClassName,
}: {
  pct: number;
  count: number;
  label: string;
  className: string;
  textClassName: string;
}) {
  if (count <= 0) return null;
  return (
    <span
      className={`flex items-center justify-center overflow-hidden ${className}`}
      style={{ flexGrow: pct, flexBasis: 0, minWidth: 3 }}
      title={`${label} ${count}회 · ${pct.toFixed(0)}%`}
    >
      {pct >= 14 ? (
        <em className={`text-[9px] font-bold not-italic ${textClassName}`}>
          {pct.toFixed(0)}%
        </em>
      ) : null}
    </span>
  );
}

function BattleBar({ row }: { row: CeoAxisBattleRow }) {
  return (
    <span className="flex h-4 gap-[2px] overflow-hidden rounded-[5px]">
      <Segment
        pct={row.oursPct}
        count={row.ours}
        label="우리 자료"
        className="rounded-l bg-teal-600"
        textClassName="text-white"
      />
      <Segment
        pct={row.compPct}
        count={row.competitor}
        label="경쟁사 자료"
        className="bg-rose-500"
        textClassName="text-white"
      />
      <Segment
        pct={row.neutralPct}
        count={row.neutral}
        label="중립 자료"
        className="rounded-r bg-slate-300 dark:bg-slate-600"
        textClassName="text-slate-600 dark:text-slate-200"
      />
    </span>
  );
}

export function CeoAxisCitationSection({
  battlefield,
}: {
  battlefield: CeoCitationBattlefield | null;
}) {
  const [selectedAxis, setSelectedAxis] = useState<string | null>(null);
  if (!battlefield || battlefield.rows.length === 0) return null;
  const { rows, totalForms } = battlefield;

  const selected = rows.find((row) => row.axisId === selectedAxis) ?? null;
  const forms = selected ? selected.forms : totalForms;
  const formsTitle = selected ? `${selected.label} 축 (n=${selected.n})` : "전체";

  return (
    <div>
      <div className="mb-3 flex items-center justify-between gap-3">
        <span className="text-[15px] font-bold text-ink-900">
          가치 축별 인용 점유
        </span>
        <span className="flex gap-3.5 text-[10.5px] text-ink-500">
          {SEG_META.map((meta) => (
            <span key={meta.key} className="inline-flex items-center gap-1.5">
              <i className={`h-2 w-2 rounded-full ${meta.chip}`} />
              {meta.label}
            </span>
          ))}
        </span>
      </div>

      <div>
        {rows.map((row) => {
          const isSelected = selectedAxis === row.axisId;
          const clickable = !row.insufficient;
          return (
            <button
              key={row.axisId}
              type="button"
              disabled={!clickable}
              onClick={() =>
                setSelectedAxis((current) =>
                  current === row.axisId ? null : row.axisId,
                )
              }
              title={
                clickable
                  ? isSelected
                    ? "전체 형태 분포로 돌아가기"
                    : "이 축의 자료 형태 보기"
                  : undefined
              }
              className={`grid w-full grid-cols-[112px_minmax(0,1fr)_88px] items-center gap-3 border-t border-hairline px-2 py-1.5 text-left first:border-t-0 ${
                isSelected
                  ? "rounded-lg border-t-transparent bg-accent-soft/50 dark:bg-teal-900/30"
                  : clickable
                    ? "transition hover:rounded-lg hover:bg-ink-50 dark:hover:bg-ink-800/40"
                    : ""
              }`}
            >
              <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] font-medium text-ink-700 dark:text-ink-200">
                <span className="truncate">{row.label}</span>
                {row.priority ? (
                  <span className="shrink-0 rounded bg-rose-500 px-1 py-0.5 text-[8px] font-bold text-white">
                    공략 우선
                  </span>
                ) : row.kind === "brand" ? (
                  <span className="shrink-0 rounded bg-ink-100 px-1 py-0.5 text-[8px] font-bold text-ink-500 dark:bg-ink-800 dark:text-ink-400">
                    우리 강점
                  </span>
                ) : null}
              </span>
              {row.insufficient ? (
                <>
                  <span className="flex h-4 items-center rounded-[5px] bg-ink-100 px-2 text-[9.5px] text-ink-400 dark:bg-ink-800">
                    관측 부족 — 인용 {row.n}건
                  </span>
                  <span className="text-right text-[10.5px] text-ink-400">
                    측정 중
                  </span>
                </>
              ) : (
                <>
                  <BattleBar row={row} />
                  <span className="whitespace-nowrap text-right text-[10.5px] tabular-nums text-ink-500">
                    우리{" "}
                    <b className="font-bold text-ink-900 dark:text-ink-50">
                      {row.oursPct.toFixed(0)}%
                    </b>{" "}
                    · n={row.n}
                  </span>
                </>
              )}
            </button>
          );
        })}
      </div>

      {forms.length > 0 ? (
        <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-hairline pt-3 text-[10.5px] text-ink-500">
          AI가 선호한 자료 형태 — {formsTitle}
          {forms.map((form) => (
            <span
              key={form.label}
              className="rounded-full bg-ink-100 px-2 py-0.5 font-medium text-ink-700 dark:bg-ink-800 dark:text-ink-200"
            >
              {form.label}{" "}
              <span className="font-normal text-ink-400">{form.pct.toFixed(0)}%</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
