"use client";

import { useMemo, useRef, useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { num } from "@/lib/format";
import {
  bucketColor,
  formColor,
  SUBJ_OURS,
  SUBJ_COMP,
  SUBJ_NONE,
} from "@/components/sources/citation-style";
import type { CitationDomainRow } from "@/lib/citations";

const INITIAL = 10;
const COMP_WARN_PCT = 50; // 경쟁사 비중 이 이상이면 집중 경고 배너

type Subject = "ours" | "competitor" | "none";
const SUBJECT_META: Record<Subject, { label: string; dot: string; className: string }> = {
  ours: { label: "우리", dot: SUBJ_OURS, className: "bg-teal-50 text-teal-700" },
  competitor: { label: "경쟁사", dot: SUBJ_COMP, className: "bg-rose-50 text-rose-600" },
  none: { label: "중립", dot: SUBJ_NONE, className: "bg-ink-100 text-ink-500" },
};

interface DetailPage {
  url: string;
  title: string;
  count: number;
  subject: Subject;
  form: { key: string; label: string };
}
type DetailState = { status: "loading" } | { status: "error" } | { status: "ok"; pages: DetailPage[] };

// 우리(녹색)·중립(회색)·경쟁사(빨강) 3색 스택 막대
function CompShareBar({ ours, none, comp }: { ours: number; none: number; comp: number }) {
  const total = ours + none + comp || 1;
  const ow = (ours / total) * 100;
  const nw = (none / total) * 100;
  const cw = (comp / total) * 100;
  return (
    <div
      className="flex h-2 overflow-hidden rounded-full bg-ink-100"
      title={`우리 ${ours} · 중립 ${none} · 경쟁사 ${comp}`}
    >
      <span className="h-full" style={{ width: `${ow}%`, background: SUBJ_OURS }} />
      <span className="h-full" style={{ width: `${nw}%`, background: SUBJ_NONE }} />
      <span className="h-full" style={{ width: `${cw}%`, background: SUBJ_COMP }} />
    </div>
  );
}

export function DomainRankList({
  brand,
  brandName,
  domains,
  typeFilter = null,
  onTypeFilter,
  subjectFilter = null,
  onClearSubject,
  scrollRows,
  rowHref,
  initialOpenDomain = null,
}: {
  brand: string;
  brandName: string;
  domains: CitationDomainRow[];
  typeFilter?: string | null;
  onTypeFilter?: (key: string | null) => void;
  // 히트맵 주체 필터 — "ours" | 경쟁사명 | null. 그 주체를 다루는 도메인만 노출.
  subjectFilter?: string | null;
  onClearSubject?: () => void;
  // 고정 모드(개요용) — 설정 시 더보기/접기 없이 상위 scrollRows개만.
  scrollRows?: number;
  // 설정 시 행 클릭 = 인라인 펼침 대신 이 링크로 이동(개요 → 인용출처 도메인 순위).
  rowHref?: (domain: string) => string;
  // 진입 시 이 도메인을 자동으로 펼친 채로 (인용출처 페이지에서 사용).
  initialOpenDomain?: string | null;
}) {
  const [sortDir, setSortDir] = useState<"desc" | "asc">("desc");
  const setTypeFilter = (key: string | null) => onTypeFilter?.(key);
  const [filterOpen, setFilterOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [openDomain, setOpenDomain] = useState<string | null>(null);
  // 현재 플랫폼(엔진) 스코프 — 도메인 상세도 같은 스코프의 인용만 보여야 한다.
  const searchParams = useSearchParams();
  const engineScope = searchParams?.get("engines") || searchParams?.get("engine") || "";
  const [details, setDetails] = useState<Record<string, DetailState>>({});
  const filterRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!filterOpen) return;
    const onClick = (e: MouseEvent) => {
      if (filterRef.current && !filterRef.current.contains(e.target as Node)) setFilterOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [filterOpen]);

  const types = useMemo(() => {
    const m = new Map<string, string>();
    for (const d of domains) if (!m.has(d.bucketKey)) m.set(d.bucketKey, d.bucketLabel);
    return Array.from(m, ([key, label]) => ({ key, label }));
  }, [domains]);

  // 주체 필터: "ours"=우리 다룬 도메인, 경쟁사명=그 경쟁사 다룬 도메인.
  const subjectMatch = (d: CitationDomainRow): boolean => {
    if (!subjectFilter) return true;
    if (subjectFilter === "ours") return d.oursCount > 0;
    return (d.brandCounts?.[subjectFilter] ?? 0) > 0;
  };
  const rows = useMemo(() => {
    const filtered = domains.filter(
      (d) => (typeFilter ? d.bucketKey === typeFilter : true) && subjectMatch(d),
    );
    return [...filtered].sort((a, b) =>
      sortDir === "desc" ? b.count - a.count : a.count - b.count,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [domains, typeFilter, sortDir, subjectFilter]);

  // 고정 모드(개요용): 스크롤·더보기 없이 상위 scrollRows개만. 일반 모드: INITIAL개 + 더보기.
  const fixed = typeof scrollRows === "number";
  const shown = fixed ? rows.slice(0, scrollRows!) : expanded ? rows : rows.slice(0, INITIAL);
  const rest = rows.length - INITIAL;
  const activeTypeLabel = typeFilter ? types.find((t) => t.key === typeFilter)?.label : null;

  const toggleDomain = useCallback(
    async (domain: string, bucketKey: string) => {
      if (openDomain === domain) {
        setOpenDomain(null);
        return;
      }
      setOpenDomain(domain);
      if (details[domain]?.status === "ok") return;
      setDetails((d) => ({ ...d, [domain]: { status: "loading" } }));
      try {
        const enginesQuery = engineScope ? `&engines=${encodeURIComponent(engineScope)}` : "";
        const res = await fetch(
          `/api/brands/${brand}/sources/${encodeURIComponent(domain)}?bucket=${encodeURIComponent(bucketKey)}${enginesQuery}`,
        );
        if (!res.ok) throw new Error();
        const json = await res.json();
        setDetails((d) => ({ ...d, [domain]: { status: "ok", pages: json.pages ?? [] } }));
      } catch {
        setDetails((d) => ({ ...d, [domain]: { status: "error" } }));
      }
    },
    [brand, openDomain, details, engineScope],
  );

  // 진입 시 initialOpenDomain 자동 펼침(한 번) + 해당 행으로 스크롤.
  const didAutoOpen = useRef(false);
  useEffect(() => {
    if (didAutoOpen.current || !initialOpenDomain) return;
    const row = rows.find((d) => d.domain === initialOpenDomain);
    if (!row) return;
    didAutoOpen.current = true;
    toggleDomain(row.domain, row.bucketKey);
    requestAnimationFrame(() =>
      document.getElementById(`domrow-${row.domain}`)?.scrollIntoView({ block: "center", behavior: "smooth" }),
    );
  }, [initialOpenDomain, rows, toggleDomain]);

  return (
    <div>
      {/* 주체 필터 칩 — 히트맵에서 우리/경쟁사 클릭 시 표시 */}
      {subjectFilter ? (
        <div className="mb-2 flex items-center gap-2 text-[12px]">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-accent/15 px-2.5 py-1 font-medium text-accent">
            {subjectFilter === "ours" ? "우리" : subjectFilter}
            <button
              type="button"
              onClick={() => onClearSubject?.()}
              className="rounded-full p-0.5 transition hover:bg-accent/20"
              aria-label="필터 해제"
            >
              <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
                <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
              </svg>
            </button>
          </span>
          <span className="text-ink-400">{rows.length}개 도메인</span>
        </div>
      ) : null}
      {/* 헤더 */}
      <div className="flex items-center gap-3 border-b border-hairline pb-2 text-[11px] font-medium uppercase tracking-wider text-ink-400">
        <span className="w-6 shrink-0 text-right">#</span>
        <span className="flex-1">도메인</span>
        {/* 분류 — 필터 */}
        <div className="relative hidden w-24 shrink-0 sm:block" ref={filterRef}>
          <button
            type="button"
            onClick={() => setFilterOpen((v) => !v)}
            className={`inline-flex items-center gap-1 ${typeFilter ? "text-accent" : "hover:text-ink-600"}`}
          >
            {activeTypeLabel ?? "분류"}
            <svg width="8" height="8" viewBox="0 0 8 8" fill="none" aria-hidden>
              <path d="M2 3l2 2 2-2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          {filterOpen ? (
            <div className="absolute left-0 top-full z-30 mt-1 w-40 overflow-hidden rounded-xl border border-hairline bg-surface p-1.5 text-left shadow-xl">
              <button
                type="button"
                onClick={() => { setTypeFilter(null); setFilterOpen(false); }}
                className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] normal-case tracking-normal ${!typeFilter ? "bg-accent-soft font-semibold text-accent" : "text-ink-700 hover:bg-ink-100"}`}
              >
                전체
              </button>
              {types.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => { setTypeFilter(t.key); setFilterOpen(false); }}
                  className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] normal-case tracking-normal ${typeFilter === t.key ? "bg-accent-soft font-semibold text-accent" : "text-ink-700 hover:bg-ink-100"}`}
                >
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: bucketColor(t.key, 0) }} />
                  {t.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        {/* 경쟁사 비중 */}
        <span className="hidden w-36 shrink-0 md:block">경쟁사 비중</span>
        {/* 인용 횟수 — 정렬 */}
        <button
          type="button"
          onClick={() => setSortDir((d) => (d === "desc" ? "asc" : "desc"))}
          className="inline-flex w-16 shrink-0 items-center justify-end gap-1 hover:text-ink-600"
        >
          인용 횟수
          <span className="text-[10px]">{sortDir === "desc" ? "↓" : "↑"}</span>
        </button>
      </div>

      {/* 행 */}
      <div className="flex flex-col">
        {shown.map((d, i) => {
          const isOpen = openDomain === d.domain;
          const detail = details[d.domain];
          const subjTotal = d.oursCount + d.noneCount + d.competitorCount || 1;
          const compPct = Math.round((d.competitorCount / subjTotal) * 100);
          return (
            <div
              key={d.domain}
              id={`domrow-${d.domain}`}
              className="border-b border-hairline last:border-b-0"
            >
              {(() => {
                const rowCls = `flex w-full items-center gap-3 ${
                  fixed ? "py-3" : "py-2.5"
                } text-left transition hover:bg-ink-100/60 ${isOpen ? "bg-ink-100/40" : ""}`;
                const body = (
                  <>
                    <span className="w-6 shrink-0 text-right text-[12px] tabular-nums text-ink-400">{i + 1}</span>
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      {!rowHref ? (
                        <svg
                          width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden
                          className={`shrink-0 text-ink-400 transition-transform ${isOpen ? "rotate-90" : ""}`}
                        >
                          <path d="M3.5 2l3 3-3 3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      ) : null}
                      <span className={`truncate text-[13px] font-medium ${isOpen ? "text-accent" : "text-ink-900"}`}>{d.domain}</span>
                    </div>
                    <span className="hidden w-24 shrink-0 sm:block">
                      <span
                        className="rounded-md px-1.5 py-0.5 text-[11px] font-medium"
                        style={{ color: bucketColor(d.bucketKey, i), background: `${bucketColor(d.bucketKey, i)}1f` }}
                      >
                        {d.bucketLabel}
                      </span>
                    </span>
                    <span className="hidden w-36 shrink-0 md:block">
                      <CompShareBar ours={d.oursCount} none={d.noneCount} comp={d.competitorCount} />
                    </span>
                    <span className="w-16 shrink-0 text-right text-[13px] font-semibold tabular-nums text-ink-900">{num(d.count)}건</span>
                  </>
                );
                // 개요(rowHref) : 클릭 = 인용출처 도메인 순위로 이동(인라인 펼침 비활성).
                return rowHref ? (
                  <Link href={rowHref(d.domain)} className={rowCls}>{body}</Link>
                ) : (
                  <button type="button" onClick={() => toggleDomain(d.domain, d.bucketKey)} className={rowCls}>
                    {body}
                  </button>
                );
              })()}

              {/* 인라인 상세 — 인용된 페이지 (rowHref 모드에선 비활성) */}
              {!rowHref && isOpen ? (
                <div>
                  {!detail || detail.status === "loading" ? (
                    <div className="py-4 text-center text-[12px] text-ink-400">불러오는 중…</div>
                  ) : detail.status === "error" ? (
                    <div className="py-4 text-center text-[12px] text-ink-400">불러오지 못했습니다.</div>
                  ) : detail.pages.length === 0 ? (
                    <div className="py-4 text-center text-[12px] text-ink-400">인용된 페이지가 없습니다.</div>
                  ) : (
                    <div className="bg-ink-50/60">
                      {detail.pages.map((p, j) => {
                        const subj = SUBJECT_META[p.subject];
                        return (
                          <div key={p.url} className="flex items-center gap-3 border-t border-hairline py-2">
                            <span className="w-6 shrink-0" />
                            <div className="min-w-0 flex-1 pl-4">
                              <a
                                href={p.url}
                                target="_blank"
                                rel="noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                className="block truncate text-[12px] font-medium text-ink-800 hover:text-accent"
                                title={p.title || p.url}
                              >
                                {p.title || p.url}
                              </a>
                              <div className="mt-0.5 truncate font-mono text-[10px] text-ink-400">{p.url}</div>
                            </div>
                            {/* 분류 칸 → 콘텐츠 유형 */}
                            <span className="hidden w-24 shrink-0 sm:block">
                              <span
                                className="rounded-md px-1.5 py-0.5 text-[11px] font-medium"
                                style={{ color: formColor(p.form.key, j), background: `${formColor(p.form.key, j)}1f` }}
                              >
                                {p.form.label}
                              </span>
                            </span>
                            {/* 경쟁사 비중 칸 → 주체(우리/경쟁사/중립) */}
                            <span className="hidden w-36 shrink-0 md:block">
                              <span className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium ${subj.className}`}>
                                <span className="h-1.5 w-1.5 rounded-full" style={{ background: subj.dot }} />
                                {subj.label}
                              </span>
                            </span>
                            <span className="w-16 shrink-0 text-right text-[12px] font-semibold tabular-nums text-ink-900">{num(p.count)}건</span>
                          </div>
                        );
                      })}

                      {/* 경쟁사 집중 경고 */}
                      {compPct >= COMP_WARN_PCT ? (
                        <div className="flex items-start gap-2 border-t border-amber-300 bg-amber-50 px-4 py-3 text-[12px] leading-relaxed text-amber-900">
                          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden className="mt-0.5 shrink-0">
                            <path d="M8 1.5l6.5 11.5h-13L8 1.5z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
                            <path d="M8 6.5v3.2M8 11.2v.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                          </svg>
                          <span>
                            <strong className="font-semibold">경쟁사 집중 경고:</strong> {d.domain} 인용 {num(d.count)}건 중{" "}
                            <strong className="font-semibold">{compPct}%</strong>가 경쟁 제품으로 연결됩니다.{" "}
                            {brandName} 공식 스토어 링크가 이 플랫폼에 등록되어 있지 않거나, AI가 인식할 수 있는 제품 정보가 부족할 수 있습니다.
                          </span>
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          );
        })}
        {shown.length === 0 ? (
          <div className="py-8 text-center text-[12px] text-ink-400">
            {subjectFilter
              ? `${subjectFilter === "ours" ? "우리" : subjectFilter}를 다루는 도메인이 없습니다.`
              : "해당 유형의 도메인이 없습니다."}
          </div>
        ) : null}
      </div>

      {fixed ? null : !expanded && rest > 0 ? (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="mt-3 w-full rounded-xl border border-hairline bg-surface-2 py-2.5 text-[12px] font-medium text-ink-600 transition hover:bg-ink-100"
        >
          더보기 (+{num(rest)}개)
        </button>
      ) : expanded && rows.length > INITIAL ? (
        <button
          type="button"
          onClick={() => setExpanded(false)}
          className="mt-3 w-full rounded-xl border border-hairline bg-surface-2 py-2.5 text-[12px] font-medium text-ink-600 transition hover:bg-ink-100"
        >
          접기
        </button>
      ) : null}
    </div>
  );
}
