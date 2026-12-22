"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, useRef, useEffect } from "react";
import { ChevronsUpDown } from "lucide-react";
import { SnapshotPicker } from "@/components/header/SnapshotPicker";
import { PlatformDropdown } from "@/components/header/PlatformDropdown";
import type { Snapshot } from "@/lib/report/history";

interface TopbarProps {
  brand: string;
  brandName: string;
  brands: string[];
  history: Snapshot[];
  currentSnapshot: string | null;
  availableEngines: string[];
  isAdmin: boolean;
  /** 온보딩 셸: 사이드바 메뉴가 "정보 확인"이다 */
  onboarding?: boolean;
}

// 경로 → 페이지 타이틀 (사이드바 nav 와 1:1)
function titleFor(pathname: string, base: string, isAdmin: boolean, onboarding: boolean): { title: string; sub: string } {
  if (pathname.startsWith(`${base}/onboarding/confirm`)) return { title: "운영자 확정", sub: "고객 답변 검토와 측정 설계 번역" };
  if (pathname.startsWith(`${base}/onboarding`)) return { title: onboarding ? "정보 확인" : "병원 정보", sub: "사전 조사 결과 확인" };
  if (pathname.startsWith(`${base}/diagnosis`)) return { title: "AI 진단", sub: "4가지 질문 유형별 성과 — 유형마다 척도가 다릅니다" };
  if (pathname.startsWith(`${base}/site-audit`)) return { title: "홈페이지 수정", sub: "웹사이트 기술 인프라와 블로그 콘텐츠 상태 점검" };
  if (pathname.startsWith(`${base}/prompts`)) return { title: "질문", sub: "수집한 전체 질문과 유형별 분류" };
  if (pathname.startsWith(`${base}/sources`)) return { title: "인용 출처", sub: "AI가 답할 때 참고한 외부 자료" };
  if (pathname.startsWith(`${base}/brands`)) return { title: "브랜드", sub: "추적 중인 자사 명칭과 경쟁사" };
  if (pathname.startsWith(`${base}/fact-watch`)) return { title: "AI 오답 감시", sub: "AI 답변 속 병원 정보와 병원 기준 대조 (운영자 전용)" };
  if (pathname.startsWith(`${base}/review`)) return { title: "응답 검토", sub: "원본 응답·분류 결과 spot-check" };
  if (pathname.startsWith(`${base}/content-opportunities`)) return { title: "콘텐츠 기회", sub: "질문 의도·팬아웃·출처 coverage 기반 기회 분석 (분석가 전용)" };
  if (pathname === `${base}/content` || pathname.startsWith(`${base}/content/`)) {
    return { title: "콘텐츠", sub: "작성된 초안과 발행 진행 상태를 관리합니다" };
  }
  if (pathname.startsWith(`${base}/trace`)) return { title: "호출 추적", sub: "질문·팬아웃·출처·outcome 관측 경로 (분석가 전용)" };
  if (pathname.startsWith(`${base}/method`)) return { title: "분석 방법", sub: "분류기 모델·시스템 프롬프트·알려진 편향" };
  if (pathname.startsWith(`${base}/run`)) return { title: "감사 재실행", sub: "N건 제한 재실행 (운영 도구)" };
  return { title: isAdmin ? "개요" : "홈", sub: "브랜드 AI 검색 가시성 — 4유형 진단 요약" };
}

/** 플랫폼·회차 선택이 뜻이 있는 화면인지. 병원 화면은 월 단위 합산이라 전문가 화면에서만 쓴다. */
function showsAuditFilters(pathname: string, base: string, isAdmin: boolean): boolean {
  return isAdmin || pathname.startsWith(`${base}/prompts`) || pathname.startsWith(`${base}/sources`);
}

export function Topbar({
  brand,
  brandName,
  brands,
  history,
  currentSnapshot,
  availableEngines,
  isAdmin,
  onboarding = false,
}: TopbarProps) {
  const pathname = usePathname() || "";
  const base = `/${brand}`;
  const { title } = titleFor(pathname, base, isAdmin, onboarding);
  const filters = showsAuditFilters(pathname, base, isAdmin);

  return (
    <header className="no-print sticky top-0 z-30 flex h-[64px] shrink-0 items-center gap-3 bg-[#f3f3f5] px-4 dark:bg-zinc-850 sm:pl-9 sm:pr-6">
      <div className="min-w-0">
        <h1 className="truncate text-[18px] font-bold tracking-tight text-ink-900">{title}</h1>
      </div>

      <div className="ml-auto flex items-center gap-2">
        {!filters || currentSnapshot || availableEngines.length === 0 ? null : (
          <PlatformDropdown brand={brand} availableEngines={availableEngines} />
        )}
        {brands.length > 1 ? (
          <BrandSelector brand={brand} brandName={brandName} brands={brands} />
        ) : null}
        {filters && history.length > 0 ? (
          <SnapshotPicker brand={brand} history={history} current={currentSnapshot} />
        ) : null}
      </div>
    </header>
  );
}

function BrandSelector({
  brand,
  brandName,
  brands,
}: {
  brand: string;
  brandName: string;
  brands: string[];
}) {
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

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="inline-flex h-[32px] items-center gap-2 rounded-lg bg-surface px-3 text-[13px] font-medium text-ink-800 transition hover:bg-ink-100 dark:bg-zinc-800 dark:text-ink-100"
      >
        <span className="flex h-4 w-4 items-center justify-center rounded bg-accent text-[9px] font-bold text-white">
          {(brandName || brand).slice(0, 1)}
        </span>
        <span className="max-w-[140px] truncate">{brandName || brand}</span>
        <ChevronsUpDown className="h-3.5 w-3.5 text-ink-400" strokeWidth={2} />
      </button>
      {open ? (
        <div className="absolute right-0 top-full z-40 mt-1 max-h-80 min-w-[200px] overflow-y-auto rounded-xl border border-hairline bg-surface p-1.5 shadow-xl">
          {brands.map((b) => (
            <Link
              key={b}
              href={`/${b}`}
              onClick={() => setOpen(false)}
              className={`flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] transition ${
                b === brand ? "bg-accent-soft font-semibold text-accent" : "text-ink-700 hover:bg-ink-100"
              }`}
            >
              <span className="flex h-5 w-5 items-center justify-center rounded-md bg-ink-200 text-[10px] font-bold text-ink-700">
                {b.slice(0, 1).toUpperCase()}
              </span>
              <span className="truncate font-mono text-[12px]">{b}</span>
            </Link>
          ))}
        </div>
      ) : null}
    </div>
  );
}
