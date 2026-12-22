"use client";

import { useState, useTransition } from "react";

interface Props {
  brand: string;
  promptId: string;
  runNumber: number;
  initialFlagged: boolean;
  initialNote: string;
}

// 단일 run에 대한 🚩 토글 + 메모. 변경 즉시 API에 POST.
// 서버 파일(review_flags.json)에 저장되어 새로고침해도 유지.
export function FlagControl({
  brand,
  promptId,
  runNumber,
  initialFlagged,
  initialNote,
}: Props) {
  const [flagged, setFlagged] = useState(initialFlagged);
  const [note, setNote] = useState(initialNote);
  const [savedNote, setSavedNote] = useState(initialNote);
  const [open, setOpen] = useState(initialFlagged && initialNote.length > 0);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  async function persist(nextFlagged: boolean, nextNote: string) {
    setError(null);
    try {
      const res = await fetch(`/api/brands/${brand}/flags`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt_id: promptId,
          run_number: runNumber,
          flagged: nextFlagged,
          note: nextNote,
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setSavedNote(nextNote);
    } catch (e) {
      setError(e instanceof Error ? e.message : "저장 실패");
      // 롤백
      setFlagged(initialFlagged);
      setNote(savedNote);
    }
  }

  const onToggle = () => {
    const next = !flagged;
    setFlagged(next);
    if (next) setOpen(true);
    startTransition(() => persist(next, note));
  };

  const onSaveNote = () => {
    if (note === savedNote) return;
    startTransition(() => persist(flagged, note));
  };

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-1.5">
        {error ? (
          <span className="text-[10px] text-rose-600 dark:text-rose-400" title={error}>
            저장 실패
          </span>
        ) : pending ? (
          <span className="text-[10px] text-ink-400 dark:text-ink-500">저장 중…</span>
        ) : flagged && savedNote ? (
          <span className="text-[10px] text-teal-600 dark:text-teal-400">저장됨</span>
        ) : null}
        <button
          type="button"
          onClick={onToggle}
          aria-pressed={flagged}
          title={flagged ? "체크 해제" : "이상하면 체크 (메모 가능)"}
          className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition ${
            flagged
              ? "border-amber-400 bg-amber-100 text-amber-900 hover:bg-amber-200 dark:border-amber-700 dark:bg-amber-900/40 dark:text-amber-200"
              : "border-ink-200 bg-white text-ink-600 hover:bg-ink-50 dark:border-ink-700 dark:bg-ink-900 dark:text-ink-400 dark:hover:bg-ink-800"
          }`}
        >
          <span aria-hidden>{flagged ? "🚩" : "⚐"}</span>
          {flagged ? "체크됨" : "체크"}
        </button>
        {flagged ? (
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            className="text-[10px] text-ink-500 hover:text-ink-900 dark:text-ink-400 dark:hover:text-ink-100"
          >
            {open ? "메모 접기" : note ? "메모 보기" : "메모 추가"}
          </button>
        ) : null}
      </div>

      {open && flagged ? (
        <div className="w-72 max-w-full">
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onBlur={onSaveNote}
            placeholder="이상한 점·의심 분류·근거 메모… (자동 저장)"
            rows={3}
            className="w-full rounded-md border border-amber-300 bg-amber-50 px-2 py-1.5 text-xs text-ink-800 placeholder:text-ink-400 focus:border-amber-500 focus:outline-none dark:border-amber-700/60 dark:bg-amber-900/20 dark:text-ink-100"
          />
          {note !== savedNote && !pending ? (
            <div className="mt-0.5 text-[10px] text-ink-500 dark:text-ink-400">
              포커스 벗어나면 저장됨
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
