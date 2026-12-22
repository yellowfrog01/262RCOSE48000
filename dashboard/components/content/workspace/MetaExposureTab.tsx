"use client";

import { CheckCircle2, ChevronRight, CircleDot } from "lucide-react";
import { GeoScorePanel } from "@/components/content/GeoScorePanel";
import type { GeoScoreResult } from "@/lib/content/geo-score";
import type { ContentViewItem } from "@/lib/content/contracts";
import { inputClass } from "./Field";
import { autoContentSlug, lengthBadge } from "./helpers";
import type { EditableContent } from "./types";

export function MetaLengthGauge({
  length,
  min,
  max,
}: {
  length: number;
  min: number;
  max: number;
}) {
  const badge = lengthBadge(length, min, max);
  const inRange = length >= min && length <= max;
  return (
    <div className="mt-1.5 flex items-center gap-2">
      <span className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-ink-100">
        <span
          className={`block h-full rounded-full transition-all ${
            length === 0 ? "bg-ink-200" : inRange ? "bg-teal-500" : "bg-amber-500"
          }`}
          style={{ width: `${Math.min(100, (length / max) * 100)}%` }}
        />
        {/* 권장 시작점 눈금 */}
        <span
          className="absolute inset-y-0 w-px bg-ink-300"
          style={{ left: `${(min / max) * 100}%` }}
        />
      </span>
      <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${badge.tone}`}>
        {length}자 · {badge.label}
      </span>
      <span className="shrink-0 text-[10px] text-ink-400">권장 {min}~{max}자</span>
    </div>
  );
}

/** 필드가 직접 설정됐는지, 다른 값에서 자동 파생 중인지 명시하는 배지. */
export function SourceBadge({ custom, autoLabel }: { custom: boolean; autoLabel: string }) {
  return custom ? (
    <span className="rounded-md bg-teal-50 px-1.5 py-0.5 text-[10px] font-semibold text-teal-700">
      직접 설정
    </span>
  ) : (
    <span className="rounded-md bg-ink-100 px-1.5 py-0.5 text-[10px] font-medium text-ink-500">
      자동 · {autoLabel}
    </span>
  );
}

export function ChecklistRow({ ok, label }: { ok: boolean; label: string }) {
  return (
    <li className="flex items-center gap-2 text-xs">
      {ok ? (
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-teal-600" />
      ) : (
        <CircleDot className="h-3.5 w-3.5 shrink-0 text-ink-300" />
      )}
      <span className={ok ? "text-ink-700" : "text-ink-400"}>{label}</span>
    </li>
  );
}

export const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * 메타·노출 탭 — 검색/AI 노출 문구의 정본 입력과, 그 값이 실제로 어떻게
 * 보이는지(SERP 미리보기 + 함께 묻는 질문 + 체크리스트)를 한 화면에 둔다.
 * GEO 점수는 내부 채점기라 운영자에게만 보인다.
 */
export function MetaExposureTab({
  item,
  draft,
  setDraft,
  canEditDocument,
  canManage,
  brandUrl,
  brandName,
  targetQuestions,
  geoScore,
}: {
  item: ContentViewItem;
  draft: EditableContent;
  setDraft: (value: EditableContent) => void;
  canEditDocument: boolean;
  canManage: boolean;
  brandUrl: string | null;
  brandName: string;
  targetQuestions: string[];
  geoScore: GeoScoreResult | null;
}) {
  const effectiveTitle = draft.meta_title.trim() || draft.title.trim() || item.title;
  const effectiveDescription = draft.meta_description.trim() || draft.summary.trim();
  const slugCustom = draft.slug.trim().length > 0;
  const slugValid = !slugCustom || SLUG_RE.test(draft.slug.trim());
  const slug = slugCustom && slugValid ? draft.slug.trim() : autoContentSlug(item);
  const titleHasBrand = Boolean(brandName) && effectiveTitle.includes(brandName);
  const descriptionHasBrand =
    Boolean(brandName) && effectiveDescription.includes(brandName);

  // 노출 주소: 발행됐으면 실제 URL, 아니면 브랜드 공식 도메인 + 슬러그로 가정.
  let host = "example.com";
  let path = `/${slug}`;
  if (item.published_url) {
    try {
      const url = new URL(item.published_url);
      host = url.host;
      path = url.pathname;
    } catch {
      /* 잘못된 저장값은 가정 주소로 표시 */
    }
  } else if (brandUrl) {
    try {
      host = new URL(brandUrl).host;
    } catch {
      /* brand_url 미설정/오타면 예시 도메인 유지 */
    }
  }

  const checklist = [
    {
      ok: effectiveTitle.length >= 15 && effectiveTitle.length <= 35,
      label: "제목 길이 적정 (15~35자)",
    },
    {
      ok: effectiveDescription.length >= 70 && effectiveDescription.length <= 110,
      label: "설명 길이 적정 (70~110자)",
    },
    { ok: titleHasBrand, label: `제목에 브랜드명(${brandName}) 포함` },
    { ok: descriptionHasBrand, label: "설명에 브랜드명 포함" },
    { ok: slugValid, label: "URL 슬러그 형식 유효" },
    { ok: Boolean(draft.summary.trim()), label: "한 줄 요약(TL;DR) 작성됨" },
    ...(item.status === "published" || item.published_url
      ? [{ ok: Boolean(item.published_url), label: "발행 URL 연결됨" }]
      : []),
  ];
  const checklistDone = checklist.filter((row) => row.ok).length;

  return (
    <div className="pb-2">
      <div className="space-y-5 px-5 pt-5 sm:px-6">
        <div className="grid gap-4">
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-ink-700">
                메타 제목
                <SourceBadge custom={Boolean(draft.meta_title.trim())} autoLabel="제목 사용" />
              </span>
              <span className="text-[10px] text-ink-400">{draft.meta_title.length}/120자</span>
            </div>
            <input
              disabled={!canEditDocument}
              className={inputClass}
              value={draft.meta_title}
              onChange={(event) => setDraft({ ...draft, meta_title: event.target.value })}
              maxLength={120}
              placeholder={draft.title || item.title}
            />
            <MetaLengthGauge length={effectiveTitle.length} min={15} max={35} />
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-ink-700">
                메타 설명
                <SourceBadge
                  custom={Boolean(draft.meta_description.trim())}
                  autoLabel="한 줄 요약 사용"
                />
              </span>
              <span className="text-[10px] text-ink-400">{draft.meta_description.length}/320자</span>
            </div>
            <textarea
              disabled={!canEditDocument}
              className={`${inputClass} min-h-[72px] resize-y py-2.5`}
              value={draft.meta_description}
              onChange={(event) => setDraft({ ...draft, meta_description: event.target.value })}
              maxLength={320}
              placeholder="검색 결과와 AI 인용 스니펫에 쓰일 두세 문장을 적어 주세요."
            />
            <MetaLengthGauge length={effectiveDescription.length} min={70} max={110} />
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-ink-700">
                URL 슬러그
                <SourceBadge custom={slugCustom} autoLabel="자동 생성" />
              </span>
              <span className="text-[10px] text-ink-400">소문자·숫자·하이픈</span>
            </div>
            <input
              disabled={!canEditDocument}
              className={`${inputClass} font-mono text-[13px]`}
              value={draft.slug}
              onChange={(event) => setDraft({ ...draft, slug: event.target.value })}
              maxLength={80}
              placeholder={autoContentSlug(item)}
            />
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px]">
              {slugValid ? (
                <span className="inline-flex items-center gap-1 font-semibold text-teal-700">
                  <CheckCircle2 className="h-3 w-3" /> 유효한 슬러그
                </span>
              ) : (
                <span className="font-semibold text-rose-600">
                  소문자 영문·숫자·하이픈만 사용할 수 있습니다
                </span>
              )}
              <span className="min-w-0 truncate font-mono text-[10px] text-ink-400">
                예시: {host}
                {item.published_url ? path : `/${slug}`}
              </span>
            </div>
          </div>
        </div>

        <div className="rounded-2xl bg-ink-50 p-4">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-ink-400">
            검색 결과 미리보기
          </div>
          <div className="mt-3 rounded-xl bg-white p-4 shadow-sm ring-1 ring-ink-100">
            <div className="flex items-center gap-2.5">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-ink-100 text-[11px] font-semibold uppercase text-ink-500">
                {host.replace(/^www\./, "").charAt(0)}
              </span>
              <span className="min-w-0">
                <span className="block truncate text-[12px] font-medium text-ink-800">
                  {host.replace(/^www\./, "")}
                </span>
                <span className="block truncate text-[11px] text-ink-400">
                  {host}
                  {path}
                </span>
              </span>
            </div>
            <div className="mt-2 line-clamp-2 text-lg leading-snug text-blue-700">
              {effectiveTitle}
            </div>
            <p className="mt-1 line-clamp-2 text-[13px] leading-relaxed text-ink-600">
              {effectiveDescription ||
                "메타 설명과 한 줄 요약이 모두 비어 있습니다. 검색 엔진이 본문에서 임의의 문장을 잘라 보여주게 됩니다."}
            </p>

            {targetQuestions.length > 0 ? (
              <div className="mt-4 border-t border-ink-100 pt-3">
                <div className="text-xs font-semibold text-ink-700">
                  사람들이 함께 묻는 질문
                </div>
                <ul className="mt-1.5 space-y-1">
                  {targetQuestions.slice(0, 4).map((question) => (
                    <li
                      key={question}
                      className="flex items-center gap-1.5 text-[12px] text-ink-600"
                    >
                      <ChevronRight className="h-3 w-3 shrink-0 text-ink-300" />
                      <span className="min-w-0 truncate">{question}</span>
                    </li>
                  ))}
                </ul>
                <p className="mt-1.5 text-[10px] text-ink-400">
                  이 콘텐츠가 타겟한 실제 AI 질문 — 발행되면 이 질문들의 답변
                  변화를 추적합니다.
                </p>
              </div>
            ) : null}
          </div>
          <p className="mt-2.5 text-[11px] text-ink-400">
            이 제목·설명은 검색 결과와 AI 답변의 인용 스니펫에 함께 쓰입니다.
          </p>
        </div>

        <div className="rounded-2xl bg-white p-4 ring-1 ring-ink-100">
          <div className="flex items-center justify-between gap-2">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-ink-400">
              노출 체크리스트
            </div>
            <span
              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold tabular-nums ${
                checklistDone === checklist.length
                  ? "bg-teal-50 text-teal-700"
                  : "bg-ink-100 text-ink-600"
              }`}
            >
              {checklistDone}/{checklist.length} 충족
            </span>
          </div>
          <ul className="mt-2.5 grid gap-1.5 sm:grid-cols-2">
            {checklist.map((row) => (
              <ChecklistRow key={row.label} ok={row.ok} label={row.label} />
            ))}
          </ul>
        </div>
      </div>

      {canManage ? <GeoScorePanel result={geoScore} /> : null}
    </div>
  );
}

/**
 * 고객 검수 액션. 승인은 필수 관문이 아니다 — 48시간 무이견이면 자동 승인되고,
 * 버튼은 "먼저 승인하고 싶을 때" 쓰는 수단이다.
 */
