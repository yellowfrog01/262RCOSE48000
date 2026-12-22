"use client";

import { useMemo } from "react";
import { ChevronRight, Clipboard, FileCheck2, FileText, Loader2, Sparkles } from "lucide-react";
import { Card } from "@/components/primitives/Card";
import { scoreGeoContent, type GeoScoringContext } from "@/lib/content/geo-score";
import type { ContentApprovalView, ContentLength, ContentStatus, ContentTargetView, ContentType, ContentViewItem } from "@/lib/content/contracts";
import type { ContentItemAttribution } from "@/lib/content/attribution";
import type { ContentProvenance } from "@/lib/content/provenance";
import { ContentProvenancePanel } from "@/components/content/ContentProvenancePanel";
import { UnverifiedNumberChecklist } from "@/components/content/UnverifiedNumberChecklist";
import { replaceImageSlot } from "@/lib/content/image-prompts";
import { TargetAttributionPanel, type TargetPromptOption } from "@/components/content/TargetAttributionPanel";
import type { ContentExecutionCapabilities } from "@/lib/content/execution-contracts";
import { Field, inputClass } from "./Field";
import { ImageSlotPanel } from "./ImageSlotPanel";
import { MetaExposureTab } from "./MetaExposureTab";
import { SafeMarkdown } from "./SafeMarkdown";
import { BATCH_CONTENT_LOCKED_MESSAGE } from "@/lib/content/contracts";
import { CustomerApproveBar, WorkflowActions } from "./WorkflowActions";
import { DETAIL_TABS, LENGTH_OPTIONS, TYPE_OPTIONS } from "./constants";
import { formatDate, statusMetaFor } from "./helpers";
import type { DetailMode, EditableContent, PublicationTargetCapability, WorkspaceValueAxis } from "./types";

export function ContentDetail({
  brand,
  brandUrl,
  valueAxes,
  item,
  draft,
  setDraft,
  mode,
  setMode,
  canEdit,
  canManage,
  dirty,
  busy,
  onSave,
  onCopy,
  onStatus,
  onCustomerApprove,
  approval,
  provenance,
  aiAvailable,
  aiModel,
  aiUnavailableReason,
  aiFeedback,
  setAiFeedback,
  onGenerate,
  onRejudge,
  publicationTargets,
  onPublish,
  scoring,
  targets,
  attribution,
  attributionReady,
  promptOptions,
  onSaveTargets,
  onNotice,
  onError,
}: {
  brand: string;
  brandUrl: string | null;
  valueAxes: WorkspaceValueAxis[];
  item: ContentViewItem;
  draft: EditableContent;
  setDraft: (value: EditableContent) => void;
  mode: DetailMode;
  setMode: (value: DetailMode) => void;
  canEdit: boolean;
  canManage: boolean;
  dirty: boolean;
  busy: string | null;
  onSave: () => void;
  onCopy: () => void;
  onStatus: (status: ContentStatus) => void;
  onCustomerApprove: () => void;
  approval: ContentApprovalView;
  provenance: ContentProvenance | null;
  aiAvailable: boolean;
  aiModel: string | null;
  aiUnavailableReason:
    | ContentExecutionCapabilities["ai_generation"]["unavailable_reason"];
  aiFeedback: string;
  setAiFeedback: (value: string) => void;
  onGenerate: () => void;
  onRejudge: () => void;
  publicationTargets: PublicationTargetCapability[];
  onPublish: (targetId: string) => void;
  scoring: GeoScoringContext;
  targets: ContentTargetView[];
  attribution: ContentItemAttribution | null;
  attributionReady: boolean;
  promptOptions: TargetPromptOption[];
  onSaveTargets: (
    targets: Array<{ prompt_id: string; intent_id: string }>,
  ) => Promise<void>;
  onNotice: (message: string) => void;
  onError: (message: string) => void;
}) {
  const status = statusMetaFor(item.status, canManage);
  // 편집·메타 탭에서는 타이핑 중인 초안을 실시간 채점한다
  const liveDraft = mode === "edit" || mode === "meta";
  const scoredBody = liveDraft ? draft.body_markdown : item.body_markdown;
  const scoredSummary = liveDraft ? draft.summary : item.summary;
  // 내부 채점기 — 운영자 전용. 고객에게는 계산도 노출도 하지 않는다.
  const geoScore = useMemo(
    () => (canManage && scoredBody.trim() ? scoreGeoContent(scoredBody, scoring, scoredSummary) : null),
    [canManage, scoredBody, scoredSummary, scoring],
  );
  // "다루는 질문"은 내부 주제 메모(topic)가 아니라 실제 타겟 프롬프트 문장으로 보여준다.
  const targetQuestions = targets
    .map(
      (target) =>
        attribution?.prompts.find((prompt) => prompt.prompt_id === target.prompt_id)
          ?.prompt_text ||
        promptOptions.find((option) => option.prompt_id === target.prompt_id)
          ?.prompt_text ||
        "",
    )
    .filter(Boolean);
  // 월간 글은 고치면 의료 판정이 무효가 된다. 운영자도 취소와 다시 판정만 한다.
  const batchLocked = Boolean(item.batch_month);
  const canEditDocument =
    canManage && !batchLocked && ["requested", "drafting"].includes(item.status);
  const canEditPublishedUrl = canManage && !batchLocked && item.status === "approved";
  const canRunAi =
    canManage && !batchLocked && ["requested", "drafting"].includes(item.status);
  return (
    <Card padding="none" className="flex flex-col overflow-hidden lg:h-full">
      <div className="shrink-0 px-5 pb-4 pt-5 sm:px-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold ${status.tone}`}>
                <span className={`h-1.5 w-1.5 rounded-full ${status.dot}`} /> {status.label}
              </span>
              <span className="rounded-full bg-ink-100 px-2.5 py-1 text-[11px] font-medium text-ink-600">
                {TYPE_OPTIONS.find((option) => option.value === item.content_type)?.label}
              </span>
              {dirty ? <span className="text-[11px] font-medium text-amber-600">저장되지 않은 변경</span> : null}
            </div>
            <h3 className="mt-3 text-xl font-semibold leading-tight tracking-tight text-ink-900">{item.title}</h3>
            <p className="mt-1.5 text-xs text-ink-500">
              최근 수정 {formatDate(item.updated_at)}
              {canManage ? ` · 버전 ${item.version}` : ""}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={onCopy}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-ink-100 px-3 text-xs font-medium text-ink-700 transition hover:bg-ink-200"
            >
              <Clipboard className="h-3.5 w-3.5" /> 원문 복사
            </button>
            {canEdit && (mode === "edit" || mode === "meta") ? (
              <button
                type="button"
                onClick={onSave}
                disabled={!dirty || busy !== null}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-semibold text-white transition hover:bg-teal-600 disabled:opacity-40"
              >
                {busy === "save" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FileCheck2 className="h-3.5 w-3.5" />}
                저장
              </button>
            ) : null}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center overflow-x-auto border-y border-ink-100 px-5 sm:px-6">
        {DETAIL_TABS.filter((tab) => canManage || !tab.internalOnly).map((tab) => (
          <button
            key={tab.value}
            type="button"
            onClick={() => setMode(tab.value)}
            disabled={tab.value === "edit" && !canEdit}
            className={`relative h-11 shrink-0 px-3 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-35 ${
              mode === tab.value ? "text-ink-900" : "text-ink-400 hover:text-ink-700"
            }`}
          >
            {tab.label}
            {mode === tab.value ? <span className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-accent" /> : null}
          </button>
        ))}
        {!canManage ? <span className="ml-auto shrink-0 pl-3 text-[11px] text-ink-400">읽기 전용</span> : null}
      </div>

      {/* 탭 내용만 스크롤 — 헤더·탭 바·하단 액션 바는 고정 */}
      <div className="min-h-0 flex-1 lg:overflow-y-auto">

      {canManage && batchLocked ? (
        <div className="mx-5 mt-5 rounded-2xl bg-amber-50 p-4 text-xs leading-relaxed text-amber-900 sm:mx-6">
          {BATCH_CONTENT_LOCKED_MESSAGE}
          {item.batch_judged === false && item.status !== "cancelled" ? (
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <span className="font-semibold">판정 표시가 어긋나 고객에게 숨겨진 글입니다.</span>
              <button
                type="button"
                onClick={onRejudge}
                disabled={!aiAvailable || busy !== null}
                className="inline-flex h-8 items-center rounded-lg bg-amber-700 px-3 font-semibold text-white transition hover:bg-amber-800 disabled:opacity-40"
              >
                {busy === "rejudge" ? "판정 중…" : "다시 판정"}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {canRunAi && mode === "edit" ? (
        <div className="mx-5 mt-5 rounded-2xl bg-violet-50/80 p-4 sm:mx-6">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <div className="flex items-center gap-1.5 text-xs font-semibold text-violet-800">
                <Sparkles className="h-3.5 w-3.5" /> AI 작업 수행
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-violet-700/80">
                브랜드 지식 정본과 가드룰을 바탕으로 초안을 작성하고, 결과와 비용을 실행 이력에 남깁니다.
                {aiModel ? ` · ${aiModel}` : ""}
              </p>
            </div>
            <button
              type="button"
              onClick={onGenerate}
              disabled={!aiAvailable || dirty || busy !== null}
              className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-violet-700 px-3 text-xs font-semibold text-white transition hover:bg-violet-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {busy === "ai" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              {item.body_markdown.trim() ? "AI로 수정" : "AI 초안 작성"}
            </button>
          </div>
          <textarea
            value={aiFeedback}
            onChange={(event) => setAiFeedback(event.target.value)}
            disabled={!aiAvailable || dirty || busy !== null}
            maxLength={5000}
            className="mt-3 min-h-[70px] w-full resize-y rounded-xl bg-white/85 px-3 py-2.5 text-xs leading-relaxed text-ink-800 outline-none ring-violet-300/40 transition placeholder:text-ink-300 focus:ring-2 disabled:cursor-not-allowed disabled:opacity-50"
            placeholder={
              item.body_markdown.trim()
                ? "수정 지시를 적어 주세요. 예: 비교 표를 더 간결하게 하고 의료 효능 단정 표현을 제거해줘."
                : "추가 작성 지시가 있다면 적어 주세요. 비워두면 현재 요청 정보로 작성합니다."
            }
          />
          {!aiAvailable ? (
            <div className="mt-2 text-[11px] font-medium text-amber-700">
              {aiUnavailableReason === "storage_not_ready"
                ? "Supabase 실행 원장 마이그레이션을 적용해야 AI 작성을 실행할 수 있습니다."
                : "서버의 Anthropic 연결을 확인해야 AI 작성을 실행할 수 있습니다."}
            </div>
          ) : dirty ? (
            <div className="mt-2 text-[11px] font-medium text-amber-700">
              편집 중인 내용을 먼저 저장한 뒤 AI 작업을 실행해 주세요.
            </div>
          ) : null}
        </div>
      ) : null}

      {mode === "provenance" ? (
        <div className="pb-6">
          <ContentProvenancePanel
            provenance={provenance}
            item={item}
            fallbackQuestions={targetQuestions}
            canManage={canManage}
            targetAxis={valueAxes.find((axis) => axis.id === item.target_axis) ?? null}
          />
          {/* 고객에게 발행 전 타겟 목록은 제작 근거 패널과 중복 — 발행 후 변화 추적일 때만 노출 */}
          {canManage || item.status === "published" ? (
            <TargetAttributionPanel
              brand={brand}
              itemStatus={item.status}
              targets={targets}
              attribution={attribution}
              attributionReady={attributionReady}
              promptOptions={promptOptions}
              canManage={canManage}
              busy={busy === "targets"}
              onSaveTargets={onSaveTargets}
            />
          ) : null}
        </div>
      ) : null}

      {mode === "meta" ? (
        <MetaExposureTab
          item={item}
          draft={draft}
          setDraft={setDraft}
          canEditDocument={canEditDocument}
          canManage={canManage}
          brandUrl={brandUrl}
          brandName={scoring.brandName}
          targetQuestions={targetQuestions}
          geoScore={geoScore}
        />
      ) : null}

      {mode === "preview" ? (
        <div className="px-5 py-6 sm:px-8 sm:py-8">
          {item.summary ? (
            <div className="mb-6 rounded-xl bg-accent-soft/60 px-4 py-3 text-sm leading-relaxed text-teal-900">
              <span className="mr-2 font-semibold">한 줄 요약</span>{item.summary}
            </div>
          ) : null}
          {/* 민감 수치 검수 — 승인 판단이 일어나는 미리보기에서 바로 확인한다 */}
          {provenance?.plan?.qa &&
          provenance.plan.qa.unverified_numbers.length > 0 ? (
            <div className="mb-6">
              <UnverifiedNumberChecklist
                brand={brand}
                entries={provenance.plan.qa.unverified_numbers}
                canManage={canManage}
              />
            </div>
          ) : null}
          {item.body_markdown.trim() ? (
            <SafeMarkdown markdown={item.body_markdown} />
          ) : (
            <div className="flex min-h-[300px] flex-col items-center justify-center text-center">
              <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-ink-50 text-ink-400">
                <FileText className="h-5 w-5" />
              </span>
              <div className="mt-3 text-sm font-semibold text-ink-700">아직 작성된 본문이 없습니다</div>
              <p className="mt-1 text-xs text-ink-500">
                {canEdit ? "편집 탭에서 본문을 작성하거나 붙여넣어 주세요." : "본문이 준비되면 이곳에서 검수할 수 있습니다."}
              </p>
            </div>
          )}
          {item.published_url ? (
            <a
              href={item.published_url}
              target="_blank"
              rel="noreferrer"
              className="mt-6 inline-flex items-center gap-1 text-sm font-semibold text-accent hover:underline"
            >
              발행된 페이지 열기 <ChevronRight className="h-4 w-4" />
            </a>
          ) : null}
        </div>
      ) : null}

      {mode === "edit" ? (
        <div className="space-y-5 px-5 py-6 sm:px-6">
          {canEditPublishedUrl ? (
            <div className="rounded-xl bg-teal-50 px-4 py-3 text-xs leading-relaxed text-teal-800">
              승인된 본문은 잠겨 있습니다. 실제 발행 주소만 저장한 뒤 발행 완료로 변경해 주세요.
            </div>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="제목">
              <input disabled={!canEditDocument} className={inputClass} value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} maxLength={200} />
            </Field>
            <Field label="주제">
              <input disabled={!canEditDocument} className={inputClass} value={draft.topic} onChange={(event) => setDraft({ ...draft, topic: event.target.value })} maxLength={500} />
            </Field>
            <Field label="형식">
              <select disabled={!canEditDocument} className={inputClass} value={draft.content_type} onChange={(event) => setDraft({ ...draft, content_type: event.target.value as ContentType })}>
                {TYPE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </Field>
            <Field label="분량">
              <select disabled={!canEditDocument} className={inputClass} value={draft.length} onChange={(event) => setDraft({ ...draft, length: event.target.value as ContentLength })}>
                {LENGTH_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </Field>
            <Field label="공략 가치 축" hint="이 콘텐츠가 회복하려는 가치">
              <select disabled={!canEditDocument} className={inputClass} value={draft.target_axis} onChange={(event) => setDraft({ ...draft, target_axis: event.target.value })}>
                <option value="">미지정</option>
                {valueAxes.map((axis) => (
                  <option key={axis.id} value={axis.id}>
                    {axis.label}{axis.kind === "brand" ? " (브랜드 축)" : ""}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <Field label="작업 목표">
            <textarea disabled={!canEditDocument} className={`${inputClass} min-h-[80px] resize-y py-2.5`} value={draft.goal} onChange={(event) => setDraft({ ...draft, goal: event.target.value })} maxLength={2000} />
          </Field>
          <Field label="한 줄 요약" hint="검수 화면 상단에 표시됩니다.">
            <textarea disabled={!canEditDocument} className={`${inputClass} min-h-[72px] resize-y py-2.5`} value={draft.summary} onChange={(event) => setDraft({ ...draft, summary: event.target.value })} maxLength={5000} />
          </Field>
          <Field label="본문 · Markdown" hint={`${draft.body_markdown.length.toLocaleString("ko-KR")}자`}>
            <textarea
              className="min-h-[420px] w-full resize-y rounded-xl bg-ink-50 px-4 py-4 font-mono text-[13px] leading-7 text-ink-800 outline-none ring-accent/20 transition placeholder:text-ink-300 focus:bg-white focus:ring-2"
              value={draft.body_markdown}
              disabled={!canEditDocument}
              onChange={(event) => setDraft({ ...draft, body_markdown: event.target.value })}
              maxLength={200000}
              placeholder="# 제목\n\n독자가 가장 먼저 알아야 할 결론부터 작성해 주세요."
            />
          </Field>
          <ImageSlotPanel
            brand={brand}
            itemId={item.id}
            bodyMarkdown={draft.body_markdown}
            disabled={!canEditDocument}
            onReplace={(index, url) =>
              setDraft({
                ...draft,
                body_markdown: replaceImageSlot(draft.body_markdown, index, url),
              })
            }
            onNotice={onNotice}
            onError={onError}
          />
          <Field label="발행 URL" hint="발행된 경우에만 입력합니다.">
            <input disabled={!canEditPublishedUrl} className={inputClass} type="url" value={draft.published_url} onChange={(event) => setDraft({ ...draft, published_url: event.target.value })} placeholder="https://" maxLength={2048} />
          </Field>
        </div>
      ) : null}

      </div>

      {canManage ? (
        <WorkflowActions
          item={item}
          dirty={dirty}
          busy={busy}
          onStatus={onStatus}
          publicationTargets={publicationTargets}
          onPublish={onPublish}
        />
      ) : item.status === "review" ? (
        <CustomerApproveBar
          busy={busy}
          onApprove={onCustomerApprove}
          autoApproveAt={approval.autoApproveAtByItem[item.id] ?? null}
        />
      ) : null}
    </Card>
  );
}
