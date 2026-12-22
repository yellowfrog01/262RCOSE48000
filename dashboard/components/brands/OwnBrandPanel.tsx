"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Tag, Globe } from "lucide-react";
import type { BrandConfig } from "@/lib/report/data";

export function OwnBrandPanel({ brand, config }: { brand: string; config: BrandConfig }) {
  const router = useRouter();
  const [keywords, setKeywords] = useState<string[]>(config.brand_keywords);
  const [domain, setDomain] = useState(config.brand_url ?? "");
  const [draft, setDraft] = useState("");
  const [adding, setAdding] = useState(false);
  const [domainDraft, setDomainDraft] = useState("");
  const [addingDomain, setAddingDomain] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState(false);

  // 즉시 영속화 — 변경된 값을 바로 API 에 반영.
  async function persist(nextDomain: string, nextKeywords: string[]) {
    setSaving(true);
    setError(null);
    setSavedAt(false);
    try {
      const res = await fetch(`/api/brands/${brand}/config`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ brand_url: nextDomain, brand_keywords: nextKeywords }),
      });
      if (!res.ok) throw new Error(await res.text());
      setSavedAt(true);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "저장에 실패했습니다");
    } finally {
      setSaving(false);
    }
  }

  function addKeyword() {
    const v = draft.trim();
    if (!v) return;
    if (keywords.some((k) => k.toLowerCase() === v.toLowerCase())) {
      setDraft("");
      return;
    }
    const next = [...keywords, v];
    setKeywords(next);
    setDraft("");
    persist(domain, next); // 즉시 반영
  }

  function removeKeyword(target: string) {
    const next = keywords.filter((k) => k !== target);
    setKeywords(next);
    persist(domain, next); // 즉시 반영
  }

  function submitDomain() {
    const v = domainDraft.trim();
    setDomain(v);
    setAddingDomain(false);
    persist(v, keywords); // 즉시 반영
  }

  function clearDomain() {
    setDomain("");
    persist("", keywords); // 즉시 반영
  }

  const name = config.brand_name || "우리 브랜드";

  return (
    <div className="overflow-hidden rounded-2xl border border-hairline bg-surface">
      {/* 컴팩트 헤더 — 한 줄 우리 브랜드 헤더 */}
      <div className="flex items-center gap-3 bg-accent/15 px-5 py-3">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <h2 className="text-[17px] font-bold tracking-tight text-ink-900">{name}</h2>
          {config.brand_name_en ? (
            <span className="font-mono text-[12px] text-ink-500">{config.brand_name_en}</span>
          ) : null}
          {config.product_category ? (
            <span className="text-[12px] text-ink-600">· {config.product_category}</span>
          ) : null}
        </div>
        {error || (savedAt && !error) ? (
          <div className="ml-auto flex shrink-0 items-center gap-3">
            {error ? <span className="text-[12px] text-rose-600">{error}</span> : null}
            {savedAt && !error ? <span className="text-[12px] text-ink-500">저장됨</span> : null}
          </div>
        ) : null}
      </div>

      {/* 추적 브랜드명 + 도메인 에디터 — 세로 배치 */}
      <div className="space-y-5 pb-6 pl-7 pr-5 pt-5">
        {/* 추적 브랜드명 */}
        <div>
          <div className="mb-2 flex items-center gap-1.5 text-[14px] font-semibold text-ink-700">
            <Tag className="h-4 w-4 text-ink-400" strokeWidth={2} />
            추적 브랜드명 <span className="text-[12px] font-normal tabular-nums text-ink-400">({keywords.length})</span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {keywords.map((k, i) => (
              <span
                key={`${k}-${i}`}
                className="inline-flex items-center gap-1 rounded-md bg-ink-100 py-0.5 pl-2 pr-1 text-[13px] font-medium text-ink-700"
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
            {/* + 토글 — 마지막 뱃지 뒤 */}
            <button
              type="button"
              onClick={() => setAdding((v) => !v)}
              aria-label="추적 브랜드명 추가"
              aria-expanded={adding}
              className={`flex h-[1.375rem] w-[1.375rem] items-center justify-center rounded-md border transition ${
                adding
                  ? "border-accent/30 bg-accent-soft text-accent"
                  : "border-hairline text-ink-500 hover:bg-ink-100 hover:text-ink-700"
              }`}
            >
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
                <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
              </svg>
            </button>
          </div>

          {adding ? (
            <div className="mt-2 flex gap-2">
              <input
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addKeyword();
                  } else if (e.key === "Escape") {
                    setAdding(false);
                    setDraft("");
                  }
                }}
                placeholder="추적할 브랜드명 입력 후 Enter"
                autoFocus
                className="min-w-0 flex-1 rounded-lg border border-hairline bg-surface px-3 py-2 text-[13px] text-ink-900 outline-none transition placeholder:text-ink-400 focus:border-accent"
              />
              <button
                type="button"
                onClick={addKeyword}
                className="shrink-0 rounded-lg bg-ink-100 px-4 text-[13px] font-semibold text-ink-700 transition hover:bg-ink-200"
              >
                저장
              </button>
            </div>
          ) : null}
        </div>

        {/* 브랜드 도메인 */}
        <div>
          <div className="mb-2 flex items-center gap-1.5 text-[14px] font-semibold text-ink-700">
            <Globe className="h-4 w-4 text-ink-400" strokeWidth={2} />
            브랜드 도메인
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {domain ? (
              <span className="inline-flex items-center gap-1 rounded-md bg-ink-100 py-0.5 pl-2 pr-1 text-[13px] font-medium text-ink-700">
                {domain}
                <button
                  type="button"
                  onClick={clearDomain}
                  className="rounded p-0.5 text-ink-400 transition hover:bg-ink-200 hover:text-ink-700"
                  aria-label="도메인 삭제"
                >
                  <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
                    <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                </button>
              </span>
            ) : (
              <span className="text-[12px] text-ink-400">등록된 도메인이 없습니다.</span>
            )}
            {/* + 토글 — 마지막 뱃지 뒤 */}
            <button
              type="button"
              onClick={() => {
                setDomainDraft("");
                setAddingDomain((v) => !v);
              }}
              aria-label="브랜드 도메인 입력"
              aria-expanded={addingDomain}
              className={`flex h-[1.375rem] w-[1.375rem] items-center justify-center rounded-md border transition ${
                addingDomain
                  ? "border-accent/30 bg-accent-soft text-accent"
                  : "border-hairline text-ink-500 hover:bg-ink-100 hover:text-ink-700"
              }`}
            >
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
                <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
              </svg>
            </button>
          </div>

          {addingDomain ? (
            <div className="mt-2 flex gap-2">
              <input
                value={domainDraft}
                onChange={(e) => setDomainDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    submitDomain();
                  } else if (e.key === "Escape") {
                    setAddingDomain(false);
                  }
                }}
                placeholder="추적할 브랜드 도메인 입력 후 Enter"
                spellCheck={false}
                autoCapitalize="none"
                autoFocus
                className="min-w-0 flex-1 rounded-lg border border-hairline bg-surface px-3 py-2 text-[13px] text-ink-900 outline-none transition placeholder:text-ink-400 focus:border-accent"
              />
              <button
                type="button"
                onClick={submitDomain}
                disabled={saving}
                className="shrink-0 rounded-lg bg-ink-100 px-4 text-[13px] font-semibold text-ink-700 transition hover:bg-ink-200 disabled:opacity-50"
              >
                저장
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
