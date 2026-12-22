"use client";

import { useMemo, useState } from "react";
import { Compass, Loader2, Plus, Sparkles, Trash2 } from "lucide-react";
import {
  EMPTY_VALUE_AXES,
  MAX_BRAND_AXES,
  UNIVERSAL_AXES,
  ValueAxesSettingSchema,
  type BrandValueAxis,
  type ValueAxesSetting,
} from "@/lib/value-axes/contracts";

/**
 * 가치 축 설정 패널 — 보편 5축(고정) + 브랜드 축(자동 도출 후보 → 담당자 확정).
 * 여기서 확정한 축이 질문셋 생성(02)·축별 성적표·콘텐츠 공략 축의 뼈대가 된다.
 */

interface AxisCandidate extends BrandValueAxis {
  valid: boolean;
}

const WEIGHT_LABELS: Record<number, string> = { 1: "낮음", 2: "보통", 3: "높음" };

function parseInitial(raw: {
  value_axes?: unknown;
  value_axis_weights?: unknown;
}): ValueAxesSetting {
  const parsed = ValueAxesSettingSchema.safeParse({
    brand_axes: raw.value_axes ?? [],
    universal_weights: raw.value_axis_weights ?? {},
  });
  return parsed.success ? parsed.data : EMPTY_VALUE_AXES;
}

export function ValueAxisPanel({
  brand,
  initialValueAxes,
  initialWeights,
}: {
  brand: string;
  initialValueAxes: unknown;
  initialWeights: unknown;
}) {
  const initial = useMemo(
    () =>
      parseInitial({
        value_axes: initialValueAxes,
        value_axis_weights: initialWeights,
      }),
    [initialValueAxes, initialWeights],
  );
  const [brandAxes, setBrandAxes] = useState<BrandValueAxis[]>(initial.brand_axes);
  const [weights, setWeights] = useState<Record<string, number>>(
    initial.universal_weights,
  );
  const [candidates, setCandidates] = useState<AxisCandidate[] | null>(null);
  const [busy, setBusy] = useState<"save" | "recommend" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const dirty =
    JSON.stringify({ brand_axes: brandAxes, universal_weights: weights }) !==
    JSON.stringify(initial);

  function setAxisWeight(id: string, weight: number, isBrand: boolean) {
    if (isBrand) {
      setBrandAxes((current) =>
        current.map((axis) => (axis.id === id ? { ...axis, weight } : axis)),
      );
    } else {
      setWeights((current) => ({ ...current, [id]: weight }));
    }
  }

  function adoptCandidate(candidate: AxisCandidate) {
    if (brandAxes.length >= MAX_BRAND_AXES) {
      setError(`브랜드 축은 최대 ${MAX_BRAND_AXES}개까지 확정할 수 있습니다.`);
      return;
    }
    if (brandAxes.some((axis) => axis.id === candidate.id)) return;
    const { valid: _valid, ...axis } = candidate;
    setBrandAxes((current) => [...current, axis]);
    setError(null);
  }

  function removeAxis(id: string) {
    setBrandAxes((current) => current.filter((axis) => axis.id !== id));
  }

  async function recommend() {
    setBusy("recommend");
    setError(null);
    try {
      const response = await fetch(
        `/api/brands/${encodeURIComponent(brand)}/value-axes/recommend`,
        { method: "POST" },
      );
      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        candidates?: AxisCandidate[];
        error?: string;
      };
      if (!response.ok || !payload.candidates) {
        throw new Error(payload.error || "axis_recommend_failed");
      }
      setCandidates(payload.candidates);
      setNotice(null);
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message === "axis_recommend_unavailable"
          ? "서버의 Anthropic 연결을 확인해야 후보 추천을 실행할 수 있습니다."
          : "후보 추천에 실패했습니다. 팩트북·브랜드 설정을 확인한 뒤 다시 시도해 주세요.",
      );
    } finally {
      setBusy(null);
    }
  }

  async function save() {
    setBusy("save");
    setError(null);
    try {
      const response = await fetch(
        `/api/brands/${encodeURIComponent(brand)}/value-axes`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ brand_axes: brandAxes, universal_weights: weights }),
        },
      );
      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };
      if (!response.ok || !payload.ok) {
        throw new Error(payload.error || "value_axes_write_failed");
      }
      setNotice("가치 축을 저장했습니다. 다음 질문셋 생성부터 이 축이 적용됩니다.");
    } catch {
      setError("저장에 실패했습니다. 잠시 후 다시 시도해 주세요.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="rounded-2xl bg-white p-5 ring-1 ring-ink-100">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-1.5 text-[16px] font-bold tracking-tight text-ink-900">
            <Compass className="h-4 w-4 text-accent" /> 가치 축
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-ink-500">
            AI 질문셋의 뼈대 — 보편 5축은 고정이고, 브랜드 축은 팩트북 근거로
            도출한 후보에서 담당자가 확정합니다. 사업 중요도는 질문 수 배분에
            반영됩니다.
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          <button
            type="button"
            onClick={recommend}
            disabled={busy !== null}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-violet-50 px-3 text-xs font-semibold text-violet-700 transition hover:bg-violet-100 disabled:opacity-40"
          >
            {busy === "recommend" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
            축 후보 추천
          </button>
          <button
            type="button"
            onClick={save}
            disabled={!dirty || busy !== null}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-semibold text-white transition hover:bg-teal-600 disabled:opacity-40"
          >
            {busy === "save" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            저장
          </button>
        </div>
      </div>

      {notice || error ? (
        <div
          className={`mt-3 rounded-lg px-3 py-2 text-xs ${
            error ? "bg-rose-50 text-rose-700" : "bg-teal-50 text-teal-700"
          }`}
        >
          {error ?? notice}
        </div>
      ) : null}

      <div className="mt-4 grid gap-2">
        {UNIVERSAL_AXES.map((axis) => (
          <AxisRow
            key={axis.id}
            label={axis.label}
            kindLabel="보편"
            kindTone="bg-ink-100 text-ink-500"
            description={axis.description}
            weight={weights[axis.id] ?? 2}
            onWeight={(weight) => setAxisWeight(axis.id, weight, false)}
          />
        ))}
        {brandAxes.map((axis) => (
          <AxisRow
            key={axis.id}
            label={axis.label}
            kindLabel="브랜드"
            kindTone="bg-ink-100 text-ink-500"
            description={axis.description}
            evidence={axis.evidence}
            weight={axis.weight}
            onWeight={(weight) => setAxisWeight(axis.id, weight, true)}
            onRemove={() => removeAxis(axis.id)}
          />
        ))}
        {brandAxes.length === 0 ? (
          <div className="rounded-xl bg-ink-50 px-4 py-3 text-xs text-ink-500">
            아직 확정된 브랜드 축이 없습니다. &ldquo;축 후보 추천&rdquo;으로
            팩트북 기반 후보를 받아 3개 안팎을 확정해 주세요.
          </div>
        ) : null}
      </div>

      {candidates ? (
        <div className="mt-4 rounded-2xl bg-violet-50/60 p-4">
          <div className="text-xs font-semibold text-violet-800">
            추천 후보 {candidates.length}개 — 근거를 확인하고 채택하세요
          </div>
          <div className="mt-2 grid gap-2">
            {candidates.map((candidate) => {
              const adopted = brandAxes.some((axis) => axis.id === candidate.id);
              return (
                <div
                  key={candidate.id}
                  className="flex flex-wrap items-start gap-3 rounded-xl bg-white px-3.5 py-3 ring-1 ring-violet-100"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-ink-900">
                        {candidate.label}
                      </span>
                      {!candidate.valid ? (
                        <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700">
                          형식 확인 필요
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-0.5 text-xs leading-relaxed text-ink-600">
                      {candidate.description}
                    </p>
                    {candidate.evidence ? (
                      <p className="mt-1 text-[11px] leading-relaxed text-violet-700/80">
                        근거: {candidate.evidence}
                      </p>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    onClick={() => adoptCandidate(candidate)}
                    disabled={adopted || !candidate.valid}
                    className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-violet-700 px-2.5 text-[11px] font-semibold text-white transition hover:bg-violet-800 disabled:opacity-40"
                  >
                    <Plus className="h-3 w-3" /> {adopted ? "채택됨" : "채택"}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function AxisRow({
  label,
  kindLabel,
  kindTone,
  description,
  evidence,
  weight,
  onWeight,
  onRemove,
}: {
  label: string;
  kindLabel: string;
  kindTone: string;
  description: string;
  evidence?: string;
  weight: number;
  onWeight: (weight: number) => void;
  onRemove?: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-xl bg-ink-50/60 px-3.5 py-2.5">
      <span className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${kindTone}`}>
        {kindLabel}
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-semibold text-ink-800">{label}</div>
        <div className="truncate text-[11px] text-ink-500">
          {description}
          {evidence ? <span className="text-ink-400"> · 근거: {evidence}</span> : null}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <span className="mr-1 text-[10px] text-ink-400">사업 중요도</span>
        {[1, 2, 3].map((value) => (
          <button
            key={value}
            type="button"
            onClick={() => onWeight(value)}
            className={`h-7 rounded-md px-2 text-[11px] font-semibold transition ${
              weight === value
                ? "bg-ink-900 text-white"
                : "bg-white text-ink-500 hover:bg-ink-100"
            }`}
          >
            {WEIGHT_LABELS[value]}
          </button>
        ))}
        {onRemove ? (
          <button
            type="button"
            onClick={onRemove}
            className="ml-1 flex h-7 w-7 items-center justify-center rounded-md text-ink-400 transition hover:bg-rose-50 hover:text-rose-600"
            aria-label="축 삭제"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>
    </div>
  );
}
