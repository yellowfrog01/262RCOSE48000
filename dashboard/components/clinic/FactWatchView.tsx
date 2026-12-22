"use client";

import { useMemo, useState, type ReactNode } from "react";
import { EyeOff, Loader2, RotateCcw, Save, ShieldAlert } from "lucide-react";
import { Card } from "@/components/primitives/Card";
import { Pill } from "@/components/primitives/Pill";
import { engineLabel } from "@/lib/engines";
import { koFullDate, koMonthDayTime } from "@/lib/format-ko";
import {
  FACT_DISMISS_NOTE_MAX,
  FACT_KIND_LABELS,
  FACT_NO_REF_NOTE_LABELS,
  FACT_REFERENCE_SOURCE_LABELS,
  FACT_REFERENCE_STATE_LABELS,
  FACT_WATCH_NOT_READY_TEXT,
  FACT_WATCH_PENDING_TEXT,
  FACT_WATCH_RECHECK_NOTICE,
  OPERATOR_FACT_MAX_LINES,
  OPERATOR_FACT_MAX_LINE_LENGTH,
  type FactClaim,
  type FactDismissal,
  type FactFinding,
  type OperatorFactKey,
} from "@/lib/clinic/fact-watch-contracts";
import {
  draftsFromOperatorFacts,
  factsFromDrafts,
  fieldLabel,
  referenceRows,
  summarizeFactWatch,
  type FactWatchSummary,
} from "@/lib/clinic/fact-watch-view";
import type { FactWatchData, FactWatchOnboarding } from "@/lib/clinic/fact-watch";

/**
 * AI 오답 감시 — 운영자 화면. 저장된 결과(findings)를 보여 주고, 숨김과 기준(operator_facts)만 쓴다.
 * 인용문·질문·AI 가 말한 값은 외부 AI 엔진이 만든 글이라 React 텍스트 노드로만 그린다(HTML·마크다운·링크 해석 없음).
 */

const TONE_CLASS: Record<FactWatchSummary["tone"], string> = {
  win: "border-teal-200 bg-teal-50/60 text-teal-900",
  loss: "border-rose-200 bg-rose-50/70 text-rose-900",
  warn: "border-amber-200 bg-amber-50/70 text-amber-900",
  neutral: "border-hairline bg-white text-ink-800",
};

function when(value: string | null): string {
  return value ? koMonthDayTime(value) : "—";
}

function Header() {
  return (
    <header>
      <div className="mb-1.5 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-accent">
        <ShieldAlert className="h-3.5 w-3.5" /> 운영자 전용
      </div>
      <h2 className="text-2xl font-semibold tracking-tight text-ink-900 dark:text-ink-50">AI 오답 감시</h2>
      <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-ink-500">
        AI 답변이 이 병원에 대해 말한 전화·주소·진료시간·의료진 등을 병원 기준과 대조한 결과입니다. 고객 화면에는 보이지 않습니다.
      </p>
    </header>
  );
}

export function FactWatchView({ brand, data }: { brand: string; data: FactWatchData }) {
  if (data.availability !== "ready") {
    return (
      <div className="space-y-6 pb-12">
        <Header />
        <Card className="border border-amber-200 bg-amber-50/70 text-sm text-amber-800">
          {data.availability === "not_ready"
            ? FACT_WATCH_NOT_READY_TEXT
            : "결과 저장소에 연결하지 못했습니다. 잠시 후 다시 열어 주세요."}
        </Card>
      </div>
    );
  }
  return <ReadyView brand={brand} data={data} />;
}

type ReadyData = Extract<FactWatchData, { availability: "ready" }>;

async function send(url: string, method: string, body?: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) throw new Error(String(payload.error ?? "request_failed"));
  return payload;
}

function errorText(code: string): string {
  switch (code) {
    case "fact_watch_version_conflict":
      return "그사이 다른 곳에서 기준 정보가 바뀌었습니다. 새로고침한 뒤 다시 저장해 주세요.";
    case "fact_watch_not_ready":
      return FACT_WATCH_NOT_READY_TEXT;
    case "onboarding_not_found":
      return "이 병원은 온보딩 기록이 없어 기준을 저장할 수 없습니다.";
    case "invalid_request":
      return `입력 형식이 맞지 않습니다(항목당 ${OPERATOR_FACT_MAX_LINES}줄, 줄당 ${OPERATOR_FACT_MAX_LINE_LENGTH}자까지).`;
    default:
      return "저장하지 못했습니다. 잠시 후 다시 시도해 주세요.";
  }
}

function ReadyView({ brand, data }: { brand: string; data: ReadyData }) {
  const api = `/api/brands/${encodeURIComponent(brand)}/fact-watch`;
  const [dismissals, setDismissals] = useState<FactDismissal[]>(data.dismissals);
  const [onboarding, setOnboarding] = useState<FactWatchOnboarding | null>(data.onboarding);
  const [drafts, setDrafts] = useState(() => draftsFromOperatorFacts(data.onboarding?.operator_facts ?? {}));
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const summary = useMemo(() => summarizeFactWatch(data.check, dismissals), [data.check, dismissals]);
  const reference = data.check?.ok ? data.check.check.reference : null;
  const rows = useMemo(() => referenceRows(reference, onboarding?.operator_facts ?? {}), [reference, onboarding]);
  const dirty =
    JSON.stringify(factsFromDrafts(drafts)) !==
    JSON.stringify(factsFromDrafts(draftsFromOperatorFacts(onboarding?.operator_facts ?? {})));

  async function hide(finding: FactFinding, note: string) {
    setBusy(`hide:${finding.finding_key}`);
    setError(null);
    try {
      const payload = await send(`${api}/dismissals`, "POST", { finding_key: finding.finding_key, note: note || undefined });
      const saved = payload.dismissal as FactDismissal;
      setDismissals((current) => [...current.filter((d) => d.finding_key !== saved.finding_key), saved]);
    } catch (cause) {
      setError(errorText(cause instanceof Error ? cause.message : ""));
    } finally {
      setBusy(null);
    }
  }

  async function unhide(key: string) {
    setBusy(`unhide:${key}`);
    setError(null);
    try {
      await send(`${api}/dismissals?finding_key=${encodeURIComponent(key)}`, "DELETE");
      setDismissals((current) => current.filter((d) => d.finding_key !== key));
    } catch (cause) {
      setError(errorText(cause instanceof Error ? cause.message : ""));
    } finally {
      setBusy(null);
    }
  }

  async function saveFacts() {
    if (!onboarding) return;
    const facts = factsFromDrafts(drafts);
    const tooLong = Object.values(facts).some(
      (lines) => lines.length > OPERATOR_FACT_MAX_LINES || lines.some((line) => line.length > OPERATOR_FACT_MAX_LINE_LENGTH),
    );
    if (tooLong) {
      setError(errorText("invalid_request"));
      return;
    }
    setBusy("facts");
    setError(null);
    try {
      const payload = await send(`${api}/operator-facts`, "PUT", { expected_facts: onboarding.operator_facts, facts });
      const next = { ...onboarding, version: Number(payload.version), operator_facts: payload.operator_facts as Record<string, string[]> };
      setOnboarding(next);
      setDrafts(draftsFromOperatorFacts(next.operator_facts));
      setNotice(`기준 정보를 저장했습니다. ${FACT_WATCH_RECHECK_NOTICE}`);
    } catch (cause) {
      setError(errorText(cause instanceof Error ? cause.message : ""));
    } finally {
      setBusy(null);
    }
  }

  const meta = summary.meta;
  return (
    <div className="space-y-6 pb-12">
      <Header />

      {/* 1) 상태 줄 */}
      <Card className={`border ${TONE_CLASS[summary.tone]}`}>
        <div className="text-lg font-semibold">{summary.headline}</div>
        <p className="mt-1 text-sm leading-relaxed">{summary.detail}</p>
        {meta ? (
          <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 border-t border-black/5 pt-2 text-[11px] tabular-nums text-ink-600">
            <span>마지막 점검 {when(meta.checkedAt)}</span>
            <span>대상 회차 <span className="font-mono">{meta.run_id}</span></span>
            <span>확인한 답변 {meta.answersChecked}/{meta.answersTotal}</span>
            <span>비용 ${meta.costUsd.toFixed(4)}</span>
            <span>시도 {meta.attempts}회</span>
            {meta.model ? <span>모델 {meta.model}</span> : null}
          </div>
        ) : null}
      </Card>

      {notice ? <div className="rounded-xl bg-teal-50 px-4 py-2.5 text-xs font-medium text-teal-700">{notice}</div> : null}
      {error ? <div className="rounded-xl bg-rose-50 px-4 py-2.5 text-xs font-medium text-rose-700">{error}</div> : null}

      {/* 2) 결과 목록 */}
      {summary.groups.map((group) => (
        <section key={group.severity} className="space-y-2">
          <h3 className="text-sm font-semibold text-ink-800">
            {group.severity}단계 · {group.label} <span className="text-ink-400">{group.findings.length}건</span>
          </h3>
          {group.findings.map((finding) => (
            <FindingCard key={finding.finding_key} finding={finding} busy={busy !== null} onHide={(note) => hide(finding, note)} />
          ))}
        </section>
      ))}

      {summary.dismissed.length > 0 ? (
        <Fold title={`숨긴 결과 ${summary.dismissed.length}건`}>
          {summary.dismissed.map(({ finding, note, dismissed_at }) => (
            <div key={finding.finding_key} className="rounded-xl border border-hairline p-3">
              <FindingBody finding={finding} />
              <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-ink-500">
                <span>숨김 {dismissed_at ? koFullDate(dismissed_at) : ""}</span>
                {note ? <span>메모: {note}</span> : null}
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => unhide(finding.finding_key)}
                  className="inline-flex items-center gap-1 rounded-lg border border-hairline px-2 py-1 text-ink-700 hover:bg-ink-100 disabled:opacity-40"
                >
                  <RotateCcw className="h-3 w-3" /> 되돌리기
                </button>
              </div>
            </div>
          ))}
        </Fold>
      ) : null}

      {summary.noReference.length > 0 ? (
        <Fold title={`기준이 없어 확인하지 못한 주장 ${summary.noReference.length}건`}>
          <p className="text-xs text-ink-500">
            항목별: {summary.noReferenceByField.map((f) => `${f.label} ${f.count}건`).join(" · ")} — 아래 기준 정보를 채우면 대조할 수 있습니다.
          </p>
          {summary.noReference.map((finding) => (
            <div key={finding.finding_key} className="rounded-xl border border-hairline p-3">
              <FindingBody finding={finding} />
              {finding.note ? (
                <div className="mt-1 text-[11px] text-ink-500">사유: {FACT_NO_REF_NOTE_LABELS[finding.note] ?? finding.note}</div>
              ) : null}
            </div>
          ))}
        </Fold>
      ) : null}

      {summary.matches.length > 0 ? (
        <Fold title={`기준과 일치한 주장 ${summary.matches.length}건`}>
          {summary.matches.map((finding) => (
            <div key={finding.finding_key} className="rounded-xl border border-hairline p-3">
              <FindingBody finding={finding} />
            </div>
          ))}
        </Fold>
      ) : null}

      {!summary.discardedReadable ? (
        <p className="text-xs text-amber-700">저장된 주장 목록(claims)을 읽지 못해 탈락한 주장은 볼 수 없습니다.</p>
      ) : summary.discarded.length > 0 ? (
        <Fold title={`대조 전에 걸러낸 주장 ${summary.discarded.reduce((n, d) => n + d.claims.length, 0)}건 (디버깅용)`}>
          {summary.discarded.map((group) => (
            <div key={group.reason} className="space-y-1.5">
              <div className="text-xs font-semibold text-ink-700">
                {group.label} <span className="font-mono text-ink-400">{group.reason}</span> · {group.claims.length}건
              </div>
              {group.claims.map((claim) => (
                <ClaimLine key={claim.claim_id} claim={claim} />
              ))}
            </div>
          ))}
        </Fold>
      ) : null}

      {/* 3) 기준 정보 */}
      <section className="space-y-3">
        <div>
          <h3 className="text-base font-semibold text-ink-900">기준 정보</h3>
          <p className="mt-0.5 text-xs leading-relaxed text-ink-500">
            왼쪽은 마지막 점검 때 쓴 기준(원문·출처·해석 상태)입니다. 입력란에 적은 운영자 값이 고객 답변·조사값보다 앞섭니다. 비우면 고객·조사값으로
            돌아갑니다. 한 줄에 하나씩, 항목당 {OPERATOR_FACT_MAX_LINES}줄까지. 저장하면 {FACT_WATCH_RECHECK_NOTICE}
          </p>
          {!reference ? (
            <p className="mt-1 text-xs text-amber-700">마지막 점검의 기준 스냅샷이 없어 해석 상태를 보여 줄 수 없습니다.</p>
          ) : null}
          {!onboarding ? (
            <p className="mt-1 text-xs text-amber-700">이 병원은 온보딩 기록이 없어 기준을 저장할 수 없습니다.</p>
          ) : null}
        </div>
        <div className="grid gap-3 lg:grid-cols-2">
          {rows.map((row) => (
            <Card key={row.key} className="border border-hairline">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-ink-800">{row.label}</span>
                {row.state ? (
                  <Pill size="xs" tone={row.state === "ok" ? "win" : row.state === "unparsed" ? "danger" : "muted"}>
                    {FACT_REFERENCE_STATE_LABELS[row.state]}
                  </Pill>
                ) : null}
                {row.source ? (
                  <span className="text-[11px] text-ink-500">출처: {FACT_REFERENCE_SOURCE_LABELS[row.source] ?? row.source}</span>
                ) : null}
              </div>
              {row.pending ? <p className="mt-1.5 text-[11px] leading-relaxed text-ink-500">{FACT_WATCH_PENDING_TEXT}</p> : null}
              {row.raw.length > 0 ? (
                <ul className="mt-2 space-y-0.5 rounded-md bg-ink-50 p-2 text-xs leading-5 text-ink-600">
                  {row.raw.map((line, i) => (
                    <li key={i} className="whitespace-pre-wrap break-words">{line}</li>
                  ))}
                </ul>
              ) : null}
              {row.hint ? <p className="mt-1.5 text-[11px] leading-relaxed text-amber-700">{row.hint}</p> : null}
              <textarea
                aria-label={`${row.label} 운영자 값`}
                className="mt-2 min-h-[84px] w-full resize-y rounded-xl bg-ink-50 px-3 py-2 text-[13px] leading-6 text-ink-800 outline-none ring-accent/20 placeholder:text-ink-300 focus:bg-white focus:ring-2 disabled:opacity-60"
                value={drafts[row.key]}
                placeholder={`예: ${row.example}`}
                disabled={!onboarding || busy !== null}
                onChange={(event) => {
                  const value = event.target.value;
                  setDrafts((current) => ({ ...current, [row.key as OperatorFactKey]: value }));
                  setNotice(null);
                }}
              />
            </Card>
          ))}
        </div>
        <div className="flex justify-end">
          <button
            type="button"
            onClick={saveFacts}
            disabled={!onboarding || !dirty || busy !== null}
            className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-ink-900 px-4 text-xs font-semibold text-white transition hover:bg-ink-700 disabled:opacity-40"
          >
            {busy === "facts" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            기준 정보 저장
          </button>
        </div>
      </section>
    </div>
  );
}

function Fold({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="rounded-2xl border border-hairline bg-white p-4">
      <summary className="cursor-pointer text-sm font-semibold text-ink-700">{title}</summary>
      <div className="mt-3 space-y-2">{children}</div>
    </details>
  );
}

function FindingBody({ finding }: { finding: FactFinding }) {
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Pill size="xs" tone="neutral">{fieldLabel(finding.field)}</Pill>
        {finding.kind ? <span className="font-medium text-ink-700">{FACT_KIND_LABELS[finding.kind] ?? finding.kind}</span> : null}
        {finding.branch_mismatch ? <Pill size="xs" tone="warn">지점 불명확</Pill> : null}
      </div>
      <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-0.5 text-[13px]">
        <dt className="text-ink-500">AI가 말한 값</dt>
        <dd className="whitespace-pre-wrap break-words text-ink-900">{finding.claimed || "—"}</dd>
        <dt className="text-ink-500">병원 기준</dt>
        <dd className="whitespace-pre-wrap break-words text-ink-900">{finding.reference || "—"}</dd>
      </dl>
      {finding.summary ? <p className="text-xs leading-relaxed text-ink-600">{finding.summary}</p> : null}
      {finding.sources.length > 0 ? (
        <ul className="space-y-1 border-l-2 border-ink-100 pl-3">
          {finding.sources.map((source, i) => (
            <li key={i} className="text-xs leading-5 text-ink-600">
              <span className="font-medium text-ink-700">
                {source.kind === "map" ? `지도 ${source.platform ?? ""}` : engineLabel(source.engine ?? "")}
              </span>
              {source.prompt_id ? <span className="ml-1 font-mono text-[10px] text-ink-400">{source.prompt_id}</span> : null}
              {source.question ? <div className="whitespace-pre-wrap break-words text-ink-500">질문: {source.question}</div> : null}
              {source.quote ? <blockquote className="whitespace-pre-wrap break-words text-ink-800">“{source.quote}”</blockquote> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function FindingCard({ finding, busy, onHide }: { finding: FactFinding; busy: boolean; onHide: (note: string) => void }) {
  const [note, setNote] = useState("");
  return (
    <Card padding="sm" className="border border-hairline">
      <FindingBody finding={finding} />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          aria-label="숨기는 이유 메모"
          className="h-8 min-w-0 flex-1 rounded-lg bg-ink-50 px-2.5 text-xs outline-none focus:bg-white focus:ring-2 focus:ring-accent/20"
          placeholder="숨기는 이유(선택) — 예: 고객 확인 결과 맞는 정보"
          maxLength={FACT_DISMISS_NOTE_MAX}
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
        <button
          type="button"
          disabled={busy}
          onClick={() => onHide(note.trim())}
          className="inline-flex h-8 items-center gap-1 rounded-lg border border-hairline px-2.5 text-xs text-ink-700 hover:bg-ink-100 disabled:opacity-40"
        >
          <EyeOff className="h-3.5 w-3.5" /> 숨기기
        </button>
      </div>
    </Card>
  );
}

function ClaimLine({ claim }: { claim: FactClaim }) {
  return (
    <div className="rounded-lg bg-ink-50 px-2.5 py-1.5 text-xs leading-5 text-ink-600">
      <span className="font-medium text-ink-700">{fieldLabel(claim.field)}</span>
      {claim.origin?.engine ? <span className="ml-1">· {engineLabel(claim.origin.engine)}</span> : null}
      {claim.raw_value ? <span className="ml-1 whitespace-pre-wrap break-words">· {claim.raw_value}</span> : null}
      {claim.quote ? <div className="whitespace-pre-wrap break-words text-ink-800">“{claim.quote}”</div> : null}
    </div>
  );
}
