"use client";

import { useMemo, useState } from "react";
import { Check, CheckCircle2, ExternalLink, Loader2, Pencil, RotateCcw, Send, X } from "lucide-react";
import { Card } from "@/components/primitives/Card";
import {
  REQUIRED_FIELDS,
  type CustomerAnswerItem,
  type OnboardingView,
  type RequiredFieldId,
  type ResearchItem,
  researchForForm,
} from "@/lib/onboarding/contracts";
import {
  customerItemLabel,
  customerQuestion,
  customerValueLines,
  formEffortNotice,
  hiddenFromCustomer,
  isRequiredAnswerKey,
  unfilledRequiredKeys,
} from "@/lib/onboarding/customer-research";
import { InquiryUpload } from "./InquiryUpload";

/**
 * 고객 확인 화면 — 3섹션.
 *  ① 조사 결과 확인/수정 (research.items 중 confirmed)
 *  ② 웹에서 못 찾은 빈칸 질문 (not_found)
 *  ③ 강점·경쟁 인식 (자유 서술 + 차별점 후보 확인)
 * 측정 설계는 제출할 때 답변에서 자동으로 만든다(lib/clinic/auto-design). 지역·진료과목·주소처럼
 * 꼭 필요한 항목이 빠져 있으면 별도 칸으로 묻는다.
 */

interface ItemDraft {
  resolution: CustomerAnswerItem["resolution"];
  text: string; // 줄 단위 value
  note: string;
}

function initialDrafts(state: OnboardingView): Record<string, ItemDraft> {
  const out: Record<string, ItemDraft> = {};
  const answered = new Map(
    (state.customer_answers?.items ?? []).map((item) => [item.key, item]),
  );
  for (const item of state.research?.items ?? []) {
    const prev = answered.get(item.key);
    if (prev) {
      out[item.key] = {
        resolution: prev.resolution,
        text: prev.value.join("\n"),
        note: prev.note,
      };
    } else {
      out[item.key] = {
        resolution: item.status === "confirmed" ? "confirmed" : "answered",
        text: item.status === "confirmed" ? item.value.join("\n") : "",
        note: "",
      };
    }
  }
  // 조사에 없던 항목(필수 칸에 적은 지역·진료과목 등)도 새로고침 뒤 잃지 않게 되살린다.
  for (const [key, prev] of answered) {
    out[key] ??= { resolution: prev.resolution, text: prev.value.join("\n"), note: prev.note };
  }
  return out;
}

/** 빈칸 질문(항목 key)별 예시 힌트 — 리서치가 붙이는 유형별 항목까지 포함. */
const MISSING_PLACEHOLDERS: Record<string, string> = {
  url: "예) https://example.com",
  platform: "예) 자사몰 / 스마트스토어 / 쿠팡",
  channels: "예) 인스타그램 @계정명 / 네이버 블로그",
  press: "예) 2024년 MBC 생방송 오늘저녁 출연 / 지역신문 인터뷰",
  products: "예) 주력 제품·서비스를 한 줄에 하나씩",
  personas: "예) 30~40대 학부모 / 직장인 등 주 고객층",
  keywords: "예) 구월동 소아한의원 / 아이 비염 한약 — 고객이 검색할 만한 말",
  timing: "예) 10월 중순까지 받고 싶어요 / 환절기(3·9월)에 문의가 몰려요 / 특별한 일정 없음",
  address: "예) 서울 ○○구 ○○로 12, 3층 (주차 가능)",
  owner_credentials: "예) 대표원장 — ○○대 졸업, ○○병원 진료과장 출신",
  booking: "예) 네이버 예약 / 전화 상담 후 방문",
  local_competitors: "예) 같은 상권의 ○○의원, ○○한의원",
  coverage_area: "예) 서울 전 지역 + 일산·분당 출장 가능",
  credentials: "예) ○○ 자격증 / 보증보험 가입 / AS 1년",
  quote_process: "예) 전화 상담 → 방문 실측 → 견적서 발송",
  sku_pricing: "예) 주력 제품 ○○ 3만원대 / 프리미엄 라인 5만원대",
  certifications: "예) KC 인증 / 특허 10-XXXXXXX",
  logistics: "예) 오후 2시 이전 주문 당일 출고 / 단순변심 무료 반품",
  // AI 오답 감시 기준 항목 — 진료시간 예시는 기준 파서(fact_watch/normalize.py)가 읽는 형식이다.
  phone: "예) 02-123-4567",
  hours: "예) 평일 10:00~19:00 / 토요일 10:00~14:00 / 일요일·공휴일 휴진 / 점심 13:00~14:00",
  staff: "예) 홍길동 대표원장 / 김철수 원장(피부과 전문의)",
  diagnosis_mix:
    "예) 그대로 진행해주세요 / 이혼·상속을 15%로 올리고 마약은 빼주세요 / 부동산 40 · 성범죄 25 · 사기 20 · 형사 10 · 군형사 5",
};

function customerLabel(item: ResearchItem): string {
  return customerItemLabel(item);
}

const URL_RE = /(https?:\/\/[^\s)]+)/;

/** 값 한 줄 렌더 — "라벨: URL" 이면 라벨을 링크로, URL 만 있으면 호스트명 링크로. */
function ValueLine({ line }: { line: string }) {
  const match = line.match(URL_RE);
  if (!match) return <>{line}</>;
  const url = match[1];
  const label = line.replace(url, "").replace(/[:\-–—]\s*$/, "").trim();
  let host = url;
  try {
    host = new URL(url).hostname;
  } catch {
    // 원문 유지
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 text-accent hover:underline"
    >
      {!label ? host : label.startsWith("(") ? `${host} ${label}` : label}
      <ExternalLink size={11} />
    </a>
  );
}

function ConfirmedItemRow({
  item,
  draft,
  onChange,
}: {
  item: ResearchItem;
  draft: ItemDraft;
  onChange: (next: ItemDraft) => void;
}) {
  // 설정 화면 관례를 따른다: 보기 → ✎ 수정 → (제자리 편집) → 저장/취소.
  // 기본값이 곧 "맞습니다"이고, 고친 항목만 '수정됨'으로 표시된다.
  const [editing, setEditing] = useState(false);
  const [buffer, setBuffer] = useState("");
  const original = customerValueLines(item.value).join("\n");
  const corrected = draft.resolution === "corrected";
  const displayLines = (corrected ? draft.text : original)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const question = customerQuestion(item);

  function startEdit() {
    setBuffer(corrected ? draft.text : original);
    setEditing(true);
  }

  function save() {
    const next = buffer
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .join("\n");
    if (!next || next === original) {
      onChange({ ...draft, resolution: "confirmed", text: original });
    } else {
      onChange({ ...draft, resolution: "corrected", text: next });
    }
    setEditing(false);
  }

  function revert() {
    onChange({ ...draft, resolution: "confirmed", text: original });
    setEditing(false);
  }

  return (
    <div className="border-b border-zinc-100 py-3 last:border-b-0 dark:border-zinc-800">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-sm font-medium">
            {customerLabel(item)}
            {corrected && !editing ? (
              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-700">
                수정됨
              </span>
            ) : null}
          </div>
          {editing ? (
            <textarea
              autoFocus
              className="mt-1 w-full resize-none rounded-md border border-accent bg-white px-2 py-1 text-sm leading-6 text-zinc-700 outline-none dark:bg-zinc-900 dark:text-zinc-200"
              rows={Math.max(1, buffer.split("\n").length)}
              value={buffer}
              onChange={(e) => setBuffer(e.target.value)}
              placeholder="정확한 내용을 한 줄에 하나씩 적어주세요"
            />
          ) : (
            <ul className="mt-1 space-y-0.5 text-sm leading-6 text-zinc-600 dark:text-zinc-300">
              {displayLines.map((value) => (
                <li key={value}>
                  <ValueLine line={value} />
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1 text-xs">
          {editing ? (
            <>
              <button
                type="button"
                onClick={save}
                className="inline-flex items-center gap-1 rounded-md bg-accent px-2.5 py-1.5 font-medium text-white transition hover:opacity-90"
              >
                <Check size={13} /> 저장
              </button>
              <button
                type="button"
                onClick={() => setEditing(false)}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-300 px-2.5 py-1.5 text-zinc-600 hover:bg-zinc-50 dark:border-zinc-600 dark:text-zinc-300 dark:hover:bg-zinc-800"
              >
                <X size={13} /> 취소
              </button>
            </>
          ) : (
            <>
              {corrected ? (
                <button
                  type="button"
                  onClick={revert}
                  className="inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300"
                  title="조사 결과로 되돌리기"
                >
                  <RotateCcw size={13} /> 원래대로
                </button>
              ) : null}
              <button
                type="button"
                onClick={startEdit}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-300 px-2.5 py-1.5 text-zinc-600 hover:bg-zinc-50 dark:border-zinc-600 dark:text-zinc-300 dark:hover:bg-zinc-800"
              >
                <Pencil size={13} /> 수정
              </button>
            </>
          )}
        </div>
      </div>
      {question ? (
        <div className="mt-2 rounded-md bg-zinc-50 p-2.5 dark:bg-zinc-800/60">
          <p className="whitespace-pre-line text-xs leading-5 text-zinc-600 dark:text-zinc-300">
            {question}
          </p>
          <textarea
            className="mt-1.5 w-full rounded-md border border-zinc-300 bg-white p-2 text-sm dark:border-zinc-600 dark:bg-zinc-900"
            rows={2}
            value={draft.note}
            onChange={(e) => onChange({ ...draft, note: e.target.value })}
            placeholder="답변을 적어주세요 (모르면 비워두셔도 됩니다)"
          />
        </div>
      ) : null}
    </div>
  );
}

function RequiredMark() {
  return <span className="ml-1.5 rounded-full bg-red-50 px-1.5 py-0.5 align-middle text-[11px] font-medium text-red-600 dark:bg-red-500/10 dark:text-red-300">필수</span>;
}

function RequiredHint() {
  return <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-300">필수 항목입니다. 이 칸을 채워야 제출할 수 있어요.</p>;
}

export function OnboardingForm({
  brand,
  state,
  missingRequired = [],
  present = false,
}: {
  brand: string;
  state: OnboardingView;
  missingRequired?: RequiredFieldId[];
  present?: boolean;
}) {
  const research = researchForForm(state); // 자동 조사 실패 시 빈 조사 — 질문 칸만 열린다
  const [drafts, setDrafts] = useState<Record<string, ItemDraft>>(() => initialDrafts(state));
  const [strengths, setStrengths] = useState(state.customer_answers?.strengths_text ?? "");
  const [competition, setCompetition] = useState(
    state.customer_answers?.competition_text ?? "",
  );
  const [confirmedDiffs, setConfirmedDiffs] = useState<string[]>(
    state.customer_answers?.differentiators_confirmed ?? [],
  );
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(state.version);
  const [missing, setMissing] = useState<RequiredFieldId[]>(missingRequired);
  const [done, setDone] = useState(false);
  const [notice, setNotice] = useState<string | null>(
    state.status === "submitted" ? "제출되었습니다. 수정 후 다시 제출할 수도 있어요." : null,
  );
  const [error, setError] = useState<string | null>(null);

  const confirmedItems = useMemo(
    () =>
      (research?.items ?? []).filter(
        (item) => item.status === "confirmed" && !hiddenFromCustomer(item),
      ),
    [research],
  );
  const missingItems = useMemo(
    () =>
      (research?.items ?? []).filter(
        (item) => item.status === "not_found" && !hiddenFromCustomer(item),
      ),
    [research],
  );

  // 조사 항목으로 이미 빈칸이 뜬 key 는 그 칸을 쓰고, 나머지만 별도 칸을 연다.
  const requiredFields = useMemo(() => {
    const shown = new Set(missingItems.map((item) => item.key));
    return REQUIRED_FIELDS.filter(
      (field) => missing.includes(field.id) && !shown.has(field.answerKey),
    );
  }, [missing, missingItems]);

  // 필수 칸이 비었는지 입력 단계에서 바로 알려 준다(서버 검증과 같은 대체 근거). 제출을 눌러 본 뒤부터 빨간 안내를 띄운다.
  const [attempted, setAttempted] = useState(false);
  const unfilled = useMemo(
    () => new Set(unfilledRequiredKeys(Object.fromEntries(Object.entries(drafts).map(([key, draft]) => [key, draft.text])))),
    [drafts],
  );
  const effortNotice = formEffortNotice({
    questions: confirmedItems.filter((item) => customerQuestion(item)).length,
    missing: missingItems.length,
    required: requiredFields.length,
  });

  function setDraft(key: string, next: ItemDraft) {
    setDrafts((prev) => ({ ...prev, [key]: next }));
  }

  async function submit() {
    // 서버가 필수로 막는 칸이 비어 있으면 보내기 전에 어디가 비었는지 바로 알려 준다.
    const shownKeys = new Set([...missingItems.map((item) => item.key), ...requiredFields.map((field) => field.answerKey)]);
    const blocking = [...unfilled].filter((key) => shownKeys.has(key));
    if (blocking.length > 0) {
      setAttempted(true);
      setNotice(null);
      setError("꼭 필요한 칸이 비어 있습니다. 빨간 안내가 있는 칸을 채워 주세요.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    const items: CustomerAnswerItem[] = Object.entries(drafts)
      .map(([key, draft]) => ({
        key,
        resolution: draft.resolution,
        value: draft.text
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(0, 30),
        note: draft.note.trim(),
      }))
      // 빈칸 질문에 답이 없으면 항목 자체를 생략 (모름/해당없음).
      .filter((item) => item.resolution !== "answered" || item.value.length > 0);
    try {
      const response = await fetch(
        `/api/brands/${encodeURIComponent(brand)}/onboarding/submit`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            version,
            answers: {
              items,
              strengths_text: strengths.trim(),
              competition_text: competition.trim(),
              differentiators_confirmed: confirmedDiffs,
            },
          }),
        },
      );
      const body = await response.json().catch(() => ({}));
      if (response.status === 422 && Array.isArray(body?.missing)) {
        setMissing(body.missing);
        if (body?.state?.version) setVersion(body.state.version);
        setError(
          `측정을 시작하려면 다음 정보가 필요합니다: ${(body.missing_labels ?? []).join(", ")}. 위 칸을 채워 다시 제출해주세요.`,
        );
        return;
      }
      if (!response.ok) {
        throw new Error(
          body?.error === "onboarding_transition_conflict"
            ? "다른 곳에서 상태가 바뀌었습니다 — 새로고침 후 다시 시도해주세요."
            : "제출에 실패했습니다. 잠시 후 다시 시도해주세요.",
        );
      }
      setMissing([]);
      setDone(true);
      if (present) window.location.replace(`/${brand}/prompts`);
      setNotice(
        (body?.warnings ?? []).includes("no_competitors")
          ? "제출되었습니다. 경쟁 병원을 찾지 못해 병원 비교 질문 없이 측정합니다. 질문이 준비되면 메일로 알려드릴게요."
          : "제출되었습니다. 측정 질문을 만들고 있어요. 준비되면 메일로 알려드릴게요.",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (!research) {
    return (
      <Card className="p-6 text-sm text-zinc-600 dark:text-zinc-300">
        조사 결과가 아직 준비되지 않았습니다. 잠시 후 새로고침해주세요.
      </Card>
    );
  }

  // 비어 있는 섹션은 그리지 않으므로 번호도 보이는 순서대로 매긴다.
  const missingNumber = confirmedItems.length > 0 ? 2 : 1;
  const strengthsNumber = missingItems.length > 0 ? missingNumber + 1 : missingNumber;

  return (
    <div className="space-y-5">
      <Card className="p-5">
        <h1 className="text-lg font-semibold">사전 조사 결과를 확인해주세요</h1>
        <p className="mt-1 text-sm text-zinc-500">
          저희가 공개된 정보를 먼저 조사했습니다. 맞는지 확인해주시고, 틀린 것만
          고쳐주시면 됩니다. 항목 아래 질문은 아는 범위에서만 답해주세요. {effortNotice}
        </p>
      </Card>

      {confirmedItems.length > 0 ? (
        <Card className="p-5">
          <h2 className="text-base font-semibold">1. 조사로 확인한 정보</h2>
          <p className="mt-0.5 text-xs text-zinc-500">
            틀린 항목은 <b>수정</b> 버튼으로 고쳐주시고, 항목 아래 질문에는 짧게 답해주세요.
          </p>
          <div className="mt-3">
            {confirmedItems.map((item) => (
              <ConfirmedItemRow
                key={item.key}
                item={item}
                draft={drafts[item.key]}
                onChange={(next) => setDraft(item.key, next)}
              />
            ))}
          </div>
        </Card>
      ) : null}

      {missingItems.length > 0 ? (
        <Card className="p-5">
          <h2 className="text-base font-semibold">{missingNumber}. 확인이 필요한 정보</h2>
          <p className="mt-0.5 text-xs text-zinc-500">
            공개 정보에서 찾지 못한 항목입니다.{" "}
            {missingItems.some((item) => isRequiredAnswerKey(item.key))
              ? "‘필수’ 표시가 있는 칸은 꼭 채워 주세요. 나머지는 모르면 비워두셔도 됩니다."
              : "아는 범위에서 채워주세요 — 없으면 비워두셔도 됩니다."}
          </p>
          <div className="mt-3 space-y-4">
            {missingItems.map((item) => (
              <div key={item.key}>
                <label className="text-sm font-medium">
                  {customerLabel(item)}
                  {isRequiredAnswerKey(item.key) ? <RequiredMark /> : null}
                </label>
                {customerQuestion(item) ? (
                  <p className="mt-1 whitespace-pre-line text-xs leading-5 text-zinc-600 dark:text-zinc-300">
                    {customerQuestion(item)}
                  </p>
                ) : null}
                {customerValueLines(item.value).length > 0 ? (
                  <ul className="mt-1 space-y-0.5 rounded-md bg-zinc-50 p-2 text-xs leading-5 text-zinc-500 dark:bg-zinc-800/60 dark:text-zinc-400">
                    {customerValueLines(item.value).map((line) => (
                      <li key={line}>
                        <ValueLine line={line} />
                      </li>
                    ))}
                  </ul>
                ) : null}
                <textarea
                  className="mt-1.5 w-full rounded-md border border-zinc-300 bg-white p-2 text-sm dark:border-zinc-600 dark:bg-zinc-900"
                  rows={2}
                  value={drafts[item.key]?.text ?? ""}
                  onChange={(e) =>
                    setDraft(item.key, {
                      ...(drafts[item.key] ?? { resolution: "answered", note: "" }),
                      resolution: "answered",
                      text: e.target.value,
                    })
                  }
                  placeholder={MISSING_PLACEHOLDERS[item.key] ?? "아는 범위에서 한 줄에 하나씩 적어주세요"}
                />
                {attempted && unfilled.has(item.key) ? <RequiredHint /> : null}
              </div>
            ))}
          </div>
        </Card>
      ) : null}

      {requiredFields.length > 0 ? (
        <Card className="p-5">
          <h2 className="text-base font-semibold">꼭 필요한 정보</h2>
          <p className="mt-0.5 text-xs text-zinc-500">
            AI에게 물어볼 질문을 만들려면 아래 정보가 있어야 합니다.
          </p>
          <div className="mt-3 space-y-4">
            {requiredFields.map((field) => (
              <div key={field.id}>
                <label className="text-sm font-medium">
                  {field.label}
                  {isRequiredAnswerKey(field.answerKey) || field.id === "brand_name" ? <RequiredMark /> : null}
                </label>
                <input
                  className="mt-1.5 w-full rounded-md border border-zinc-300 bg-white p-2 text-sm dark:border-zinc-600 dark:bg-zinc-900"
                  value={drafts[field.answerKey]?.text ?? ""}
                  onChange={(e) =>
                    setDraft(field.answerKey, {
                      resolution: "answered",
                      note: "",
                      text: e.target.value,
                    })
                  }
                  placeholder={field.placeholder}
                />
                {attempted && unfilled.has(field.answerKey) ? <RequiredHint /> : null}
              </div>
            ))}
          </div>
        </Card>
      ) : null}

      <Card className="p-5">
        <h2 className="text-base font-semibold">{strengthsNumber}. 강점과 경쟁에 대해 알려주세요</h2>
        <div className="mt-3 space-y-4">
          {research.differentiator_candidates.length > 0 ? (
            <div>
              <div className="text-sm font-medium">
                후기·리뷰에서 이런 강점이 보였습니다 — 맞는 것을 골라주세요
              </div>
              <div className="mt-2 space-y-2">
                {research.differentiator_candidates.map((candidate) => {
                  const checked = confirmedDiffs.includes(candidate.label);
                  return (
                    <label
                      key={candidate.label}
                      className="flex cursor-pointer items-start gap-2 rounded-md border border-zinc-200 p-2.5 text-sm hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setConfirmedDiffs((prev) =>
                            checked
                              ? prev.filter((label) => label !== candidate.label)
                              : [...prev, candidate.label],
                          )
                        }
                        className="mt-0.5"
                      />
                      <span>
                        <span className="font-medium">{candidate.label}</span>
                        {candidate.evidence ? (
                          <span className="mt-0.5 block text-xs text-zinc-500">
                            근거: {candidate.evidence}
                          </span>
                        ) : null}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          ) : null}
          <div>
            <label className="text-sm font-medium">
              고객들이 왜 여러분을 찾는다고 생각하시나요?
            </label>
            <textarea
              className="mt-1.5 w-full rounded-md border border-zinc-300 bg-white p-2 text-sm dark:border-zinc-600 dark:bg-zinc-900"
              rows={3}
              value={strengths}
              onChange={(e) => setStrengths(e.target.value)}
              placeholder="예) 대표가 직접 상담해서 재방문이 많아요 / 후기 평점이 높은 편이에요"
            />
          </div>
          <div>
            <label className="text-sm font-medium">
              경쟁상대로 의식하는 병원이 있나요? (없으면 비워두셔도 됩니다)
            </label>
            <textarea
              className="mt-1.5 w-full rounded-md border border-zinc-300 bg-white p-2 text-sm dark:border-zinc-600 dark:bg-zinc-900"
              rows={3}
              value={competition}
              onChange={(e) => setCompetition(e.target.value)}
              placeholder={"병원 이름만 한 줄에 하나씩 적어주세요\n예) 튼튼내과"}
            />
          </div>
        </div>
      </Card>

      {/* 선택 첨부 — 병원별 플래그가 꺼져 있으면 아무것도 그리지 않고, 제출과는 독립이다 */}
      <InquiryUpload brand={brand} />

      <div className="flex items-center justify-end gap-3">
        {notice ? (
          <span className="inline-flex items-center gap-1 text-sm text-emerald-600">
            <CheckCircle2 size={15} /> {notice}
          </span>
        ) : null}
        {error ? <span className="text-sm text-red-600">{error}</span> : null}
        <button
          type="button"
          onClick={submit}
          disabled={busy || done}
          className="inline-flex items-center gap-2 rounded-md bg-accent px-4 py-2 text-sm font-medium text-white transition hover:opacity-90 disabled:opacity-50"
        >
          {busy ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
          {state.status === "submitted" ? "수정해서 다시 제출" : "제출하기"}
        </button>
      </div>
    </div>
  );
}
