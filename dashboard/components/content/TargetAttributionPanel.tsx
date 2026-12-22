"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { Crosshair, Link2, Loader2, Pencil, Plus, X } from "lucide-react";
import type { ContentStatus, ContentTargetView } from "@/lib/content/contracts";
import type {
  AttributionRunPoint,
  ContentItemAttribution,
  PromptAttribution,
} from "@/lib/content/attribution";
import { AttributionTrendChart } from "@/components/content/AttributionTrendChart";
import { koMonthDay } from "@/lib/format-ko";

export interface TargetPromptOption {
  prompt_id: string;
  intent_id: string;
  category_code: string;
  prompt_text: string;
}

const TARGET_LIMIT = 10;

function formatRunDate(value: string | null): string {
  if (!value) return "";
  return koMonthDay(value);
}

/**
 * 유형별 대표 지표 하나를 "값/표본" 문자열로 만든다. 반복 수가 작아
 * 비율만 보여주면 오독하기 쉬우므로 항상 건수를 그대로 쓴다.
 */
function metricLabel(point: AttributionRunPoint, categoryCode: string): string {
  const category = categoryCode.toUpperCase();
  if (category === "H2H" || point.h2hObserved > 0) {
    return `승 ${point.wins}·무 ${point.draws}·패 ${point.losses} / ${point.h2hObserved}회`;
  }
  if (category === "COMP_ONLY" || point.surfacingObserved > 0) {
    return `소환 ${point.surfaced} / ${point.surfacingObserved}회`;
  }
  return `추천 ${point.recommended} / ${point.n}회`;
}

function deltaTone(baseline: AttributionRunPoint | null, latest: AttributionRunPoint, categoryCode: string): "up" | "down" | "flat" {
  if (!baseline) return "flat";
  const score = (point: AttributionRunPoint) => {
    const category = categoryCode.toUpperCase();
    if (category === "H2H" || point.h2hObserved > 0) {
      return point.h2hObserved > 0 ? (point.wins + point.draws * 0.5) / point.h2hObserved : 0;
    }
    if (category === "COMP_ONLY" || point.surfacingObserved > 0) {
      return point.surfacingObserved > 0 ? point.surfaced / point.surfacingObserved : 0;
    }
    return point.n > 0 ? point.recommended / point.n : 0;
  };
  const diff = score(latest) - score(baseline);
  if (diff > 0.001) return "up";
  if (diff < -0.001) return "down";
  return "flat";
}

function PromptRow({
  brand,
  prompt,
  published,
}: {
  brand: string;
  prompt: PromptAttribution;
  published: boolean;
}) {
  const latest = prompt.after[prompt.after.length - 1] ?? null;
  const tone = latest ? deltaTone(prompt.baseline, latest, prompt.category_code) : "flat";
  const toneClass =
    tone === "up"
      ? "text-teal-700 bg-teal-50"
      : tone === "down"
        ? "text-rose-700 bg-rose-50"
        : "text-ink-600 bg-ink-100";
  const domainCited = prompt.after.some((point) => point.domainCited);
  return (
    <div className="rounded-xl bg-ink-50/70 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <Link
          href={`/${brand}/prompts/${encodeURIComponent(prompt.prompt_id)}`}
          className="rounded-md bg-white px-2 py-0.5 text-[10px] font-semibold text-accent hover:underline"
        >
          {prompt.prompt_id}
        </Link>
        {prompt.category_code ? (
          <span className="rounded-md bg-ink-100 px-1.5 py-0.5 text-[10px] font-medium text-ink-500">
            {prompt.category_code}
          </span>
        ) : null}
        {prompt.source === "auto" ? (
          <span className="rounded-md bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-700">
            추천 연동
          </span>
        ) : null}
        {domainCited ? (
          <span className="rounded-md bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700">
            동일 도메인 인용
          </span>
        ) : null}
      </div>
      {prompt.prompt_text ? (
        <div className="mt-1 line-clamp-1 text-[11px] text-ink-600">{prompt.prompt_text}</div>
      ) : null}
      {published ? (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
          <span className="text-ink-500">
            발행 전{" "}
            <span className="font-semibold text-ink-700">
              {prompt.baseline ? metricLabel(prompt.baseline, prompt.category_code) : "기준 회차 없음"}
            </span>
            {prompt.baseline?.published_at ? ` (${formatRunDate(prompt.baseline.published_at)})` : ""}
          </span>
          <span className="text-ink-300">→</span>
          {latest ? (
            <span className={`rounded-md px-1.5 py-0.5 font-semibold ${toneClass}`}>
              {metricLabel(latest, prompt.category_code)}
              {latest.published_at ? ` (${formatRunDate(latest.published_at)})` : ""}
            </span>
          ) : (
            <span className="text-ink-500">발행 후 감사 대기 중</span>
          )}
          {prompt.after.length > 1 ? (
            <span className="text-ink-400">발행 후 {prompt.after.length}회차 관측</span>
          ) : null}
        </div>
      ) : null}
      {published ? (
        <AttributionTrendChart
          baseline={prompt.baseline}
          after={prompt.after}
          categoryCode={prompt.category_code}
        />
      ) : null}
    </div>
  );
}

export function TargetAttributionPanel({
  brand,
  itemStatus,
  targets,
  attribution,
  attributionReady,
  promptOptions,
  canManage,
  busy,
  onSaveTargets,
}: {
  brand: string;
  itemStatus: ContentStatus;
  targets: ContentTargetView[];
  attribution: ContentItemAttribution | null;
  attributionReady: boolean;
  promptOptions: TargetPromptOption[];
  canManage: boolean;
  busy: boolean;
  onSaveTargets: (targets: Array<{ prompt_id: string; intent_id: string }>) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [draftTargets, setDraftTargets] = useState<ContentTargetView[]>(targets);
  const [selectValue, setSelectValue] = useState("");

  const published = itemStatus === "published";
  const promptById = useMemo(
    () => new Map(promptOptions.map((option) => [option.prompt_id, option])),
    [promptOptions],
  );
  const attributionByPrompt = useMemo(
    () => new Map((attribution?.prompts ?? []).map((prompt) => [prompt.prompt_id, prompt])),
    [attribution],
  );
  const availableOptions = promptOptions.filter(
    (option) => !draftTargets.some((target) => target.prompt_id === option.prompt_id),
  );

  if (targets.length === 0 && !canManage) return null;

  function beginEdit() {
    setDraftTargets(targets);
    setSelectValue("");
    setEditing(true);
  }

  function addTarget(promptId: string) {
    const option = promptById.get(promptId);
    if (!option || draftTargets.length >= TARGET_LIMIT) return;
    setDraftTargets((current) => [
      ...current,
      { prompt_id: option.prompt_id, intent_id: option.intent_id, source: "manual" },
    ]);
    setSelectValue("");
  }

  async function save() {
    await onSaveTargets(
      draftTargets.map((target) => ({
        prompt_id: target.prompt_id,
        intent_id: target.intent_id,
      })),
    );
    setEditing(false);
  }

  return (
    <div className="mx-5 mt-5 rounded-2xl bg-white p-4 ring-1 ring-ink-100 sm:mx-6">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-ink-800">
          <Crosshair className="h-3.5 w-3.5 text-accent" />
          타겟 프롬프트{published ? " · 발행 후 변화" : ""}
        </div>
        {canManage && !editing ? (
          <button
            type="button"
            onClick={beginEdit}
            disabled={busy}
            className="inline-flex h-7 items-center gap-1 rounded-lg bg-ink-100 px-2 text-[11px] font-medium text-ink-600 transition hover:bg-ink-200 disabled:opacity-40"
          >
            <Pencil className="h-3 w-3" /> 편집
          </button>
        ) : null}
      </div>

      {published && attribution && attribution.urlCitedRunIds.length > 0 ? (
        <div className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11px] font-semibold text-amber-800">
          <Link2 className="h-3.5 w-3.5" />
          발행 URL이 발행 후 {attribution.urlCitedRunIds.length}개 감사 회차에서 인용 출처로 관측됐습니다.
        </div>
      ) : null}

      {editing ? (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap gap-1.5">
            {draftTargets.map((target) => (
              <span
                key={target.prompt_id}
                className="inline-flex items-center gap-1 rounded-lg bg-ink-100 px-2 py-1 text-[11px] font-medium text-ink-700"
              >
                {target.prompt_id}
                <button
                  type="button"
                  onClick={() =>
                    setDraftTargets((current) =>
                      current.filter((row) => row.prompt_id !== target.prompt_id),
                    )
                  }
                  className="text-ink-400 hover:text-rose-600"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
            {draftTargets.length === 0 ? (
              <span className="text-[11px] text-ink-400">타겟 프롬프트가 없습니다.</span>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <select
              value={selectValue}
              onChange={(event) => addTarget(event.target.value)}
              disabled={availableOptions.length === 0 || draftTargets.length >= TARGET_LIMIT}
              className="h-9 w-full rounded-lg bg-ink-50 px-3 text-xs text-ink-700 outline-none ring-accent/20 focus:ring-2 disabled:opacity-50"
            >
              <option value="">
                {draftTargets.length >= TARGET_LIMIT
                  ? `최대 ${TARGET_LIMIT}개까지 연결할 수 있습니다`
                  : "프롬프트 추가…"}
              </option>
              {availableOptions.map((option) => (
                <option key={option.prompt_id} value={option.prompt_id}>
                  [{option.category_code}] {option.prompt_id} · {option.prompt_text.slice(0, 60)}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={save}
              disabled={busy}
              className="inline-flex h-9 shrink-0 items-center gap-1 rounded-lg bg-accent px-3 text-xs font-semibold text-white transition hover:bg-teal-600 disabled:opacity-40"
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
              저장
            </button>
            <button
              type="button"
              onClick={() => setEditing(false)}
              disabled={busy}
              className="inline-flex h-9 shrink-0 items-center rounded-lg bg-ink-100 px-3 text-xs font-medium text-ink-600 transition hover:bg-ink-200 disabled:opacity-40"
            >
              취소
            </button>
          </div>
        </div>
      ) : targets.length > 0 ? (
        <div className="mt-3 space-y-2">
          {targets.map((target) => {
            const report = attributionByPrompt.get(target.prompt_id);
            const option = promptById.get(target.prompt_id);
            const fallback: PromptAttribution = {
              prompt_id: target.prompt_id,
              intent_id: target.intent_id,
              source: target.source,
              prompt_text: option?.prompt_text ?? "",
              category_code: option?.category_code ?? "",
              baseline: null,
              after: [],
            };
            return (
              <PromptRow
                key={target.prompt_id}
                brand={brand}
                prompt={report ?? fallback}
                published={published && attributionReady}
              />
            );
          })}
          {!published ? (
            <p className="text-[11px] leading-relaxed text-ink-400">
              발행 완료로 전환되면 이후 감사 회차마다 이 프롬프트들의 변화가 자동으로 여기에 기록됩니다.
            </p>
          ) : !attributionReady ? (
            <p className="text-[11px] leading-relaxed text-ink-400">
              발행 후 변화 추적은 운영 DB 모드에서 표시됩니다.
            </p>
          ) : null}
        </div>
      ) : (
        <p className="mt-2 text-[11px] leading-relaxed text-ink-400">
          이 콘텐츠가 공략하는 audit 프롬프트를 연결하면 발행 전후 성과가 자동으로 추적됩니다.
          추천 주제에서 생성하면 자동으로 연결됩니다.
        </p>
      )}
    </div>
  );
}
