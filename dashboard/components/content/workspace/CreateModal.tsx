"use client";

import { CircleDot, Loader2, X } from "lucide-react";
import type { ContentLength, ContentType } from "@/lib/content/contracts";
import type { TopicRecommendation as ContentRecommendation } from "@/lib/content/topic-opportunities";
import { Field, inputClass } from "./Field";
import { LENGTH_OPTIONS, TYPE_OPTIONS } from "./constants";
import type { CreateForm, WorkspaceValueAxis } from "./types";

export function CreateModal({
  form,
  setForm,
  valueAxes,
  recommendations,
  busy,
  error,
  onRecommendation,
  onClose,
  onSubmit,
}: {
  form: CreateForm;
  setForm: (form: CreateForm) => void;
  valueAxes: WorkspaceValueAxis[];
  recommendations: ContentRecommendation[];
  busy: boolean;
  error: string | null;
  onRecommendation: (recommendation: ContentRecommendation) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button type="button" aria-label="닫기" onClick={onClose} className="absolute inset-0 bg-ink-950/35 backdrop-blur-[2px]" />
      <div role="dialog" aria-modal="true" aria-labelledby="create-content-title" className="relative z-10 max-h-[90vh] w-full max-w-[620px] overflow-y-auto rounded-2xl bg-white shadow-2xl">
        <div className="flex items-start justify-between border-b border-ink-100 px-6 py-5">
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-accent">New content</div>
            <h3 id="create-content-title" className="mt-1 text-lg font-semibold text-ink-900">새 콘텐츠 요청</h3>
            <p className="mt-1 text-xs text-ink-500">작성할 목적과 범위를 정해 작업 큐에 등록합니다.</p>
          </div>
          <button type="button" onClick={onClose} disabled={busy} className="flex h-8 w-8 items-center justify-center rounded-lg text-ink-400 transition hover:bg-ink-100 hover:text-ink-700">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-5 px-6 py-5">
          {recommendations.length > 0 ? (
            <div>
              <div className="mb-2 text-xs font-semibold text-ink-700">진단 추천으로 시작</div>
              <div className="flex flex-wrap gap-2">
                {recommendations.map((recommendation) => (
                  <button
                    key={recommendation.stableId}
                    type="button"
                    onClick={() => onRecommendation(recommendation)}
                    className="max-w-full truncate rounded-lg bg-amber-50 px-3 py-2 text-left text-xs font-medium text-amber-800 transition hover:bg-amber-100"
                  >
                    {recommendation.score.total}점 · {recommendation.title}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <Field label="제목">
                <input className={inputClass} value={form.title} onChange={(event) => setForm({ ...form, title: event.target.value })} maxLength={200} placeholder="예: 허리가 불편할 때 토퍼 고르는 기준" />
              </Field>
            </div>
            <div className="sm:col-span-2">
              <Field label="다룰 주제·질문">
                <textarea className={`${inputClass} min-h-[82px] resize-y py-2.5`} value={form.topic} onChange={(event) => setForm({ ...form, topic: event.target.value })} maxLength={500} placeholder="고객이 실제로 검색하거나 AI에게 물어보는 질문을 적어 주세요." />
              </Field>
            </div>
            <Field label="형식">
              <select className={inputClass} value={form.content_type} onChange={(event) => setForm({ ...form, content_type: event.target.value as ContentType })}>
                {TYPE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </Field>
            <Field label="분량">
              <select className={inputClass} value={form.length} onChange={(event) => setForm({ ...form, length: event.target.value as ContentLength })}>
                {LENGTH_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </Field>
            <div className="sm:col-span-2">
              <Field label="공략 가치 축" hint="어떤 가치의 열세를 회복하려는 콘텐츠인지">
                <select className={inputClass} value={form.target_axis} onChange={(event) => setForm({ ...form, target_axis: event.target.value })}>
                  <option value="">미지정</option>
                  {valueAxes.map((axis) => (
                    <option key={axis.id} value={axis.id}>
                      {axis.label}
                      {axis.kind === "brand" ? " (브랜드 축)" : ""}
                      {axis.metric ? ` — ${axis.metric}` : ""}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <div className="sm:col-span-2">
              <Field label="작업 목표">
                <textarea className={`${inputClass} min-h-[84px] resize-y py-2.5`} value={form.goal} onChange={(event) => setForm({ ...form, goal: event.target.value })} maxLength={2000} />
              </Field>
            </div>
          </div>

          {form.target_prompts.length > 0 ? (
            <div className="rounded-xl bg-teal-50/70 px-4 py-3">
              <div className="text-[11px] font-semibold text-teal-800">
                타겟 프롬프트 {form.target_prompts.length}개 자동 연결
              </div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {form.target_prompts.map((target) => (
                  <span key={target.prompt_id} className="rounded-md bg-white px-2 py-0.5 text-[10px] font-medium text-teal-700">
                    {target.prompt_id}
                  </span>
                ))}
              </div>
              <p className="mt-1.5 text-[11px] leading-relaxed text-teal-700/80">
                생성 후 발행되면 이 프롬프트들의 감사 결과 변화가 콘텐츠에 자동으로 귀속됩니다.
              </p>
            </div>
          ) : null}

          {error ? <div className="rounded-xl bg-rose-50 px-4 py-3 text-xs text-rose-700">{error}</div> : null}
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-ink-100 bg-ink-50/70 px-6 py-4">
          <p className="hidden text-[11px] text-ink-400 sm:block">요청 후 작성·검수 상태를 이 화면에서 추적합니다.</p>
          <div className="ml-auto flex gap-2">
            <button type="button" onClick={onClose} disabled={busy} className="h-9 rounded-lg px-3 text-xs font-medium text-ink-600 transition hover:bg-ink-100">취소</button>
            <button type="button" onClick={onSubmit} disabled={busy} className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-accent px-4 text-xs font-semibold text-white transition hover:bg-teal-600 disabled:opacity-50">
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CircleDot className="h-3.5 w-3.5" />}
              작업 생성
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
