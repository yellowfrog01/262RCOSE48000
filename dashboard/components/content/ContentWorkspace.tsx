"use client";

import { ChevronRight, CircleDot, FilePenLine, FileText, Lightbulb, Loader2, Plus } from "lucide-react";
import { Card } from "@/components/primitives/Card";
import { ContentDetail } from "./workspace/ContentDetail";
import { CreateModal } from "./workspace/CreateModal";
import { emptyCreateForm, formatDate, matchesFilter, statusMetaFor } from "./workspace/helpers";
import type { ContentWorkspaceProps } from "./workspace/types";
import { useContentWorkspace } from "./workspace/useContentWorkspace";

export type { WorkspaceValueAxis } from "./workspace/types";

export function ContentWorkspace({
  brand,
  brandName,
  brandUrl,
  valueAxes,
  initialItems,
  storageAvailable,
  canManage,
  recommendations,
  execution,
  scoring,
  initialTargets,
  attribution,
  attributionReady,
  promptOptions,
  approval,
  provenance,
}: ContentWorkspaceProps) {
  const {
    aiFeedback,
    approveAsCustomer,
    axisById,
    busy,
    canEditSelected,
    changeFilter,
    changeStatus,
    copyMarkdown,
    createForm,
    createItem,
    createOpen,
    draft,
    error,
    executionState,
    filter,
    filtered,
    generateWithAi,
    rejudgeSelected,
    isDirty,
    items,
    mode,
    notice,
    openRecommendation,
    publicationLink,
    publishContent,
    saveItem,
    saveTargets,
    selectItem,
    selected,
    selectedPublicationAttempt,
    setAiFeedback,
    setCreateForm,
    setCreateOpen,
    setDraft,
    setError,
    setMode,
    setNotice,
    targetsByItem,
    verifyPublicationTarget,
    visibleFilters,
  } = useContentWorkspace({
    brand,
    valueAxes,
    initialItems,
    canManage,
    execution,
    initialTargets,
  });

  return (
    <div className="space-y-6 pb-6">
      {canManage ? (
        <header className="flex justify-end">
          <button
            type="button"
            onClick={() => {
              setCreateForm(emptyCreateForm());
              setCreateOpen(true);
              setError(null);
            }}
            disabled={!storageAvailable}
            className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-accent px-4 text-sm font-semibold text-white shadow-sm transition hover:bg-teal-600 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Plus className="h-4 w-4" /> 새 콘텐츠 요청
          </button>
        </header>
      ) : null}

      {!storageAvailable ? (
        <div className="rounded-2xl bg-amber-50 px-5 py-4 text-sm text-amber-800">
          <div className="font-semibold">콘텐츠 저장소 연결이 필요합니다</div>
          <p className="mt-1 text-xs leading-relaxed text-amber-700">
            화면은 사용할 수 있지만 새 요청과 저장은 잠시 비활성화됩니다. Supabase 콘텐츠 마이그레이션을 적용하면 바로 활성화됩니다.
          </p>
        </div>
      ) : null}

      {canManage &&
      executionState.ai_generation.unavailable_reason ===
        "storage_not_ready" ? (
        <div className="rounded-2xl bg-amber-50 px-5 py-4 text-sm text-amber-800">
          <div className="font-semibold">AI 실행 원장 연결이 필요합니다</div>
          <p className="mt-1 text-xs leading-relaxed text-amber-700">
            Supabase의 0014 콘텐츠 실행 마이그레이션을 적용하면 AI 초안 작성과 발행 연결이 활성화됩니다.
          </p>
        </div>
      ) : null}

      {canManage &&
      executionState.publication_targets.length > 0 &&
      !executionState.publication_targets.some((target) => target.ready) ? (
        <div className="rounded-2xl bg-violet-50 px-5 py-4 text-sm text-violet-800">
          <div className="font-semibold">외부 발행 채널 확인이 필요합니다</div>
          <p className="mt-1 text-xs leading-relaxed text-violet-700">
            기존 GitHub 대상은 안전을 위해 비활성 상태로 가져왔습니다. 저장소 쓰기 권한을 확인해 활성화하면 승인 화면에서 발행 PR을 만들 수 있습니다.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {executionState.publication_targets.map((target) => {
              const loading = busy === `verify:${target.id}`;
              return (
                <button
                  key={target.id}
                  type="button"
                  onClick={() => verifyPublicationTarget(target.id)}
                  disabled={
                    !target.credential_configured || busy !== null
                  }
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-violet-700 px-3 text-[11px] font-semibold text-white transition hover:bg-violet-800 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {loading ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <CircleDot className="h-3.5 w-3.5" />
                  )}
                  {target.credential_configured
                    ? `${target.display_name} 연결 확인`
                    : `${target.display_name} · 서버 키 필요`}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {recommendations.length > 0 ? (
        <Card className="overflow-hidden" padding="none">
          <div className="flex items-center gap-2 px-5 pb-3 pt-5">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-amber-50 text-amber-600">
              <Lightbulb className="h-4 w-4" />
            </span>
            <div>
              <h3 className="text-sm font-semibold text-ink-900">이번에 먼저 만들 콘텐츠</h3>
              <p className="mt-0.5 text-[11px] text-ink-500">AI 질문·경쟁사 인용·팬아웃·브랜드 근거·기존 글을 함께 계산한 우선순위입니다.</p>
            </div>
          </div>
          <div className="grid gap-px bg-ink-100 sm:grid-cols-3">
            {recommendations.map((recommendation) => (
              <button
                key={recommendation.stableId}
                type="button"
                onClick={() => canManage && storageAvailable && openRecommendation(recommendation)}
                className="group min-h-[230px] bg-white px-5 py-4 text-left transition hover:bg-ink-50 disabled:cursor-default"
                disabled={!canManage || !storageAvailable}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded-md bg-ink-100 px-2 py-1 text-[10px] font-medium text-ink-600">
                      {recommendation.format}
                    </span>
                    <span className="rounded-md bg-teal-50 px-2 py-1 text-[10px] font-semibold text-teal-700">
                      {recommendation.route}
                    </span>
                    <span className="rounded-md bg-amber-50 px-2 py-1 text-[10px] font-semibold text-amber-700">
                      우선순위 {recommendation.score.total}
                    </span>
                    {recommendation.targetAxis && axisById.get(recommendation.targetAxis) ? (
                      <span className="rounded-md bg-violet-50 px-2 py-1 text-[10px] font-semibold text-violet-700">
                        공략 축 · {axisById.get(recommendation.targetAxis)?.label}
                      </span>
                    ) : null}
                  </div>
                  {canManage ? <ChevronRight className="h-4 w-4 text-ink-300 transition group-hover:translate-x-0.5 group-hover:text-accent" /> : null}
                </div>
                <div className="mt-2 line-clamp-2 text-sm font-semibold leading-snug text-ink-800">{recommendation.title}</div>
                <div className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-ink-500">
                  {recommendation.primaryQuestion}
                </div>
                <div className="mt-3 space-y-1.5 border-t border-ink-100 pt-3">
                  {recommendation.whyNow.slice(0, 2).map((reason) => (
                    <div key={reason} className="flex gap-1.5 text-[11px] leading-relaxed text-ink-600">
                      <span className="mt-[6px] h-1 w-1 shrink-0 rounded-full bg-accent" />
                      <span className="line-clamp-2">{reason}</span>
                    </div>
                  ))}
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[10px]">
                  <span className="rounded-full bg-ink-100 px-2 py-1 font-medium text-ink-600">
                    신뢰도 {recommendation.confidence}
                  </span>
                  {recommendation.sourceKinds.slice(0, 2).map((source) => (
                    <span key={source} className="rounded-full bg-sky-50 px-2 py-1 font-medium text-sky-700">
                      {source}
                    </span>
                  ))}
                  {recommendation.riskFlags.length > 0 ? (
                    <span className="rounded-full bg-rose-50 px-2 py-1 font-medium text-rose-700">
                      주장 검토 필요
                    </span>
                  ) : null}
                </div>
              </button>
            ))}
          </div>
        </Card>
      ) : null}

      {notice || error ? (
        <div
          role="status"
          className={`rounded-xl px-4 py-3 text-sm ${error ? "bg-rose-50 text-rose-700" : "bg-teal-50 text-teal-700"}`}
        >
          {error ?? notice}
        </div>
      ) : null}

      {publicationLink || selectedPublicationAttempt?.remote_url ? (
        <a
          href={publicationLink ?? selectedPublicationAttempt?.remote_url ?? "#"}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1.5 text-sm font-semibold text-accent hover:underline"
        >
          발행 변경 PR 열기 <ChevronRight className="h-4 w-4" />
        </a>
      ) : null}
      {selectedPublicationAttempt?.proposed_public_url ? (
        <div className="text-xs text-ink-500">
          배포 예정 주소{" "}
          <a
            href={selectedPublicationAttempt.proposed_public_url}
            target="_blank"
            rel="noreferrer"
            className="font-medium text-accent hover:underline"
          >
            {selectedPublicationAttempt.proposed_public_url}
          </a>
        </div>
      ) : null}

      {/* 목록·상세 둘 다 화면 높이에 고정 — 상단(헤더·필터·탭)은 고정, 내용만 내부 스크롤 */}
      <div className="grid min-h-[600px] gap-4 lg:h-[calc(100vh-8rem)] lg:grid-cols-[320px_minmax(0,1fr)]">
        <Card padding="none" className="flex flex-col overflow-hidden lg:h-full">
          <div className="shrink-0 border-b border-ink-100 px-4 pb-3 pt-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-ink-900">콘텐츠 목록</h3>
              <span className="text-xs tabular-nums text-ink-400">{filtered.length}</span>
            </div>
            <div className="mt-3 flex gap-1 overflow-x-auto pb-1">
              {visibleFilters.map((option) => {
                const count = items.filter((item) =>
                  matchesFilter(item.status, option.value),
                ).length;
                return (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => changeFilter(option.value)}
                    disabled={busy !== null}
                    className={`shrink-0 rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition ${
                      filter === option.value
                        ? "bg-ink-900 text-white"
                        : "bg-ink-50 text-ink-500 hover:bg-ink-100"
                    } disabled:cursor-not-allowed disabled:opacity-45`}
                  >
                    {option.label}
                    <span
                      className={`ml-1 tabular-nums ${
                        filter === option.value ? "text-ink-300" : "text-ink-400"
                      }`}
                    >
                      {count}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="max-h-[760px] flex-1 overflow-y-auto p-2 lg:max-h-none">
            {filtered.length > 0 ? (
              <ul className="space-y-1">
                {filtered.map((item) => {
                  const active = item.id === selected?.id;
                  const meta = statusMetaFor(item.status, canManage);
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => selectItem(item)}
                        disabled={busy !== null}
                        className={`w-full rounded-xl px-3 py-3 text-left transition ${
                          active ? "bg-accent-soft/70" : "hover:bg-ink-50"
                        } disabled:cursor-not-allowed disabled:opacity-55`}
                      >
                        <div className="flex items-center gap-2">
                          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${meta.dot}`} />
                          <span className={`text-[10px] font-semibold ${active ? "text-accent" : "text-ink-500"}`}>
                            {meta.label}
                          </span>
                          <span className="ml-auto text-[10px] text-ink-400">{formatDate(item.updated_at)}</span>
                        </div>
                        <div className="mt-2 line-clamp-2 text-[13px] font-semibold leading-snug text-ink-800">{item.title}</div>
                        <div className="mt-1 truncate text-[11px] text-ink-500">{item.topic}</div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="flex min-h-[260px] flex-col items-center justify-center px-5 text-center">
                <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-ink-50 text-ink-400">
                  <FileText className="h-5 w-5" />
                </span>
                <div className="mt-3 text-sm font-semibold text-ink-700">
                  {items.length === 0 ? "아직 콘텐츠 작업이 없습니다" : "해당 상태의 콘텐츠가 없습니다"}
                </div>
                <p className="mt-1 max-w-[220px] text-xs leading-relaxed text-ink-500">
                  {items.length === 0
                    ? canManage
                      ? "추천 주제를 작업으로 전환하거나 새 요청을 등록해 보세요."
                      : "검수할 초안이나 발행 결과가 준비되면 여기에 표시됩니다."
                    : "다른 상태 필터를 선택해 주세요."}
                </p>
              </div>
            )}
          </div>
        </Card>

        {selected && draft ? (
          <ContentDetail
            brand={brand}
            brandUrl={brandUrl}
            valueAxes={valueAxes}
            item={selected}
            draft={draft}
            setDraft={setDraft}
            mode={mode}
            setMode={setMode}
            canEdit={canEditSelected}
            canManage={canManage}
            dirty={isDirty}
            busy={busy}
            onSave={saveItem}
            onCopy={copyMarkdown}
            onStatus={changeStatus}
            onCustomerApprove={approveAsCustomer}
            approval={approval}
            provenance={provenance[selected.id] ?? null}
            aiAvailable={executionState.ai_generation.available}
            aiModel={executionState.ai_generation.model}
            aiUnavailableReason={
              executionState.ai_generation.unavailable_reason
            }
            aiFeedback={aiFeedback}
            setAiFeedback={setAiFeedback}
            onGenerate={generateWithAi}
            onRejudge={rejudgeSelected}
            publicationTargets={executionState.publication_targets}
            onPublish={publishContent}
            scoring={scoring}
            targets={targetsByItem[selected.id] ?? []}
            attribution={attribution[selected.id] ?? null}
            attributionReady={attributionReady}
            promptOptions={promptOptions}
            onSaveTargets={(nextTargets) => saveTargets(selected.id, nextTargets)}
            onNotice={setNotice}
            onError={setError}
          />
        ) : (
          <Card className="flex min-h-[520px] items-center justify-center lg:h-full">
            <div className="max-w-sm text-center">
              <span className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-accent-soft text-accent">
                <FilePenLine className="h-6 w-6" />
              </span>
              <h3 className="mt-4 text-base font-semibold text-ink-800">콘텐츠 작업을 시작하세요</h3>
              <p className="mt-2 text-sm leading-relaxed text-ink-500">
                요청을 만들면 진행 상태와 작성 결과가 이 화면에 표시됩니다. 고객은 완성된 결과를 검수용으로 확인할 수 있습니다.
              </p>
            </div>
          </Card>
        )}
      </div>

      {createOpen ? (
        <CreateModal
          form={createForm}
          setForm={setCreateForm}
          valueAxes={valueAxes}
          recommendations={recommendations}
          busy={busy === "create"}
          error={error}
          onRecommendation={openRecommendation}
          onClose={() => {
            if (!busy) setCreateOpen(false);
          }}
          onSubmit={createItem}
        />
      ) : null}
    </div>
  );
}
