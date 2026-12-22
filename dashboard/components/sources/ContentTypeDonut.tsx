"use client";

import { useEffect, useRef, useState } from "react";
import { num } from "@/lib/format";
import { formColor, bucketColor } from "@/components/sources/citation-style";
import type { CitationPattern } from "@/lib/citations";

function Donut({ items }: { items: { key: string; count: number }[] }) {
  const size = 200;
  const stroke = 27;
  const r = (size - stroke) / 2;
  const C = 2 * Math.PI * r;
  const total = items.reduce((s, it) => s + it.count, 0) || 1;
  let acc = 0;
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--border)" strokeWidth={stroke} />
        {items.map((it, i) => {
          const dash = (it.count / total) * C;
          const offset = -acc * C;
          acc += it.count / total;
          return (
            <circle
              key={it.key}
              cx={size / 2}
              cy={size / 2}
              r={r}
              fill="none"
              stroke={formColor(it.key, i)}
              strokeWidth={stroke}
              strokeDasharray={`${Math.max(0, dash - 1.5)} ${C - Math.max(0, dash - 1.5)}`}
              strokeDashoffset={offset}
              transform={`rotate(-90 ${size / 2} ${size / 2})`}
            />
          );
        })}
      </svg>
      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
        <span className="text-[11px] text-ink-400">인용</span>
        <span className="text-2xl font-bold tabular-nums text-ink-900">{num(total)}</span>
      </div>
    </div>
  );
}

// 콘텐츠 유형 도넛 — 중앙 도넛 + 하단 범례. 우상단 채널 필터(추이 차트와 동일 스타일).
export function ContentTypeDonut({
  patterns,
  channelFilter = null,
  onChannelFilter,
  channelOptions = [],
}: {
  patterns: CitationPattern[];
  channelFilter?: string | null;
  onChannelFilter?: (key: string | null) => void;
  channelOptions?: { key: string; label: string }[];
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [open]);

  const items = patterns
    .map((p) => ({
      key: p.key,
      label: p.label,
      count: channelFilter ? p.byBucket[channelFilter] ?? 0 : p.count,
    }))
    .filter((it) => it.count > 0)
    .sort((a, b) => b.count - a.count);

  const activeLabel = channelFilter ? channelOptions.find((c) => c.key === channelFilter)?.label : null;

  return (
    <div className="flex h-full flex-col">
      {/* 헤더 — 제목 좌측 + 필터 우측 */}
      <div className="mb-3 flex items-center justify-between gap-2">
        <span className="text-[15px] font-bold text-ink-900">콘텐츠 유형</span>
        <div className="relative" ref={ref}>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className={`inline-flex items-center gap-1 rounded-lg border border-hairline px-2.5 py-1 text-[12px] font-medium transition hover:bg-ink-100 ${channelFilter ? "text-accent" : "text-ink-600"}`}
          >
            {activeLabel ?? "유형"}
            <svg width="8" height="8" viewBox="0 0 8 8" fill="none" aria-hidden>
              <path d="M2 3l2 2 2-2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          {open ? (
            <div className="absolute right-0 top-full z-30 mt-1 w-44 overflow-hidden rounded-xl border border-hairline bg-surface p-1.5 shadow-xl">
              <button
                type="button"
                onClick={() => { onChannelFilter?.(null); setOpen(false); }}
                className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] ${!channelFilter ? "bg-accent-soft font-semibold text-accent" : "text-ink-700 hover:bg-ink-100"}`}
              >
                전체 채널
              </button>
              {channelOptions.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  onClick={() => { onChannelFilter?.(c.key); setOpen(false); }}
                  className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] ${channelFilter === c.key ? "bg-accent-soft font-semibold text-accent" : "text-ink-700 hover:bg-ink-100"}`}
                >
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: bucketColor(c.key, 0) }} />
                  {c.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      {items.length === 0 ? (
        <div className="flex flex-1 items-center justify-center py-10 text-center text-[12px] text-ink-400">
          해당 채널의 콘텐츠 유형 데이터가 없습니다.
        </div>
      ) : (
        // 도넛은 고정 위치(정중앙 살짝 위), 범례는 그 아래에서 줄 수와 무관하게 흐름
        <div className="relative flex-1">
          <div className="absolute inset-x-0 top-[42%] flex -translate-y-1/2 justify-center">
            <Donut items={items} />
          </div>
          <div className="absolute inset-x-0 top-[42%] mt-[128px] flex flex-wrap justify-center gap-x-4 gap-y-1.5 px-2">
            {items.map((p, i) => (
              <span key={p.key} className="inline-flex items-center gap-1.5 text-[12px] text-ink-700">
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: formColor(p.key, i) }} />
                {p.label}
                <span className="tabular-nums text-ink-400">{num(p.count)}</span>
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
