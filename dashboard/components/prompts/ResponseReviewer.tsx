"use client";

import { useState, type ReactNode } from "react";
import { User, ExternalLink, ShieldAlert, Search } from "lucide-react";
import { FlagControl } from "@/components/prompts/FlagControl";
import {
  runSites,
  runRetrievalSites,
  runBrands,
  runCitationObservability,
  siteSubject,
  type CompetitorDomains,
  type PageSubjectMap,
  type Site,
  type SiteSubjectTag,
} from "@/lib/prompts/sources";
import { EMPTY_AFFILIATION_PROFILE, type AffiliationProfile } from "@/lib/citations/source-affiliation";
import type { PromptRunRow, ReviewFlag } from "@/lib/report/data";
import type { CallTraceCall } from "@/lib/runs/call-trace";
import type { NeutralBrandRow } from "@/types";

// 분류 필드의 Y/N → boolean 정규화 (CSV 값이 문자열로 들어오므로)
function isYes(v?: string | null): boolean {
  return (v ?? "").trim().toUpperCase() === "Y";
}

interface ResponseReviewerProps {
  brand: string;
  runs: PromptRunRow[];
  brandName: string;
  competitorNames: string[];
  flags?: ReviewFlag[];
  // 읽기 전용(고객용) — 분석가용 플래그/검수 컨트롤(FlagControl)을 숨기고 근거만 노출.
  readOnly?: boolean;
  brandRows?: NeutralBrandRow[];
  promptText?: string;
  modelName?: string;
  // 회차 선택과 연동되는 팬아웃(AI 검색어) 데이터. undefined 면 패널 자체를 렌더하지 않는다.
  traceCalls?: CallTraceCall[];
  // 출처 주체 판정 프로필 — /sources 탭과 동일한 정본(loadAffiliationProfile) 사용.
  affiliationProfile?: AffiliationProfile;
  // 등록 경쟁사 도메인 — 경쟁사 태그의 이름 툴팁용.
  competitorDomains?: CompetitorDomains[];
  // 제3자 URL 의 콘텐츠 분류(citation_pages.json, LLM) — 블로그·기사 주체 태그용.
  pageSubjects?: PageSubjectMap;
}

export function ResponseReviewer({
  brand,
  runs,
  brandName,
  competitorNames,
  flags = [],
  readOnly = false,
  brandRows = [],
  promptText = "",
  modelName = "",
  traceCalls,
  affiliationProfile = EMPTY_AFFILIATION_PROFILE,
  competitorDomains = [],
  pageSubjects = {},
}: ResponseReviewerProps) {
  const [activeRunIndex, setActiveRunIndex] = useState(0);

  if (!runs || runs.length === 0) {
    return (
      <div className="rounded-2xl border border-hairline bg-ink-50 p-6 dark:bg-ink-900/60">
        <p className="text-sm text-ink-500 dark:text-ink-400">
          이 프롬프트의 응답 데이터가 없습니다.
        </p>
      </div>
    );
  }

  // 의심 신호 카운트 — 헤더에 노출
  const flagCounts = {
    insufficientInfo: runs.filter((r) => isYes(r.parsed?.insufficient_info)).length,
    clarification: runs.filter((r) => isYes(r.parsed?.clarification_request)).length,
    offTopic: runs.filter((r) => isYes(r.parsed?.off_topic)).length,
    evasion: runs.filter((r) => isYes(r.parsed?.evasion)).length,
  };
  const totalFlags =
    flagCounts.insufficientInfo + flagCounts.clarification + flagCounts.offTopic + flagCounts.evasion;

  const activeRun = runs[activeRunIndex] ?? runs[0];
  const activeFlag = flags.find((f) => f.run_number === activeRun.run_number);
  const activeText = activeRun.raw?.response ?? "";
  
  // 현재 회차의 브랜드 및 인용 사이트 추출 (provider 공식 인용만)
  const activeBrands = runBrands(activeRun, brandRows);
  const activeSources = runSites(activeRun);
  const citationStatus = runCitationObservability(activeRun);
  // 관측 검색 후보 (search_result stage) — 최종 인용과 섞지 않는다.
  const activeRetrieval = runRetrievalSites(activeRun);
  const retrievalStatus = activeRun.raw?.retrieval_observation_status ?? "legacy_unknown";

  // 통합 출처 목록 — 최종 인용을 상단에, 인용까지 못 간 검색 후보를 그 아래에.
  // 같은 도메인이 양쪽에 있으면 최종 인용 쪽만 남긴다 (중복 제거).
  const citedLabels = new Set(activeSources.map((s) => s.label));
  const unifiedSources = [
    ...activeSources.map((s) => ({ site: s, cited: true })),
    ...activeRetrieval
      .filter((s) => !citedLabels.has(s.label))
      .map((s) => ({ site: s, cited: false })),
  ];

  // 현재 회차의 팬아웃 — 호출 추적과 동일 (engine, run_number) 매칭.
  const traceEngine = activeRun.raw?.engine || activeRun.parsed?.engine || "";
  const activeTraceCall = traceCalls
    ? traceCalls.find((c) => c.engine === traceEngine && c.runNumber === activeRun.run_number) ??
      (traceEngine ? null : traceCalls.find((c) => c.runNumber === activeRun.run_number) ?? null)
    : null;
  const fanoutQueries = activeTraceCall
    ? Array.from(
        new Set(
          activeTraceCall.fanout
            .map((row) => row.raw_query.trim())
            .filter(Boolean),
        ),
      )
    : [];

  // 본문 하이라이트 용어 사전 — Brands 패널과 동일하게 brandRows의 alias까지 포함.
  // 정식 명칭만 쓰면 등록된 표기 변형(별칭)이 하이라이트되지 않는다.
  const ourTerms = new Set<string>();
  const competitorTerms = new Set<string>();
  for (const row of brandRows) {
    const names = [row.brand, ...(row.aliases ?? [])]
      .map((t) => t.trim())
      .filter((t) => t.length >= 2);
    if (row.is_ours) names.forEach((n) => ourTerms.add(n));
    else if (row.is_known_competitor) names.forEach((n) => competitorTerms.add(n));
  }
  if (brandName.trim().length >= 2) ourTerms.add(brandName.trim());
  for (const c of competitorNames) {
    if (c.trim().length >= 2) competitorTerms.add(c.trim());
  }
  // 같은 표기가 양쪽에 등록돼 있으면 자사 우선
  for (const t of ourTerms) competitorTerms.delete(t);

  const p = activeRun.parsed;
  const verdicts = p
    ? [
        { label: "언급", value: isYes(p.mention_brand) },
        { label: "추천", value: isYes(p.our_brand_recommended) },
        { label: "Top1", value: isYes(p.our_brand_top1) },
        { label: "Top3", value: isYes(p.our_brand_top3) },
      ]
    : [];

  const flagsList = p
    ? [
        { code: "정보부족", on: isYes(p.insufficient_info) },
        { code: "되묻기", on: isYes(p.clarification_request) },
        { code: "Off-topic", on: isYes(p.off_topic) },
        { code: "회피", on: isYes(p.evasion) },
      ]
    : [];

  const sentiment = p?.sentiment_to_brand;

  // 자동 분류 패널 — 유형별로 해당 지표만. 무관 지표를 "-"로 채우면
  // 미측정처럼 읽히고, 미분류("")를 중립처럼 보여주면 판정을 위조하게 된다.
  const verdictCells = (() => {
    if (!p) return [];
    const mention = {
      label: "언급",
      value: isYes(p.mention_brand) ? "✓" : "✗",
      ok: isYes(p.mention_brand),
    };
    const recommended = {
      label: "추천",
      value: isYes(p.our_brand_recommended) ? "✓" : "✗",
      ok: isYes(p.our_brand_recommended),
    };
    switch (p.category_code) {
      case "BRAND_ONLY": {
        const s = p.sentiment_to_brand;
        return [
          {
            label: "소개 논조",
            value:
              s === "positive" ? "긍정"
              : s === "negative" ? "부정"
              : s === "neutral" ? "중립"
              : s === "absent" ? "미언급"
              : "-",
            ok: s === "positive",
          },
          mention,
          {
            label: "정보량",
            value: isYes(p.insufficient_info) ? "부족" : "충분",
            ok: !isYes(p.insufficient_info),
          },
        ];
      }
      case "H2H": {
        const w = p.win_loss_draw;
        return [
          {
            label: "판정",
            value: w === "win" ? "승" : w === "loss" ? "패" : w === "draw" ? "무승부" : "-",
            ok: w === "win",
          },
          mention,
          {
            label: "상대 언급",
            value: isYes(p.target_competitor_mentioned) ? "✓" : "✗",
            ok: false,
          },
        ];
      }
      case "COMP_ONLY": {
        const o = p.surfacing_outcome;
        return [
          {
            label: "대안 노출",
            value:
              o === "surfaced" ? "노출"
              : o === "co_mentioned" ? "공동 언급"
              : o === "not_surfaced" ? "미노출"
              : "-",
            ok: o === "surfaced",
          },
          recommended,
          {
            label: "상대 언급",
            value: isYes(p.target_competitor_mentioned) ? "✓" : "✗",
            ok: false,
          },
        ];
      }
      case "NEUTRAL":
        return [
          mention,
          {
            label: "순위",
            value: p.our_brand_rank != null ? `#${p.our_brand_rank}` : "-",
            ok: p.our_brand_rank != null && p.our_brand_rank <= 3,
          },
          {
            label: "Top3",
            value: isYes(p.our_brand_top3) ? "✓" : "✗",
            ok: isYes(p.our_brand_top3),
          },
          recommended,
        ];
      default:
        return [mention, recommended, {
          label: "Top3",
          value: isYes(p.our_brand_top3) ? "✓" : "✗",
          ok: isYes(p.our_brand_top3),
        }];
    }
  })();

  return (
    <div className="space-y-6">
      {/* 1. 가장 상단에 Run 1, 2 선택기 (길게 전체 폭으로) */}
      <div className="flex flex-wrap items-center justify-between pb-3">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-ink-400">회차 선택</span>
          <div className="flex bg-ink-100 dark:bg-ink-900/60 p-1 rounded-lg">
            {runs.map((r, idx) => {
              const isActive = idx === activeRunIndex;
              const rSentiment = r.parsed?.sentiment_to_brand;
              const sentimentColor =
                rSentiment === "positive"
                  ? "bg-emerald-500"
                  : rSentiment === "negative"
                  ? "bg-rose-500"
                  : "bg-zinc-400";

              const runLabel = r.engine ? `${r.engine} R${r.run_number}` : `Run ${r.run_number}`;
              return (
                <button
                  key={r.key || `${r.engine}-${r.run_number}-${idx}`}
                  onClick={() => setActiveRunIndex(idx)}
                  className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md transition-all ${
                    isActive
                      ? "bg-surface text-ink-900 shadow-sm dark:bg-zinc-800 dark:text-ink-50"
                      : "text-ink-500 hover:text-ink-900 hover:bg-ink-200/50 dark:text-ink-400 dark:hover:text-ink-100"
                  }`}
                >
                  <span>{runLabel}</span>
                  <span className={`w-1.5 h-1.5 rounded-full ${sentimentColor}`} />
                </button>
              );
            })}
          </div>
        </div>
        {/* 의심 신호 요약 */}
        {!readOnly && totalFlags > 0 && (
          <span className="text-xs text-amber-600 dark:text-amber-400 font-medium">
            ⚠️ 총 {totalFlags}건의 의심 신호 감지됨
          </span>
        )}
      </div>

      {/* 2. 메인 컨텐츠 영역 (2컬럼 높이 동기화) */}
      <div className="flex flex-col lg:flex-row gap-6 items-start">
        
        {/* 왼쪽 컬럼: 대화형 인터페이스 (Left Column: Chat Flow) */}
        <div className="flex-1 min-w-0 w-full h-[550px] flex flex-col rounded-2xl bg-white dark:bg-zinc-800 overflow-hidden">
          
          {/* 사용자 질문 말풍선 — sticky 고정 */}
          <div className="sticky top-0 z-10 shrink-0 bg-white/90 dark:bg-zinc-800/95 backdrop-blur-sm">
            <div className="flex items-start justify-end gap-3 px-4 py-3">
              <div className="flex-1 flex justify-end">
                <div className="max-w-[90%] rounded-2xl rounded-tr-none bg-ink-800 dark:bg-zinc-800 px-4 py-2.5 text-[13px] leading-relaxed text-ink-50 shadow-sm text-left">
                  {promptText}
                </div>
              </div>
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-ink-200 text-ink-700 dark:bg-zinc-700 dark:text-ink-300">
                <User size={15} />
              </div>
            </div>
          </div>

          {/* AI 헤더 (모델명 + 시간 + 플래그) — sticky */}
          <div className="shrink-0 flex items-center justify-between px-4 py-2.5">
            <div className="flex items-center gap-2.5">
              <div className="flex h-6 w-6 items-center justify-center rounded-md bg-white shadow-sm border border-ink-100 select-none shrink-0">
                <span className="text-[10px] font-black text-[#4285F4]">G</span>
              </div>
              <span className="text-xs font-bold text-ink-900 dark:text-ink-50">
                {modelName || "Google AI Mode"}
              </span>
            </div>
            
            <div className="flex items-center gap-3 shrink-0">
              <span className="text-[11px] text-ink-400 dark:text-zinc-400 font-medium">15시간 전</span>
              {!readOnly && p?.prompt_id && (
                <div className="scale-90 transform origin-right shrink-0">
                  <FlagControl
                    brand={brand}
                    promptId={p.prompt_id}
                    runNumber={activeRun.run_number}
                    initialFlagged={activeFlag?.flagged ?? false}
                    initialNote={activeFlag?.note ?? ""}
                  />
                </div>
              )}
            </div>
          </div>

          {/* 답변 본문 (스크롤, 전체 보기 없이 항상 전문 표시) */}
          <div className="flex-1 overflow-y-auto px-4 py-4">
            {activeText ? (
              <ResponseBody
                text={activeText}
                ourTerms={[...ourTerms]}
                competitorTerms={[...competitorTerms]}
              />
            ) : (
              <p className="text-xs text-ink-400 dark:text-ink-500">응답 본문 없음</p>
            )}
          </div>

          {/* 의심 신호 경고 문구 */}
          {!readOnly && flagsList.some((f) => f.on) && (
            <div className="bg-amber-500/5 px-4 py-2 flex flex-wrap gap-1.5 items-center shrink-0">
              <ShieldAlert size={12} className="text-amber-600 mr-1" />
              <span className="text-[10px] font-semibold text-amber-700 dark:text-amber-400 mr-1">분류기 경고</span>
              {flagsList
                .filter((f) => f.on)
                .map((f) => (
                  <span
                    key={f.code}
                    className="rounded-md bg-amber-100 dark:bg-amber-900/40 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-200"
                  >
                    {f.code}
                  </span>
                ))}
            </div>
          )}
        </div>

        {/* 오른쪽 컬럼: 메타정보 및 자동분류 (Right Column: Metadata & Classification) */}
        <div className="w-full lg:w-80 shrink-0 h-[550px] flex flex-col gap-4">
          
          {/* 자동 분류 결과 (AUTOMATIC VERDICT) — 컴팩트 */}
          <div className="shrink-0 bg-white dark:bg-zinc-800 rounded-2xl px-3 py-2.5">
            <h4 className="text-[10px] font-bold uppercase tracking-wider text-ink-400 mb-2">자동 분류</h4>
            <div className={`grid gap-1.5 ${verdictCells.length === 4 ? "grid-cols-4" : "grid-cols-3"}`}>
              {verdictCells.map((item) => (
                <div key={item.label} className="bg-ink-50/50 dark:bg-zinc-800/40 rounded-lg px-2 py-1.5 text-center">
                  <div className="text-[8px] text-ink-400 font-medium leading-none mb-0.5">{item.label}</div>
                  <div className={`text-[11px] font-bold leading-none ${
                    item.ok ? "text-teal-600 dark:text-teal-400" : "text-ink-400 dark:text-zinc-500"
                  }`}>{item.value}</div>
                </div>
              ))}
            </div>
          </div>

          {/* 언급된 브랜드 (BRANDS) - 남은 높이 반 */}
          <div className="flex-1 min-h-0 flex flex-col bg-white dark:bg-zinc-800 rounded-2xl p-4 overflow-hidden">
            <h4 className="text-[11px] font-bold uppercase tracking-wider text-ink-400 mb-3 flex items-center justify-between shrink-0">
              <span>Brands</span>
              <span className="text-[10px] font-semibold bg-ink-100 dark:bg-ink-800 text-ink-600 dark:text-ink-400 px-1.5 py-0.5 rounded">
                {activeBrands.length}
              </span>
            </h4>
            
            <div className="flex-1 overflow-y-auto space-y-2 pr-1">
              {activeBrands.length > 0 ? (
                activeBrands.map((b) => {
                  const initial = b.name.slice(0, 1).toUpperCase();
                  const isOurs = b.kind === "ours";
                  const isComp = b.kind === "competitor";
                  
                  const avatarBg = isOurs
                    ? "bg-teal-500 text-white"
                    : isComp
                    ? "bg-amber-500 text-white"
                    : "bg-zinc-500 text-white";

                  return (
                    <div key={b.name} className="flex items-center gap-3 py-1">
                      <div className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md font-bold text-[11px] uppercase ${avatarBg}`}>
                        {initial}
                      </div>
                      <div className="flex-1 min-w-0 flex items-center justify-between">
                        <span className={`text-[13px] font-medium truncate ${
                          isOurs ? "text-teal-700 dark:text-teal-400 font-semibold" : "text-ink-900 dark:text-ink-50"
                        }`}>
                          {b.name}
                        </span>
                        <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${
                          isOurs
                            ? "bg-teal-500/10 text-teal-700 dark:text-teal-400"
                            : isComp
                            ? "bg-amber-500/10 text-amber-700 dark:text-amber-400"
                            : "bg-ink-100 text-ink-500 dark:bg-ink-800"
                        }`}>
                          {isOurs ? "자사" : isComp ? "경쟁사" : "기타"}
                        </span>
                      </div>
                    </div>
                  );
                })
              ) : (
                <p className="text-xs text-ink-400 dark:text-ink-500 py-2">감지된 브랜드가 없습니다.</p>
              )}
            </div>
          </div>

          {/* AI 검색어 (팬아웃) — AI가 이 질문에서 실제로 던진 검색어 */}
          {traceCalls !== undefined ? (
            <div className="flex-1 min-h-0 flex flex-col bg-white dark:bg-zinc-800 rounded-2xl p-4 overflow-hidden">
              <h4 className="text-[11px] font-bold uppercase tracking-wider text-ink-400 mb-3 flex items-center justify-between shrink-0">
                <span className="flex items-center gap-1.5">
                  <Search size={11} className="text-ink-400" />
                  AI 검색어
                </span>
                {fanoutQueries.length > 0 ? (
                  <span className="text-[10px] font-semibold bg-ink-100 dark:bg-ink-800 text-ink-600 dark:text-ink-400 px-1.5 py-0.5 rounded">
                    {fanoutQueries.length}
                  </span>
                ) : null}
              </h4>
              <div className="flex-1 overflow-y-auto pr-1">
                {fanoutQueries.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {fanoutQueries.map((q) => (
                      <span
                        key={q}
                        className="rounded-lg bg-ink-50 dark:bg-zinc-800/60 px-2 py-1 text-[11px] font-medium text-ink-700 dark:text-ink-300"
                      >
                        {q}
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-ink-400 dark:text-ink-500 py-1">
                    {activeTraceCall
                      ? activeTraceCall.fanoutObservationStatus === "not_applicable"
                        ? "이 응답에는 검색 단계가 없습니다."
                        : "이 엔진은 검색 과정을 공개하지 않아 관측할 수 없습니다."
                      : "이 회차의 검색 관측 기록이 없습니다."}
                  </p>
                )}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* 인용 출처 — 전체 폭. 최종 인용(답변이 실제로 인용)과 관측 검색 후보를 분리 표기. */}
      <div className="rounded-2xl bg-white dark:bg-zinc-800 p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-[13px] font-bold text-ink-900 dark:text-ink-50">인용 출처</h4>
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <OwnedStateChip
              label="검색 후보"
              text={
                p?.owned_retrieved_state === "observed" ? "자사 노출"
                : p?.owned_retrieved_state === "not_observed_in_exposed_results" ? "자사 없음"
                : "판단 불가"
              }
              ok={p?.owned_retrieved_state === "observed"}
            />
            <span className="text-ink-300">→</span>
            <OwnedStateChip
              label="최종 인용"
              text={
                p?.owned_cited_state === "observed" ? "자사 출처 인용됨"
                : p?.owned_cited_state === "not_observed" ? "자사 출처 없음"
                : "판단 불가"
              }
              ok={p?.owned_cited_state === "observed"}
            />
          </div>
        </div>
        {/* 범례 — 색 구분의 의미 */}
        <div className="mb-2 flex items-center gap-4 text-[11px] text-ink-500 dark:text-ink-400">
          <span className="flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-teal-500" />
            최종 인용 {activeSources.length} · 답변이 실제로 인용
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-ink-300 dark:bg-ink-600" />
            검색 후보 {unifiedSources.length - activeSources.length} · 검색에만 노출, 인용 안 됨
          </span>
        </div>
        <div className="space-y-0.5">
          {unifiedSources.length > 0 ? (
            unifiedSources.map(({ site, cited }, idx) => (
              <SourceLink
                key={`${cited ? "c" : "r"}-${idx}`}
                site={site}
                cited={cited}
                subject={siteSubject(site.url, affiliationProfile, competitorDomains, pageSubjects)}
              />
            ))
          ) : citationStatus === "unavailable" ? (
            <p className="text-xs text-ink-400 dark:text-ink-500 py-1.5">
              이 응답에는 인용 기록이 없습니다 — 인용을 안 한 게 아니라, 플랫폼이 인용 정보를
              제공하지 않았거나 기록 전 수집된 데이터입니다.
            </p>
          ) : (
            <p className="text-xs text-ink-400 dark:text-ink-500 py-1.5">관측된 공식 인용이 0개입니다.</p>
          )}
          {/* 최종 인용은 있는데 검색 후보 관측이 없는 엔진은 그 사실을 밝힌다 */}
          {unifiedSources.length > 0 &&
          activeRetrieval.length === 0 &&
          retrievalStatus !== "observed" ? (
            <p className="pt-1.5 text-[10px] text-ink-400 dark:text-ink-500">
              {retrievalStatus === "not_applicable"
                ? "이 응답에는 검색 단계가 없습니다."
                : "이 엔진은 검색 후보를 공개하지 않아 최종 인용만 표시됩니다."}
            </p>
          ) : null}
        </div>
      </div>

    </div>
  );
}

// 인용 섹션의 자사 도달 상태 칩 — 미측정("판단 불가")을 값처럼 색칠하지 않는다.
function OwnedStateChip({ label, text, ok }: { label: string; text: string; ok: boolean }) {
  return (
    <span
      className={`rounded-full px-2.5 py-1 font-medium ${
        ok
          ? "bg-teal-500/10 text-teal-700 dark:text-teal-400"
          : "bg-ink-100 text-ink-500 dark:bg-ink-800 dark:text-ink-400"
      }`}
    >
      <span className="mr-1 text-ink-400 dark:text-ink-500">{label}</span>
      {text}
    </span>
  );
}

// 통합 출처 한 줄 — 앞 점 색으로 최종 인용/검색 후보를 구분하고,
// 오른쪽에 Brands 패널과 같은 자사/경쟁사 태그를 단다 (기타는 생략).
function SourceLink({
  site,
  cited,
  subject,
}: {
  site: Site;
  cited: boolean;
  subject: SiteSubjectTag;
}) {
  const urlObj = (() => {
    try {
      const u = new URL(site.url);
      return { domain: u.hostname.replace(/^www\./, ""), path: u.pathname + u.search };
    } catch {
      return { domain: site.label, path: "" };
    }
  })();
  return (
    <a
      href={site.url}
      target="_blank"
      rel="noreferrer"
      title={site.title}
      className="flex items-center gap-3 group py-1.5 px-2 hover:bg-ink-100/40 dark:hover:bg-ink-800/40 rounded-xl transition-all"
    >
      <span
        className={`h-2 w-2 shrink-0 rounded-full ${
          cited ? "bg-teal-500" : "bg-ink-300 dark:bg-ink-600"
        }`}
      />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5">
          <span
            className={`text-[12px] truncate transition-colors group-hover:text-accent ${
              cited
                ? "font-bold text-ink-900 dark:text-ink-50"
                : "font-medium text-ink-500 dark:text-ink-400"
            }`}
          >
            {urlObj.domain}
          </span>
        </div>
        {urlObj.path && urlObj.path !== "/" ? (
          <div className="text-[10px] text-ink-400 truncate" title={urlObj.path}>
            {urlObj.path}
          </div>
        ) : null}
      </div>
      {subject.kind === "ours" ? (
        <span
          className="shrink-0 rounded bg-teal-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-teal-700 dark:text-teal-400"
          title={subject.inferred ? "자사를 다룬 콘텐츠 (분류기 판정)" : "자사 공식 사이트"}
        >
          자사
        </span>
      ) : subject.kind === "competitor" ? (
        <span
          className="shrink-0 rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-400"
          title={
            subject.inferred
              ? `${subject.name ?? "경쟁사"}를 다룬 콘텐츠 (분류기 판정)`
              : subject.name
          }
        >
          경쟁사
        </span>
      ) : null}
      <ExternalLink size={12} className="shrink-0 text-ink-300 group-hover:text-accent transition-colors self-center" />
    </a>
  );
}

// AI 응답 원문 정리 — 인용 링크·마커를 걷어낸다.
// 인용 URL은 우측 Sources 패널에서 이미 보여주므로 본문에서는 제거해 가독성을 확보한다.
function cleanResponseText(text: string): string {
  let s = text;
  // OpenAI식 괄호 인용: ([domain](url)) / ([a](u), [b](u)) → 통째로 제거
  s = s.replace(/\(\s*\[[^\]]*\]\([^)]*\)(\s*[,;·]\s*\[[^\]]*\]\([^)]*\))*\s*\)/g, "");
  // 괄호 안 생 URL: (https://…) → 제거
  s = s.replace(/\(\s*https?:\/\/[^)\s]+\s*\)/g, "");
  // 남은 마크다운 링크 [label](url) → label 만
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  // OpenAI 인용 마커 【…】 제거
  s = s.replace(/【[^】]*】/g, "");
  // 링크 제거 후 문장부호 앞에 남는 공백 정리
  s = s.replace(/[ \t]+([.,)。])/g, "$1");
  return s;
}

// 응답 본문 — 마크다운(헤딩·불릿·볼드)을 렌더하고 우리 브랜드/경쟁사명을 강조 (수동 검증 가독성).
// 용어 목록은 alias 포함 (호출부에서 brandRows 로 구성). 대소문자 무시 매칭.
function ResponseBody({
  text,
  ourTerms,
  competitorTerms,
}: {
  text: string;
  ourTerms: string[];
  competitorTerms: string[];
}) {
  // 긴 표기를 먼저 매칭 (예: "예시병원" 가 "예시병원" 보다 우선)
  const allTerms = [...ourTerms, ...competitorTerms]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const ourSet = new Set(ourTerms.map((t) => t.toLowerCase()));
  const competitorSet = new Set(competitorTerms.map((t) => t.toLowerCase()));

  const highlight = (s: string, keyPrefix: string) => {
    if (!s) return [<span key={`${keyPrefix}-0`} />];
    if (allTerms.length === 0) return [<span key={`${keyPrefix}-0`}>{s}</span>];
    const escaped = (v: string) =>
      v.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&");
    const re = new RegExp("(" + allTerms.map(escaped).join("|") + ")", "gi");
    const parts = s.split(re);
    return parts.map((part, i) => {
      const key = part.toLowerCase();
      if (ourSet.has(key)) {
        return (
          <mark
            key={`${keyPrefix}-${i}`}
            className="rounded bg-rose-100 px-0.5 font-medium text-rose-800 dark:bg-rose-900/40 dark:text-rose-200"
          >
            {part}
          </mark>
        );
      }
      if (competitorSet.has(key)) {
        return (
          <mark
            key={`${keyPrefix}-${i}`}
            className="rounded bg-amber-100 px-0.5 font-medium text-amber-900 dark:bg-amber-900/40 dark:text-amber-200"
          >
            {part}
          </mark>
        );
      }
      return <span key={`${keyPrefix}-${i}`}>{part}</span>;
    });
  };

  // **볼드** 를 <strong> 으로 바꾸고 각 조각에 브랜드 하이라이트 적용
  const renderInline = (s: string, keyPrefix: string) => {
    const parts = s.split(/\*\*([^*]+)\*\*/g);
    return parts.map((part, i) =>
      i % 2 === 1 ? (
        <strong key={`${keyPrefix}-b${i}`} className="font-semibold text-ink-900 dark:text-ink-50">
          {highlight(part, `${keyPrefix}-b${i}`)}
        </strong>
      ) : (
        <span key={`${keyPrefix}-t${i}`}>{highlight(part, `${keyPrefix}-t${i}`)}</span>
      )
    );
  };

  const lines = cleanResponseText(text).split("\n");
  const blocks: ReactNode[] = [];
  lines.forEach((line, i) => {
    const heading = line.match(/^#{1,4}\s+(.*)$/);
    if (heading) {
      blocks.push(
        <p key={i} className="mt-4 mb-1.5 first:mt-0 text-[13.5px] font-bold text-ink-900 dark:text-ink-50">
          {renderInline(heading[1], `h${i}`)}
        </p>
      );
      return;
    }
    const bullet = line.match(/^\s*[*+-]\s+(.*)$/);
    if (bullet) {
      blocks.push(
        <div key={i} className="flex gap-2 pl-1.5 my-0.5">
          <span className="shrink-0 select-none text-ink-300 dark:text-ink-600">•</span>
          <span className="min-w-0">{renderInline(bullet[1], `l${i}`)}</span>
        </div>
      );
      return;
    }
    if (line.trim() === "") return; // 빈 줄은 블록 간격으로 대체
    blocks.push(
      <p key={i} className="my-1.5">
        {renderInline(line, `p${i}`)}
      </p>
    );
  });

  return (
    <div className="text-sm leading-relaxed text-ink-800 dark:text-ink-100">
      {blocks}
    </div>
  );
}
