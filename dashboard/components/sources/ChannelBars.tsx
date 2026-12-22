"use client";

import { num } from "@/lib/format";
import { bucketColor, CANON_BUCKETS, SUBJ_OURS, SUBJ_COMP, SUBJ_NONE } from "@/components/sources/citation-style";
import type { CitationBucket } from "@/lib/citations";

// 채널유형 스택 가로 막대. 행 클릭 → 그 채널로 필터. 채움 = 우리(녹색) + 선택 경쟁사(빨강) + 그 외(회색).
export function ChannelBars({
  buckets,
  selected = null,
  onSelect,
  selectedCompetitor = null,
  fill = false,
}: {
  buckets: CitationBucket[];
  selected?: string | null;
  onSelect?: (key: string | null) => void;
  selectedCompetitor?: string | null;
  // 채움 모드(개요용) — 컨테이너 높이를 꽉 채우도록 각 행을 균등 확장하고 막대를 두껍게.
  fill?: boolean;
}) {
  const byKey = new Map(buckets.map((b) => [b.key, b]));
  const rows: CitationBucket[] = CANON_BUCKETS.map(
    (c) =>
      byKey.get(c.key) ?? {
        key: c.key,
        label: c.label,
        count: 0,
        pct: 0,
        ownedCount: 0,
        competitorCount: 0,
        thirdPartyCount: 0,
        subjectOursCount: 0,
        subjectCompetitorCount: 0,
        subjectNoneCount: 0,
        brandCounts: {},
        topDomains: [],
      },
  ).sort((a, b) => b.count - a.count);
  const max = rows.reduce((m, b) => Math.max(m, b.count), 0) || 1;
  const showComp = !!selectedCompetitor;

  return (
    <div className={`flex flex-col gap-0.5 ${fill ? "h-full" : ""}`}>
      {/* 헤더 */}
      <div className="flex items-center gap-3 px-2 text-[10px] uppercase tracking-wider text-ink-400">
        <span className="w-24 shrink-0" />
        <span className="flex-1" />
        <span className="w-9 text-right">인용</span>
        <span className="w-10 text-right" style={{ color: SUBJ_OURS }}>우리</span>
        {showComp ? <span className="w-10 text-right" style={{ color: SUBJ_COMP }}>경쟁</span> : null}
      </div>
      {rows.map((b, i) => {
        const barW = (b.count / max) * 100;
        const oursW = b.count ? (b.subjectOursCount / b.count) * 100 : 0;
        const compCount = showComp ? b.brandCounts[selectedCompetitor!] ?? 0 : 0;
        const compW = b.count ? (compCount / b.count) * 100 : 0;
        const restW = Math.max(0, 100 - oursW - compW);
        const clickable = b.count > 0 && !!onSelect;
        const active = selected === b.key;
        return (
          <div
            key={b.key}
            role={clickable ? "button" : undefined}
            tabIndex={clickable ? 0 : undefined}
            onClick={clickable ? () => onSelect!(active ? null : b.key) : undefined}
            onKeyDown={
              clickable
                ? (e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelect!(active ? null : b.key);
                    }
                  }
                : undefined
            }
            className={`flex items-center gap-3 rounded-lg px-2 py-1 transition ${
              fill ? "flex-1" : ""
            } ${clickable ? "cursor-pointer hover:bg-ink-100/70" : ""} ${
              active ? "bg-accent-soft ring-1 ring-accent/30" : ""
            }`}
          >
            <div className="flex w-24 shrink-0 items-center gap-1.5">
              <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: bucketColor(b.key, i) }} />
              <span className={`truncate text-[12px] font-medium ${active ? "text-accent" : "text-ink-800"}`} title={b.label}>{b.label}</span>
            </div>
            <div className={`relative flex-1 rounded-md bg-ink-100/70 ${fill ? "h-6" : "h-4"}`}>
              <div className="absolute inset-y-0 left-0 flex overflow-hidden rounded-md" style={{ width: `${barW}%` }}>
                <span className="h-full" style={{ width: `${oursW}%`, background: SUBJ_OURS }} />
                {showComp ? <span className="h-full" style={{ width: `${compW}%`, background: SUBJ_COMP }} /> : null}
                <span className="h-full" style={{ width: `${restW}%`, background: SUBJ_NONE }} />
              </div>
            </div>
            <span className="w-9 shrink-0 text-right text-[13px] font-semibold tabular-nums text-ink-900">{num(b.count)}</span>
            <span className="w-10 shrink-0 text-right text-[12px] tabular-nums" style={{ color: SUBJ_OURS }}>{num(b.subjectOursCount)}</span>
            {showComp ? (
              <span className="w-10 shrink-0 text-right text-[12px] tabular-nums" style={{ color: SUBJ_COMP }}>{num(compCount)}</span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
