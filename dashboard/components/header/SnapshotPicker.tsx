"use client";

import Link from "next/link";
import { useState, useRef, useEffect } from "react";
import type { Snapshot } from "@/lib/report/history";
import { absoluteDate } from "@/lib/format";

interface SnapshotPickerProps {
  brand: string;
  history: Snapshot[];
  /** 현재 보고 있는 스냅샷 timestamp ("YYYYMMDD-HHMMSS" 또는 null=최신) */
  current: string | null;
}

// snapshot.timestamp 는 capture-snapshot 이 박아둔 압축 포맷 "YYYYMMDD-HHMMSS".
// new Date() 가 못 읽어서 NaN → "—" 만 뜨던 회귀를 막기 위해 직접 파싱.
function parseCompactTs(ts: string): Date | null {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(ts);
  if (!m) {
    const d = new Date(ts);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const [, y, mo, da, h, mi, s] = m;
  return new Date(
    Number(y), Number(mo) - 1, Number(da),
    Number(h), Number(mi), Number(s),
  );
}

function tsKey(ts: string): string {
  // 라우트 URL 키 — snapshot.timestamp 그대로 (이미 "YYYYMMDD-HHMMSS")
  return ts;
}

export function SnapshotPicker({ brand, history, current }: SnapshotPickerProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (history.length === 0) {
    return (
      <button
        type="button"
        disabled
        className="no-print inline-flex h-[32px] items-center gap-2 rounded-lg bg-white px-3 text-[13px] font-medium text-ink-400 dark:bg-zinc-800 dark:text-ink-500"
        title="다음 감사부터 과거 시점을 선택할 수 있습니다"
      >
        <svg width="14" height="14" viewBox="0 0 12 12" fill="none" aria-hidden>
          <circle cx="6" cy="6" r="5" stroke="currentColor" strokeWidth="1.2" />
          <path d="M6 3v3l2 1.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
        첫 감사
        <svg width="8" height="8" viewBox="0 0 8 8" fill="none" aria-hidden>
          <path d="M2 3l2 2 2-2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
    );
  }

  const sorted = [...history].sort((a, b) =>
    b.timestamp.localeCompare(a.timestamp),
  );
  const latestKey = tsKey(sorted[0].timestamp);
  const currentTs =
    sorted.find((s) => tsKey(s.timestamp) === current)?.timestamp ||
    sorted[0].timestamp;
  const currentDate = parseCompactTs(currentTs);
  const currentLabel = current
    ? `${absoluteDate(currentDate?.getTime() ?? 0)} 시점`
    : "최신 감사";

  return (
    <div className="no-print relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className={`inline-flex h-[32px] items-center gap-2 rounded-lg px-3 text-[13px] font-medium transition ${
          current
            ? "bg-amber-50 text-amber-900 hover:bg-amber-100 dark:bg-amber-900/30 dark:text-amber-200"
            : "bg-white text-ink-700 hover:bg-ink-50 dark:bg-zinc-800 dark:text-ink-200 dark:hover:bg-zinc-700"
        }`}
        title="과거 감사 시점 보기"
      >
        <svg width="14" height="14" viewBox="0 0 12 12" fill="none" aria-hidden>
          <circle cx="6" cy="6" r="5" stroke="currentColor" strokeWidth="1.2" />
          <path d="M6 3v3l2 1.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
        {currentLabel}
        <svg width="8" height="8" viewBox="0 0 8 8" fill="none" aria-hidden>
          <path d="M2 3l2 2 2-2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open ? (
        <div className="absolute right-0 top-full z-40 mt-1 min-w-[220px] overflow-hidden rounded-lg border border-ink-200 bg-white shadow-xl dark:border-ink-700 dark:bg-ink-900">
          <div className="border-b border-ink-100 px-3 py-1.5 text-[10px] font-medium uppercase tracking-wider text-ink-500 dark:border-ink-800 dark:text-ink-400">
            감사 시점 선택
          </div>
          <ul className="max-h-80 overflow-y-auto py-1">
            <li>
              <Link
                href={`/${brand}`}
                onClick={() => setOpen(false)}
                className={`flex items-center justify-between gap-3 px-3 py-2 text-sm transition ${
                  !current
                    ? "bg-ink-100 font-medium text-ink-900 dark:bg-ink-800 dark:text-ink-100"
                    : "text-ink-700 hover:bg-ink-50 dark:text-ink-300 dark:hover:bg-ink-800"
                }`}
              >
                <span>최신 감사</span>
                <span className="text-[10px] text-ink-400 tabular-nums">
                  {absoluteDate(parseCompactTs(sorted[0].timestamp)?.getTime() ?? 0)}
                </span>
              </Link>
            </li>
            <li className="my-1 mx-3 border-t border-ink-100 dark:border-ink-800" />
            {sorted.map((s) => {
              const k = tsKey(s.timestamp);
              const isLatest = k === latestKey;
              const date = absoluteDate(parseCompactTs(s.timestamp)?.getTime() ?? 0);
              const isCurrent = k === current;
              return (
                <li key={k}>
                  <Link
                    href={`/${brand}/history/${k}`}
                    onClick={() => setOpen(false)}
                    className={`flex items-center justify-between gap-3 px-3 py-2 text-sm transition ${
                      isCurrent
                        ? "bg-amber-50 font-medium text-amber-900 dark:bg-amber-900/30 dark:text-amber-200"
                        : "text-ink-700 hover:bg-ink-50 dark:text-ink-300 dark:hover:bg-ink-800"
                    }`}
                  >
                    <span className="tabular-nums">{date}</span>
                    {isLatest ? (
                      <span className="rounded-full bg-ink-100 px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-600 dark:bg-ink-800 dark:text-ink-300">
                        Latest
                      </span>
                    ) : null}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
