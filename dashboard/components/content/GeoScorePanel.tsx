"use client";

import { ChevronDown, Gauge } from "lucide-react";
import type { GeoScoreResult, GeoScoreLevel } from "@/lib/content/geo-score";

const LEVEL_META: Record<GeoScoreLevel, { label: string; text: string; bar: string; chip: string }> = {
  strong: {
    label: "강함",
    text: "text-teal-700",
    bar: "bg-teal-500",
    chip: "bg-teal-50 text-teal-700",
  },
  ok: {
    label: "보통",
    text: "text-amber-700",
    bar: "bg-amber-500",
    chip: "bg-amber-50 text-amber-800",
  },
  weak: {
    label: "약함",
    text: "text-rose-700",
    bar: "bg-rose-500",
    chip: "bg-rose-50 text-rose-700",
  },
};

function subTone(value: number): string {
  if (value >= 8) return "bg-teal-500";
  if (value >= 5) return "bg-amber-500";
  return "bg-rose-500";
}

/**
 * 초안 GEO 점수 패널 — 편집 중 실시간 재계산된 결과를 표시한다.
 * result가 null이면 본문이 아직 없는 상태.
 */
export function GeoScorePanel({ result }: { result: GeoScoreResult | null }) {
  if (!result) {
    return (
      <div className="mx-5 mt-4 rounded-2xl bg-ink-50 px-4 py-3 text-[11px] text-ink-400 sm:mx-6">
        <span className="font-semibold text-ink-500">GEO 점수</span> — 본문이 작성되면 이 초안이
        AI 답변에 인용되기 좋은 형태인지 즉시 채점합니다.
      </div>
    );
  }
  const meta = LEVEL_META[result.level];
  return (
    <details className="group mx-5 mt-4 rounded-2xl bg-ink-50 sm:mx-6" open={result.level !== "strong"}>
      <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-3 [&::-webkit-details-marker]:hidden">
        <span className="flex items-center gap-1.5 text-xs font-semibold text-ink-800">
          <Gauge className="h-3.5 w-3.5" /> GEO 점수
        </span>
        <span className={`text-lg font-bold tabular-nums ${meta.text}`}>{result.overall}</span>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${meta.chip}`}>
          인용 적합도 {meta.label}
        </span>
        <span className="hidden flex-1 sm:block">
          <span className="block h-1.5 overflow-hidden rounded-full bg-ink-200/70">
            <span className={`block h-full rounded-full ${meta.bar}`} style={{ width: `${result.overall}%` }} />
          </span>
        </span>
        <ChevronDown className="ml-auto h-4 w-4 shrink-0 text-ink-400 transition group-open:rotate-180 sm:ml-0" />
      </summary>
      <div className="border-t border-ink-200/60 px-4 pb-4 pt-3">
        {result.topFixes.length ? (
          <div className="mb-3 rounded-xl bg-white px-3.5 py-2.5">
            <div className="text-[11px] font-semibold text-ink-800">우선 개선 포인트</div>
            <ul className="mt-1.5 space-y-1 text-[11px] leading-relaxed text-ink-600">
              {result.topFixes.map((fix) => (
                <li key={fix}>· {fix}</li>
              ))}
            </ul>
          </div>
        ) : (
          <div className="mb-3 text-[11px] text-ink-500">
            모든 항목이 기준을 충족합니다. 이 상태로 검수 요청해도 좋습니다.
          </div>
        )}
        <ul className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
          {result.subScores.map((sub) => (
            <li key={sub.key} className="flex items-center gap-2.5" title={sub.why}>
              <span className="w-24 shrink-0 truncate text-[11px] text-ink-600">{sub.label}</span>
              <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-ink-200/70">
                <span
                  className={`block h-full rounded-full ${subTone(sub.value)}`}
                  style={{ width: `${sub.value * 10}%` }}
                />
              </span>
              <span className="w-8 shrink-0 text-right text-[11px] tabular-nums text-ink-500">
                {sub.value}/10
              </span>
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}
