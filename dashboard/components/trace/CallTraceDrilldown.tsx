"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ExternalLink, Search } from "lucide-react";
import { Card } from "@/components/primitives/Card";
import type { CallTraceCall, CallTraceData } from "@/lib/runs/call-trace";
import { engineLabel as registryEngineLabel } from "@/lib/engines";
import type { CitationByCall, ParsedRun } from "@/types";

const CATEGORY_LABELS: Record<string, string> = {
  NEUTRAL: "중립 질문",
  BRAND_ONLY: "브랜드 지명 질문",
  COMP_ONLY: "경쟁사 대안 질문",
  H2H: "직접 비교 질문",
};

const SOURCE_STAGE_LABELS: Record<string, string> = {
  inline_citation: "최종 citation · inline",
  provider_reference: "최종 citation · provider reference",
  grounding_chunk: "최종 citation · grounding",
  search_result: "검색 결과 · 최종 citation 아님",
  legacy_unknown: "레거시 출처 · stage 미분리",
  final_citation_none: "관측된 최종 citation 0개",
};

function text(value: unknown, fallback = "—"): string {
  const normalized = String(value ?? "").trim();
  return normalized || fallback;
}

function isYes(value: string | undefined): boolean {
  return ["y", "yes", "true", "1"].includes(String(value ?? "").trim().toLowerCase());
}

function engineLabel(engine: string): string {
  return registryEngineLabel(engine, text(engine, "엔진 미기록"));
}

function statusLabel(status: string): string {
  switch (status) {
    case "observed":
      return "관측됨";
    case "not_observed":
    case "not_observed_in_exposed_results":
      return "관측된 0";
    case "provider_hidden":
    case "unknown":
      return "관측 불가";
    case "not_applicable":
      return "해당 없음";
    case "legacy_unknown":
      return "레거시·미분리";
    default:
      return status || "상태 미기록";
  }
}

function statusTone(status: string): string {
  if (status === "observed") {
    return "bg-teal-50 text-teal-800 dark:bg-teal-900/20 dark:text-teal-200";
  }
  if (status === "not_observed" || status === "not_observed_in_exposed_results") {
    return "bg-ink-100 text-ink-700 dark:bg-ink-800 dark:text-ink-200";
  }
  if (["provider_hidden", "unknown", "legacy_unknown"].includes(status)) {
    return "bg-amber-50 text-amber-800 dark:bg-amber-900/20 dark:text-amber-200";
  }
  return "bg-ink-100 text-ink-700 dark:bg-ink-800 dark:text-ink-200";
}

function StatusChip({ label, status }: { label: string; status: string }) {
  return (
    <span className={`rounded-full px-2 py-1 text-[10px] font-medium ${statusTone(status)}`}>
      {label}: {statusLabel(status)}
    </span>
  );
}

function fanoutNarrative(call: CallTraceCall): string {
  const observedQueries = call.fanout.filter((row) => Boolean(row.raw_query.trim()));
  switch (call.fanoutObservationStatus) {
    case "observed":
      return `관측된 실제 팬아웃 ${observedQueries.length}개`;
    case "not_applicable":
      return "이 호출에는 팬아웃 관측이 해당하지 않습니다.";
    case "legacy_unknown":
      return "레거시 run이라 팬아웃 stage를 사후 추정하지 않습니다.";
    default:
      return "검색 후보는 provider가 공개하지 않아 관측 불가입니다.";
  }
}

function finalCitationNarrative(call: CallTraceCall): string {
  if (call.legacySourceStage) {
    return "레거시 출처는 검색 결과와 최종 citation을 사후 분리하지 않습니다.";
  }
  if (call.finalCitations.length > 0) {
    return `관측된 최종 citation ${call.finalCitations.length}개`;
  }
  if (
    call.finalCitationObservedEmpty ||
    call.citationObservationStatus === "observed"
  ) {
    return "관측된 최종 citation 0개";
  }
  if (call.citationObservationStatus === "not_applicable") {
    return "이 호출에는 최종 citation 관측이 해당하지 않습니다.";
  }
  return "최종 citation 공개 범위를 판단할 수 없습니다.";
}

function ownedCitedText(value: string | undefined): string {
  switch (value) {
    case "observed":
      return "관측된 최종 citation에 자사 출처 있음";
    case "not_observed":
      return "관측된 최종 citation에 자사 출처 없음";
    case "unknown":
      return "자사 최종 citation 판단 불가";
    default:
      return "자사 최종 citation 상태 미기록";
  }
}

function ownedRetrievedText(value: string | undefined): string {
  switch (value) {
    case "observed":
      return "공개된 검색결과에 자사 출처 관측";
    case "not_observed_in_exposed_results":
      return "공개된 검색결과에는 자사 출처 없음";
    case "unknown":
      return "공개된 검색 후보로는 자사 출처 판단 불가";
    default:
      return "자사 검색결과 상태 미기록";
  }
}

function outcomeLabel(outcome: ParsedRun): string {
  if (outcome.category_code === "NEUTRAL") {
    if (isYes(outcome.our_brand_top1)) return "상위 위치 관측";
    if (isYes(outcome.our_brand_recommended)) return "긍정 선택지 포함";
    return isYes(outcome.mention_brand) ? "브랜드 언급" : "브랜드 미언급";
  }
  if (outcome.category_code === "BRAND_ONLY") {
    return (
      {
        positive: "긍정 소개",
        neutral: "중립 소개",
        negative: "부정 소개",
        absent: "브랜드 미언급",
      } as Record<string, string>
    )[outcome.sentiment_to_brand] ?? "브랜드 반응 분류 미기록";
  }
  if (outcome.category_code === "COMP_ONLY") {
    return (
      {
        surfaced: "대안으로 소환",
        co_mentioned: "경쟁사와 함께 언급",
        not_surfaced: "대안으로 미소환",
      } as Record<string, string>
    )[outcome.surfacing_outcome] ?? text(outcome.surfacing_outcome, "대안 소환 결과 미기록");
  }
  if (outcome.category_code === "H2H") {
    const verdict = outcome.h2h_verdict || outcome.win_loss_draw;
    return (
      {
        win: "비교 승리",
        draw: "비교 무승부",
        loss: "비교 패배",
      } as Record<string, string>
    )[verdict] ?? text(verdict, "비교 판정 미기록");
  }
  return "유형별 outcome 미기록";
}

function stageLabel(stage: string): string {
  return SOURCE_STAGE_LABELS[stage] ?? text(stage, "stage 미기록");
}

function sourceTone(stage: string): string {
  if (["inline_citation", "provider_reference", "grounding_chunk"].includes(stage)) {
    return "bg-teal-50 text-teal-800 dark:bg-teal-900/20 dark:text-teal-200";
  }
  if (stage === "search_result") {
    return "bg-sky-50 text-sky-800 dark:bg-sky-900/20 dark:text-sky-200";
  }
  if (stage === "legacy_unknown") {
    return "bg-amber-50 text-amber-800 dark:bg-amber-900/20 dark:text-amber-200";
  }
  return "bg-ink-100 text-ink-700 dark:bg-ink-800 dark:text-ink-200";
}

function safeExternalHref(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function TraceStep({
  number,
  title,
  caption,
  children,
}: {
  number: number;
  title: string;
  caption: string;
  children: ReactNode;
}) {
  return (
    <li className="relative pb-6 pl-11 last:pb-0">
      <span className="absolute left-0 top-0 flex h-7 w-7 items-center justify-center rounded-full bg-ink-900 text-xs font-semibold text-white dark:bg-ink-100 dark:text-ink-900">
        {number}
      </span>
      <div className="rounded-xl border border-ink-200 bg-white p-4 dark:border-ink-700 dark:bg-ink-950">
        <div>
          <h3 className="text-sm font-semibold text-ink-900 dark:text-ink-50">{title}</h3>
          <p className="mt-0.5 text-[11px] leading-relaxed text-ink-500 dark:text-ink-400">{caption}</p>
        </div>
        <div className="mt-3">{children}</div>
      </div>
    </li>
  );
}

function SourceRows({ rows }: { rows: CitationByCall[] }) {
  const sources = rows.filter((row) => row.source_stage !== "final_citation_none");
  if (sources.length === 0) {
    return <p className="text-xs text-ink-500 dark:text-ink-400">관측된 출처 행이 없습니다.</p>;
  }
  return (
    <ul className="space-y-2">
      {sources.map((source, index) => {
        const href = safeExternalHref(source.url);
        return (
          <li
            key={`${source.source_stage}-${source.url}-${index}`}
            className="rounded-lg border border-ink-100 px-3 py-2.5 text-xs dark:border-ink-800"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${sourceTone(source.source_stage)}`}>
                {stageLabel(source.source_stage)}
              </span>
              <span className="truncate text-ink-500 dark:text-ink-400">{text(source.domain, "도메인 미기록")}</span>
            </div>
            <div className="mt-1.5 break-words text-ink-800 dark:text-ink-100">
              {text(source.title, source.url || "출처 URL 미기록")}
            </div>
            {href ? (
              <a
                href={href}
                target="_blank"
                rel="noreferrer"
                className="mt-1 inline-flex max-w-full items-center gap-1 break-all text-[11px] text-accent hover:underline"
              >
                {source.url}
                <ExternalLink className="h-3 w-3 shrink-0" />
              </a>
            ) : source.url ? (
              <div className="mt-1 break-all text-[11px] text-ink-500 dark:text-ink-400">{source.url}</div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function OutcomePanel({ call }: { call: CallTraceCall }) {
  if (call.outcomeState === "conflicting") {
    return (
      <div className="rounded-lg border border-amber-200 bg-amber-50/60 px-3 py-2.5 text-xs leading-relaxed text-amber-900 dark:border-amber-900/40 dark:bg-amber-900/10 dark:text-amber-200">
        같은 canonical call key에 상충하는 parsed outcome이 있어 임의로 하나를 선택하지 않고 해석을 보류했습니다.
      </div>
    );
  }
  if (call.outcomeState === "not_measured" || !call.outcome) {
    return (
      <div className="rounded-lg border border-ink-200 bg-ink-50 px-3 py-2.5 text-xs leading-relaxed text-ink-700 dark:border-ink-700 dark:bg-ink-900/60 dark:text-ink-200">
        구조화 outcome coverage 0/1 call — 이 실행면의 parsed outcome이 없거나 legacy call key가 없어 join하지 않았습니다. 이는 0이나 실패 판정이 아니라 미측정입니다.
      </div>
    );
  }

  const outcome = call.outcome;
  return (
    <div className="space-y-3">
      <div className="rounded-lg bg-teal-50/70 px-3 py-2.5 dark:bg-teal-900/15">
        <div className="text-[10px] font-medium uppercase tracking-wider text-teal-700 dark:text-teal-300">구조화 outcome · 1/1 call</div>
        <div className="mt-1 text-sm font-semibold text-teal-900 dark:text-teal-100">{outcomeLabel(outcome)}</div>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="rounded-lg bg-ink-50 px-3 py-2 text-[11px] leading-relaxed text-ink-700 dark:bg-ink-900/60 dark:text-ink-200">
          {ownedCitedText(outcome.owned_cited_state)}
        </div>
        <div className="rounded-lg bg-ink-50 px-3 py-2 text-[11px] leading-relaxed text-ink-700 dark:bg-ink-900/60 dark:text-ink-200">
          {ownedRetrievedText(outcome.owned_retrieved_state)}
        </div>
      </div>
      {call.legacyIntentFallback ? (
        <p className="text-[11px] leading-relaxed text-amber-700 dark:text-amber-300">
          legacy intent fallback: `intent_id`가 없어 `prompt_id`를 분석 identity로 사용했습니다. shared intent로 추정하지 않습니다.
        </p>
      ) : null}
    </div>
  );
}

// 상세 프롬프트 페이지의 임베드 trace 섹션에서도 재사용한다.
export function CallFlow({ call }: { call: CallTraceCall }) {
  const observedQueries = call.fanout.filter((row) => Boolean(row.raw_query.trim()));
  return (
    <ol className="relative ml-3 border-l border-ink-200 dark:border-ink-700">
      <TraceStep number={1} title="원 질문" caption="감사 패널에 기록된 질문과 canonical call identity">
        <div className="space-y-2">
          <p className="text-sm leading-relaxed text-ink-900 dark:text-ink-50">
            {call.promptText || "원 질문 텍스트가 현재 artifact 범위에 없습니다."}
          </p>
          <div className="flex flex-wrap gap-2 text-[11px] text-ink-600 dark:text-ink-300">
            <span className="rounded bg-ink-100 px-2 py-1 font-mono dark:bg-ink-800">{text(call.promptId, "prompt_id 미기록")}</span>
            <span className="rounded bg-ink-100 px-2 py-1 dark:bg-ink-800">{engineLabel(call.engine)} · run {call.runNumber || "—"}</span>
            {call.callKey ? (
              <span className="rounded bg-ink-100 px-2 py-1 font-mono dark:bg-ink-800">{call.callKey}</span>
            ) : (
              <span className="rounded bg-amber-50 px-2 py-1 text-amber-800 dark:bg-amber-900/20 dark:text-amber-200">legacy call key 미기록</span>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <StatusChip label="실행" status={call.callStatus} />
            <StatusChip label="팬아웃" status={call.fanoutObservationStatus} />
            <StatusChip label="검색결과" status={call.retrievalObservationStatus} />
            <StatusChip label="citation" status={call.citationObservationStatus} />
          </div>
        </div>
      </TraceStep>

      <TraceStep number={2} title="관측 팬아웃" caption="provider가 실제로 공개한 subquery만 표시합니다">
        <p className="text-xs leading-relaxed text-ink-700 dark:text-ink-200">{fanoutNarrative(call)}</p>
        {observedQueries.length > 0 ? (
          <ul className="mt-3 space-y-2">
            {observedQueries.map((row, index) => (
              <li key={`${row.query_type}-${row.raw_query}-${index}`} className="rounded-lg bg-ink-50 px-3 py-2 text-xs dark:bg-ink-900/60">
                <span className="mr-2 rounded bg-sky-100 px-1.5 py-0.5 text-[10px] font-medium text-sky-800 dark:bg-sky-900/30 dark:text-sky-200">
                  {row.query_type === "site_operator" ? "site: query" : "subquery"}
                </span>
                <span className="break-words text-ink-800 dark:text-ink-100">{row.raw_query}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {call.originalQueryExcluded ? (
          <p className="mt-3 text-[11px] leading-relaxed text-ink-500 dark:text-ink-400">
            SearchAPI의 original_query는 요청 원문일 뿐 실제 fanout으로 세거나 표시하지 않았습니다.
          </p>
        ) : null}
      </TraceStep>

      <TraceStep number={3} title="관측 출처" caption="source stage를 보존하며 검색 결과와 최종 citation을 섞지 않습니다">
        <SourceRows rows={call.citations} />
      </TraceStep>

      <TraceStep number={4} title="최종 citation" caption="검색 결과는 이 단계의 인용으로 승격하지 않습니다">
        <p className="text-xs leading-relaxed text-ink-700 dark:text-ink-200">{finalCitationNarrative(call)}</p>
        {call.finalCitations.length > 0 ? <div className="mt-3"><SourceRows rows={call.finalCitations} /></div> : null}
      </TraceStep>

      <TraceStep number={5} title="구조화 outcome" caption="parsed 결과가 실제로 존재하는 call만 join해 표시합니다">
        <OutcomePanel call={call} />
      </TraceStep>
    </ol>
  );
}

export function CallTraceDrilldown({
  data,
  initialCallKey = "",
}: {
  data: CallTraceData;
  initialCallKey?: string;
}) {
  const initialCall = data.calls.find((call) => call.callKey === initialCallKey);
  const [query, setQuery] = useState(initialCallKey);
  const [selectedId, setSelectedId] = useState(initialCall?.id ?? data.calls[0]?.id ?? "");
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return data.calls;
    return data.calls.filter((call) =>
      [call.promptId, call.promptText, call.callKey, call.engine, call.categoryCode, call.analysisIntentId]
        .join(" ")
        .toLowerCase()
        .includes(needle),
    );
  }, [data.calls, query]);

  useEffect(() => {
    if (!filtered.some((call) => call.id === selectedId)) {
      setSelectedId(filtered[0]?.id ?? "");
    }
  }, [filtered, selectedId]);

  const selected = filtered.find((call) => call.id === selectedId) ?? filtered[0] ?? null;
  const hasSidecar = data.fanoutSidecarAvailable || data.citationSidecarAvailable;

  if (!hasSidecar) {
    return (
      <Card className="border border-amber-200 dark:border-amber-900/40" padding="md">
        <h3 className="text-sm font-semibold text-ink-900 dark:text-ink-50">call trace sidecar 미생성</h3>
        <p className="mt-2 text-xs leading-relaxed text-ink-600 dark:text-ink-300">
          이 run에는 `fanout_by_call.csv` 또는 `citations_by_call.csv`가 없습니다. 관측값 0이 아니라 분석가용 trace artifact가 없는 상태이며, legacy 데이터를 새 stage로 추정하지 않습니다.
        </p>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <Card className="border border-ink-200 dark:border-ink-700" padding="md">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="text-[10px] font-medium uppercase tracking-wider text-ink-500 dark:text-ink-400">M0-C analyst trace</div>
            <h3 className="mt-1 text-sm font-semibold text-ink-900 dark:text-ink-50">원 질문부터 outcome까지의 관측 경로</h3>
            <p className="mt-1 max-w-3xl text-xs leading-relaxed text-ink-600 dark:text-ink-300">
              이 화면은 provider가 공개한 범위만 보여줍니다. 관측 불가와 관측된 0을 구분하며, `search_result`는 최종 citation으로 세지 않습니다.
            </p>
          </div>
          <div className="flex flex-wrap gap-2 text-[10px]">
            <span className={`rounded-full px-2 py-1 ${data.fanoutSidecarAvailable ? "bg-teal-50 text-teal-800 dark:bg-teal-900/20 dark:text-teal-200" : "bg-amber-50 text-amber-800 dark:bg-amber-900/20 dark:text-amber-200"}`}>
              fanout CSV {data.fanoutSidecarAvailable ? "있음" : "없음"}
            </span>
            <span className={`rounded-full px-2 py-1 ${data.citationSidecarAvailable ? "bg-teal-50 text-teal-800 dark:bg-teal-900/20 dark:text-teal-200" : "bg-amber-50 text-amber-800 dark:bg-amber-900/20 dark:text-amber-200"}`}>
              citation CSV {data.citationSidecarAvailable ? "있음" : "없음"}
            </span>
            <span className={`rounded-full px-2 py-1 ${data.parsedArtifactAvailable ? "bg-ink-100 text-ink-700 dark:bg-ink-800 dark:text-ink-200" : "bg-amber-50 text-amber-800 dark:bg-amber-900/20 dark:text-amber-200"}`}>
              parsed CSV {data.parsedArtifactAvailable ? "있음" : "없음"}
            </span>
          </div>
        </div>
      </Card>

      {data.calls.length === 0 ? (
        <Card className="border border-ink-200 dark:border-ink-700" padding="md">
          <p className="text-xs leading-relaxed text-ink-600 dark:text-ink-300">
            sidecar는 존재하지만 현재 scope에서 call row가 없습니다. 이는 run/engine scope의 관측 결과이며, 실패 수치로 해석하지 않습니다.
          </p>
        </Card>
      ) : (
        <div className="grid gap-4 xl:grid-cols-[330px_minmax(0,1fr)]">
          <Card className="min-w-0 border border-ink-200 dark:border-ink-700" padding="sm">
            <label className="relative block">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-400" />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="질문·prompt ID·call key 검색"
                className="w-full rounded-lg border border-ink-200 bg-white py-2 pl-9 pr-3 text-xs outline-none transition placeholder:text-ink-400 focus:border-accent dark:border-ink-700 dark:bg-ink-950"
              />
            </label>
            <div className="mt-3 text-[11px] text-ink-500 dark:text-ink-400">{filtered.length}/{data.calls.length} call</div>
            <div className="mt-2 max-h-[610px] space-y-1 overflow-y-auto pr-1">
              {filtered.map((call) => {
                const selectedCall = call.id === selected?.id;
                return (
                  <button
                    key={call.id}
                    type="button"
                    onClick={() => setSelectedId(call.id)}
                    className={`w-full rounded-lg px-3 py-2.5 text-left transition ${selectedCall ? "bg-accent/12 ring-1 ring-accent/30" : "hover:bg-ink-50 dark:hover:bg-ink-900/60"}`}
                  >
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[10px] text-ink-500 dark:text-ink-400">{text(call.promptId, "legacy")}</span>
                      <span className="ml-auto text-[10px] text-ink-500 dark:text-ink-400">{engineLabel(call.engine)} · {call.runNumber || "—"}</span>
                    </div>
                    <div className="mt-1 line-clamp-2 text-xs leading-relaxed text-ink-800 dark:text-ink-100">{call.promptText || "원 질문 텍스트 미기록"}</div>
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      <span className={`rounded px-1.5 py-0.5 text-[9px] ${statusTone(call.fanoutObservationStatus)}`}>팬아웃 {statusLabel(call.fanoutObservationStatus)}</span>
                      <span className={`rounded px-1.5 py-0.5 text-[9px] ${statusTone(call.citationObservationStatus)}`}>citation {statusLabel(call.citationObservationStatus)}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          </Card>

          {selected ? (
            <CallFlow call={selected} />
          ) : (
            <Card className="border border-ink-200 dark:border-ink-700" padding="md">
              <p className="text-xs text-ink-600 dark:text-ink-300">검색 조건에 맞는 call이 없습니다.</p>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
