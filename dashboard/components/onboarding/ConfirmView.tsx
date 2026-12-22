"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { CheckCircle2, Loader2, ShieldCheck } from "lucide-react";
import { Card } from "@/components/primitives/Card";
import {
  BUSINESS_TYPE_LABELS,
  MeasurementDesignSchema,
  ONBOARDING_STATUS_LABELS,
  type MeasurementDesign,
  type OnboardingView,
} from "@/lib/onboarding/contracts";

/**
 * 운영자 확정 화면 — 고객의 사실 답변을 측정 설계(경쟁사·가치 축·지역 tier)로
 * 번역한다. 여기서 만든 measurement_design 이 생성 CLI(onboard-generate.ts)의
 * 입력이 된다. 세부 조정(경쟁사 CRUD·축 추천)은 생성 후 기존 /brands 도구에서.
 */

function parseLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function parseCompetitors(text: string): MeasurementDesign["competitors"] {
  return parseLines(text).map((line) => {
    const [name, keywords = ""] = line.split("|");
    return {
      name: name.trim(),
      keywords: keywords
        .split(",")
        .map((keyword) => keyword.trim())
        .filter(Boolean),
    };
  });
}

function parseTiers(text: string): MeasurementDesign["location_tiers"] {
  return parseLines(text).map((line) => {
    const [name = "", type = "", weight = "1"] = line.split("|").map((part) => part.trim());
    return { name, type, weight: Math.max(1, parseInt(weight, 10) || 1) };
  });
}

export function ConfirmView({
  brand,
  state,
}: {
  brand: string;
  state: OnboardingView;
}) {
  const design = state.measurement_design;
  const [category, setCategory] = useState(design?.category ?? "");
  const [keywordsText, setKeywordsText] = useState((design?.brand_keywords ?? []).join("\n"));
  const [competitorsText, setCompetitorsText] = useState(
    (design?.competitors ?? [])
      .map((competitor) => `${competitor.name} | ${competitor.keywords.join(", ")}`)
      .join("\n"),
  );
  const [tiersText, setTiersText] = useState(
    (design?.location_tiers ?? [])
      .map((tier) => `${tier.name} | ${tier.type} | ${tier.weight}`)
      .join("\n"),
  );
  const [axesJson, setAxesJson] = useState(
    design?.value_axes?.length ? JSON.stringify(design.value_axes, null, 2) : "",
  );
  const [notes, setNotes] = useState(design?.notes ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const answersByKey = useMemo(
    () => new Map((state.customer_answers?.items ?? []).map((item) => [item.key, item])),
    [state.customer_answers],
  );

  if (state.status !== "operator_confirming" && state.status !== "submitted") {
    return (
      <Card className="p-6">
        <h1 className="text-lg font-semibold">운영자 확정</h1>
        <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-300">
          현재 상태({ONBOARDING_STATUS_LABELS[state.status]})에서는 확정 단계가
          아닙니다.
          {state.status === "generating" ? (
            <>
              {" "}다음 단계:{" "}
              <code className="rounded bg-zinc-100 px-1.5 py-0.5 text-xs dark:bg-zinc-800">
                tsx scripts/onboard-generate.ts --brand {brand}
              </code>
            </>
          ) : null}
        </p>
      </Card>
    );
  }

  async function confirm() {
    setBusy(true);
    setError(null);
    let axes: unknown = [];
    if (axesJson.trim()) {
      try {
        axes = JSON.parse(axesJson);
      } catch {
        setError("가치 축 JSON 파싱 실패 — 형식을 확인하세요.");
        setBusy(false);
        return;
      }
    }
    const candidate = {
      category: category.trim(),
      competitors: parseCompetitors(competitorsText),
      location_tiers: parseTiers(tiersText),
      value_axes: axes,
      brand_keywords: parseLines(keywordsText),
      notes: notes.trim(),
    };
    const parsed = MeasurementDesignSchema.safeParse(candidate);
    if (!parsed.success) {
      setError(`측정 설계 검증 실패: ${parsed.error.issues[0]?.path.join(".")} — ${parsed.error.issues[0]?.message}`);
      setBusy(false);
      return;
    }
    try {
      const response = await fetch(
        `/api/brands/${encodeURIComponent(brand)}/onboarding/confirm`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ version: state.version, measurement_design: parsed.data }),
        },
      );
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(body?.error ?? "confirm_failed");
      }
      setDone(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <Card className="p-5">
        <h1 className="flex items-center gap-2 text-lg font-semibold">
          <ShieldCheck size={18} className="text-amber-600" /> 운영자 확정 — 측정 설계 번역
        </h1>
        <p className="mt-1 text-sm text-zinc-500">
          유형: {state.business_type ? BUSINESS_TYPE_LABELS[state.business_type] : "미분류"}
          {state.research?.business_type_reason
            ? ` — ${state.research.business_type_reason}`
            : null}
        </p>
      </Card>

      <Card className="p-5">
        <h2 className="text-base font-semibold">고객 답변 검토</h2>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[640px] text-sm">
            <thead>
              <tr className="border-b border-zinc-200 text-left text-xs text-zinc-500 dark:border-zinc-700">
                <th className="py-2 pr-3 font-medium">항목</th>
                <th className="py-2 pr-3 font-medium">웹 조사</th>
                <th className="py-2 font-medium">고객 답변</th>
              </tr>
            </thead>
            <tbody>
              {(state.research?.items ?? []).map((item) => {
                const answer = answersByKey.get(item.key);
                return (
                  <tr
                    key={item.key}
                    className="border-b border-zinc-100 align-top dark:border-zinc-800"
                  >
                    <td className="py-2 pr-3 font-medium">{item.label}</td>
                    <td className="py-2 pr-3 text-zinc-600 dark:text-zinc-300">
                      {item.status === "confirmed" ? item.value.join(" / ") : "—"}
                    </td>
                    <td className="py-2">
                      {answer ? (
                        <span
                          className={
                            answer.resolution === "confirmed"
                              ? "text-emerald-600"
                              : "text-amber-700 dark:text-amber-400"
                          }
                        >
                          {answer.resolution === "confirmed"
                            ? "확인함"
                            : answer.value.join(" / ") || "—"}
                          {answer.note ? ` (${answer.note})` : null}
                        </span>
                      ) : (
                        <span className="text-zinc-400">무응답</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {state.customer_answers?.strengths_text ? (
          <p className="mt-3 text-sm">
            <span className="font-medium">강점(고객 서술):</span>{" "}
            {state.customer_answers.strengths_text}
          </p>
        ) : null}
        {state.customer_answers?.competition_text ? (
          <p className="mt-1 text-sm">
            <span className="font-medium">경쟁 인식(고객 서술):</span>{" "}
            {state.customer_answers.competition_text}
          </p>
        ) : null}
        {state.customer_answers?.differentiators_confirmed?.length ? (
          <p className="mt-1 text-sm">
            <span className="font-medium">고객이 확인한 차별점:</span>{" "}
            {state.customer_answers.differentiators_confirmed.join(", ")}
          </p>
        ) : null}
      </Card>

      <Card className="p-5">
        <h2 className="text-base font-semibold">측정 설계</h2>
        <p className="mt-0.5 text-xs text-zinc-500">
          고객 답변을 측정 가능한 설계로 번역합니다. 생성 후 세부 조정은{" "}
          <Link href={`/${brand}/brands`} className="text-accent hover:underline">
            브랜드 설정
          </Link>
          에서.
        </p>
        <div className="mt-3 space-y-4 text-sm">
          <div>
            <label className="font-medium">카테고리 (짧은 소비자 언어 — 질문 문장에 삽입됨)</label>
            <input
              className="mt-1.5 w-full rounded-md border border-zinc-300 bg-white p-2 dark:border-zinc-600 dark:bg-zinc-900"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder="예) 법률 서비스"
            />
          </div>
          <div>
            <label className="font-medium">자사 키워드 (줄당 1개)</label>
            <textarea
              className="mt-1.5 w-full rounded-md border border-zinc-300 bg-white p-2 font-mono text-xs dark:border-zinc-600 dark:bg-zinc-900"
              rows={4}
              value={keywordsText}
              onChange={(e) => setKeywordsText(e.target.value)}
              placeholder={"법률사무소 한결\n한결 법률사무소\n김한결 변호사"}
            />
          </div>
          <div>
            <label className="font-medium">경쟁사 (줄당 1개: 이름 | 키워드, 키워드)</label>
            <textarea
              className="mt-1.5 w-full rounded-md border border-zinc-300 bg-white p-2 font-mono text-xs dark:border-zinc-600 dark:bg-zinc-900"
              rows={4}
              value={competitorsText}
              onChange={(e) => setCompetitorsText(e.target.value)}
              placeholder={"법무법인 YK | 법무법인 YK, YK법률사무소\n법무법인 대륜 | 법무법인 대륜"}
            />
          </div>
          <div>
            <label className="font-medium">
              지역 tier (줄당 1개: 이름 | type | weight — 일반론 슬롯은 이름 비우고 type=none)
            </label>
            <textarea
              className="mt-1.5 w-full rounded-md border border-zinc-300 bg-white p-2 font-mono text-xs dark:border-zinc-600 dark:bg-zinc-900"
              rows={4}
              value={tiersText}
              onChange={(e) => setTiersText(e.target.value)}
              placeholder={" | none | 13\n마포 | district | 3\n애오개역 | station | 2"}
            />
          </div>
          <div>
            <label className="font-medium">브랜드 가치 축 (JSON, 최대 5개 — 비우면 보편 5축만)</label>
            <textarea
              className="mt-1.5 w-full rounded-md border border-zinc-300 bg-white p-2 font-mono text-xs dark:border-zinc-600 dark:bg-zinc-900"
              rows={6}
              value={axesJson}
              onChange={(e) => setAxesJson(e.target.value)}
              placeholder={'[{"id": "direct_access", "label": "변호사 직접·심야 응대", "description": "...", "evidence": "리뷰 9/29건", "keywords": ["직접 상담"], "weight": 3}]'}
            />
          </div>
          <div>
            <label className="font-medium">메모 (생성 CLI 참고용)</label>
            <textarea
              className="mt-1.5 w-full rounded-md border border-zinc-300 bg-white p-2 dark:border-zinc-600 dark:bg-zinc-900"
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>
        </div>
      </Card>

      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={confirm}
          disabled={busy || done}
          className="inline-flex items-center gap-2 rounded-md bg-amber-600 px-4 py-2 text-sm font-medium text-white hover:bg-amber-700 disabled:opacity-50"
        >
          {busy ? <Loader2 size={15} className="animate-spin" /> : <ShieldCheck size={15} />}
          확정하고 생성 단계로
        </button>
        {done ? (
          <span className="inline-flex items-center gap-1 text-sm text-emerald-600">
            <CheckCircle2 size={15} /> 확정됨 — 로컬에서{" "}
            <code className="rounded bg-zinc-100 px-1.5 py-0.5 text-xs dark:bg-zinc-800">
              tsx scripts/onboard-generate.ts --brand {brand}
            </code>{" "}
            실행
          </span>
        ) : null}
        {error ? <span className="text-sm text-red-600">{error}</span> : null}
      </div>
    </div>
  );
}
