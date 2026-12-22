"use client";

import { useEffect, useState } from "react";

export type CompetitorDraft = {
  name: string;
  keywords: string[];
  domains: string[];
};

// 경쟁사 추가/편집 공용 모달.
// - mode "create": 신규 등록(추천 승인 / 직접 추가). action "add".
// - mode "edit"  : 기존 경쟁사 편집. action "update" (originalName 으로 식별, 이름 변경 가능).
export function CompetitorEditModal({
  brand,
  mode,
  initial,
  originalName,
  createAction = "add",
  onClose,
  onSaved,
}: {
  brand: string;
  mode: "create" | "edit";
  initial: CompetitorDraft;
  originalName?: string;
  // 신규 등록 시 사용할 액션 — 추천 승인은 "approve"(source approved), 직접 추가는 "add"(manual).
  createAction?: "add" | "approve";
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(initial.name);
  const [keywords, setKeywords] = useState<string[]>(initial.keywords);
  const [keywordDraft, setKeywordDraft] = useState("");
  const [domains, setDomains] = useState<string[]>(initial.domains);
  const [domainDraft, setDomainDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = saving || deleting;

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [onClose]);

  function addKeyword() {
    const v = keywordDraft.trim();
    if (!v) return;
    if (keywords.some((k) => k.toLowerCase() === v.toLowerCase())) {
      setKeywordDraft("");
      return;
    }
    setKeywords((prev) => [...prev, v]);
    setKeywordDraft("");
  }

  function removeKeyword(target: string) {
    setKeywords((prev) => prev.filter((k) => k !== target));
  }

  function addDomain() {
    const v = domainDraft.trim();
    if (!v) return;
    if (domains.some((d) => d.toLowerCase() === v.toLowerCase())) {
      setDomainDraft("");
      return;
    }
    setDomains((prev) => [...prev, v]);
    setDomainDraft("");
  }

  function removeDomain(target: string) {
    setDomains((prev) => prev.filter((d) => d !== target));
  }

  async function save() {
    const nextName = name.trim();
    if (!nextName) {
      setError("브랜드 노출 이름을 입력하세요");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const body =
        mode === "create"
          ? { action: createAction, name: nextName, keywords, domains }
          : { action: "update", name: originalName ?? nextName, newName: nextName, keywords, domains };
      const res = await fetch(`/api/brands/${brand}/competitors`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(await res.text());
      if (mode === "create") {
        const data = (await res.json().catch(() => ({}))) as { added?: boolean };
        if (data.added === false) {
          setError("이미 등록된 경쟁사입니다");
          setSaving(false);
          return;
        }
      }
      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "저장에 실패했습니다");
      setSaving(false);
    }
  }

  async function remove() {
    setDeleting(true);
    setError(null);
    try {
      const res = await fetch(`/api/brands/${brand}/competitors`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "delete", name: originalName ?? initial.name }),
      });
      if (!res.ok) throw new Error(await res.text());
      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "삭제에 실패했습니다");
      setDeleting(false);
      setConfirmingDelete(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink-900/40 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="relative w-full max-w-sm rounded-2xl border border-hairline bg-surface p-6 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 브랜드 노출 이름 */}
        <div>
          <label className="mb-1.5 block text-[11px] text-ink-400">브랜드 노출 이름</label>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="브랜드 노출 이름"
            autoFocus={mode === "create"}
            className="w-full rounded-lg border border-transparent bg-ink-50 px-3 py-2 text-[16px] font-bold tracking-tight text-ink-900 outline-none transition placeholder:font-normal placeholder:text-ink-400 focus:border-accent focus:bg-surface"
          />
        </div>

        {/* 추적 브랜드명 편집 */}
        <div className="mt-5 border-t border-hairline pt-4">
          <div className="mb-2 text-[10px] uppercase tracking-wider text-ink-400">
            추적 브랜드명 <span className="tabular-nums">({keywords.length})</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {keywords.map((k, i) => (
              <span
                key={`${k}-${i}`}
                className="inline-flex items-center gap-1 rounded-md bg-ink-100 py-0.5 pl-2 pr-1 text-[12px] font-medium text-ink-700"
              >
                {k}
                <button
                  type="button"
                  onClick={() => removeKeyword(k)}
                  className="rounded p-0.5 text-ink-400 transition hover:bg-ink-200 hover:text-ink-700"
                  aria-label={`${k} 삭제`}
                >
                  <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
                    <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                </button>
              </span>
            ))}
            {keywords.length === 0 ? (
              <span className="text-[12px] text-ink-400">등록된 추적 브랜드명이 없습니다.</span>
            ) : null}
          </div>
          <div className="mt-3 flex gap-2">
            <input
              value={keywordDraft}
              onChange={(e) => setKeywordDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addKeyword();
                }
              }}
              placeholder="추적할 브랜드명 입력 후 Enter"
              className="min-w-0 flex-1 rounded-lg border border-hairline bg-surface px-3 py-2 text-[13px] text-ink-900 outline-none transition placeholder:text-ink-400 focus:border-accent"
            />
            <button
              type="button"
              onClick={addKeyword}
              aria-label="추적 브랜드명 추가"
              className="flex shrink-0 items-center justify-center rounded-lg bg-ink-100 px-3 text-ink-700 transition hover:bg-ink-200"
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
              </svg>
            </button>
          </div>
        </div>

        {/* 도메인 편집 (여러 개) */}
        <div className="mt-7">
          <div className="mb-2 text-[10px] uppercase tracking-wider text-ink-400">
            도메인 <span className="tabular-nums">({domains.length})</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {domains.map((d, i) => (
              <span
                key={`${d}-${i}`}
                className="inline-flex items-center gap-1 rounded-md bg-ink-100 py-0.5 pl-2 pr-1 text-[12px] font-medium text-ink-700"
              >
                {d}
                <button
                  type="button"
                  onClick={() => removeDomain(d)}
                  className="rounded p-0.5 text-ink-400 transition hover:bg-ink-200 hover:text-ink-700"
                  aria-label={`${d} 삭제`}
                >
                  <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
                    <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                </button>
              </span>
            ))}
            {domains.length === 0 ? (
              <span className="text-[12px] text-ink-400">등록된 도메인이 없습니다.</span>
            ) : null}
          </div>
          <div className="mt-3 flex gap-2">
            <input
              value={domainDraft}
              onChange={(e) => setDomainDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addDomain();
                }
              }}
              placeholder="example.com 입력 후 Enter"
              spellCheck={false}
              autoCapitalize="none"
              className="min-w-0 flex-1 rounded-lg border border-hairline bg-surface px-3 py-2 text-[13px] text-ink-900 outline-none transition placeholder:text-ink-400 focus:border-accent"
            />
            <button
              type="button"
              onClick={addDomain}
              aria-label="도메인 추가"
              className="flex shrink-0 items-center justify-center rounded-lg bg-ink-100 px-3 text-ink-700 transition hover:bg-ink-200"
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
              </svg>
            </button>
          </div>
        </div>

        {error ? <div className="mt-3 text-[12px] text-rose-600">{error}</div> : null}

        <div className="mt-8 flex gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="flex-1 rounded-lg bg-ink-100 px-4 py-2 text-[13px] font-semibold text-ink-700 transition hover:bg-ink-200 disabled:opacity-50"
          >
            취소
          </button>
          <button
            type="button"
            onClick={save}
            disabled={busy}
            className="flex-1 rounded-lg bg-accent px-4 py-2 text-[13px] font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
          >
            {saving ? "저장 중…" : mode === "create" ? "추가" : "저장"}
          </button>
        </div>

        {mode === "edit" ? (
          <div className="mt-3 text-center text-[12px]">
            {confirmingDelete ? (
              <span className="text-ink-500">
                삭제하면 되돌릴 수 없습니다 ·{" "}
                <button
                  type="button"
                  onClick={remove}
                  disabled={busy}
                  className="font-semibold text-rose-600 transition hover:underline disabled:opacity-50"
                >
                  {deleting ? "삭제 중…" : "삭제"}
                </button>
                {" / "}
                <button
                  type="button"
                  onClick={() => setConfirmingDelete(false)}
                  disabled={busy}
                  className="text-ink-500 transition hover:underline disabled:opacity-50"
                >
                  취소
                </button>
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmingDelete(true)}
                disabled={busy}
                className="text-ink-400 transition hover:text-rose-600 disabled:opacity-50"
              >
                이 경쟁사 삭제
              </button>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
