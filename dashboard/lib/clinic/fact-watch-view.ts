/**
 * AI 오답 감시 — 저장된 행을 운영자 화면용으로 묶는다(순수 — 클라이언트·서버 공용).
 *
 * 대조는 하지 않는다. 맞고 틀림·단계·요약은 파이썬(fact_watch/compare.py)이 findings 에 써 둔 값을 그대로 쓴다.
 * 여기서 하는 일: 행 읽기(깨진 칸 가리기), 숨김 반영, 단계별 묶기, 상태 문구 고르기, 기준 정보 줄 만들기.
 */
import {
  FACT_CHECK_ERROR_LABELS,
  FACT_DISCARD_REASON_LABELS,
  FACT_FIELD_LABELS,
  FACT_SEVERITY_LABELS,
  FactCheckCoreSchema,
  FactClaimSchema,
  FactFindingSchema,
  FactReferenceSchema,
  OPERATOR_FACT_KEYS,
  OPERATOR_FACT_SPECS,
  type FactClaim,
  type FactFinding,
  type FactReference,
  type OperatorFactKey,
  type OperatorFactsInput,
} from "./fact-watch-contracts";
import { z } from "zod";

export interface FactCheckRead {
  core: z.infer<typeof FactCheckCoreSchema>;
  findings: FactFinding[];
  /** null = 저장된 claims 를 읽지 못함(결과는 읽음) */
  claims: FactClaim[] | null;
  /** null = 기준 스냅샷이 없거나 읽지 못함 */
  reference: FactReference | null;
}

export type ParsedCheckRow =
  | { ok: true; check: FactCheckRead }
  | { ok: false; run_id: string | null; reason: string };

/** 기본 열이나 findings 가 깨지면 행 전체를 '읽지 못함'으로 둔다 — 일부만 버리면 틀린 건이 빠진 채 0건으로 보일 수 있다. */
export function parseCheckRow(raw: unknown): ParsedCheckRow {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, run_id: null, reason: "not_object" };
  const row = raw as Record<string, unknown>;
  const runId = typeof row.run_id === "string" ? row.run_id : null;
  const core = FactCheckCoreSchema.safeParse(row);
  if (!core.success) return { ok: false, run_id: runId, reason: "core" };
  const findings = z.array(FactFindingSchema).safeParse(row.findings ?? []);
  if (!findings.success) return { ok: false, run_id: runId, reason: "findings" };
  const claims = z.array(FactClaimSchema).safeParse(row.claims ?? []);
  const reference = row.reference_snapshot == null ? null : FactReferenceSchema.safeParse(row.reference_snapshot);
  return {
    ok: true,
    check: {
      core: core.data,
      findings: findings.data,
      claims: claims.success ? claims.data : null,
      reference: reference && reference.success ? reference.data : null,
    },
  };
}

export type FactWatchState =
  | "none" // 점검 행 없음(미실행)
  | "unreadable" // 행을 읽지 못함
  | "pending" // 실행 중이거나 실행 중 멈춘 시도
  | "failed" // 실패(부분 결과가 있을 수 있음)
  | "no_reference" // skipped + no_reference: 기준 없음
  | "skipped" // 그 밖의 건너뜀
  | "partial" // done 이지만 일부 답변만 확인
  | "no_mentions" // done, 대상 답변 0개(병원 이름이 나온 답변 없음)
  | "not_compared" // done, 전부 확인, 주장은 있었지만 전부 기준 없음(대조한 주장 0건)
  | "clean" // done, 전부 확인, 숨기지 않은 1·2단계 0건
  | "wrong"; // done, 전부 확인, 1·2단계 있음

export type Tone = "win" | "loss" | "warn" | "neutral";
export type Severity = 1 | 2 | 3;

export interface FactWatchSummary {
  state: FactWatchState;
  headline: string;
  detail: string;
  tone: Tone;
  /** 숨기지 않은 1·2단계 수(홈 카드 정의와 같음 — 이번 범위에서는 운영자 화면에만) */
  wrongCount: number;
  severityCounts: Record<Severity, number>;
  groups: { severity: Severity; label: string; findings: FactFinding[] }[];
  dismissed: { finding: FactFinding; note: string | null; dismissed_at: string | null }[];
  noReference: FactFinding[];
  noReferenceByField: { field: string; label: string; count: number }[];
  matches: FactFinding[];
  discarded: { reason: string; label: string; claims: FactClaim[] }[];
  discardedReadable: boolean;
  meta: {
    run_id: string;
    checkedAt: string | null;
    answersChecked: number;
    answersTotal: number;
    costUsd: number;
    attempts: number;
    model: string | null;
    error: string | null;
  } | null;
}

export function fieldLabel(field: string): string {
  return FACT_FIELD_LABELS[field] ?? field;
}

/** "extract_failed:api_error=1" → "주장 추출 실패 (api_error=1)". 모르는 코드는 원문. */
export function checkErrorLabel(error: string | null | undefined): string | null {
  if (!error) return null;
  const [code, ...rest] = error.split(":");
  const label = FACT_CHECK_ERROR_LABELS[code];
  if (!label) return error;
  return rest.length ? `${label} (${rest.join(":")})` : label;
}

type DismissalLike = { finding_key: string; note?: string | null; dismissed_at?: string | null };

function severityOf(finding: FactFinding): Severity | null {
  if (finding.verdict === "needs_check") return 3;
  if (finding.verdict !== "wrong") return null;
  return finding.severity === 2 ? 2 : 1; // wrong 은 1·2단계. 값이 비면 무거운 쪽(1)으로 보인다.
}

const EMPTY_COUNTS = (): Record<Severity, number> => ({ 1: 0, 2: 0, 3: 0 });

export function summarizeFactWatch(
  row: ParsedCheckRow | null,
  dismissals: readonly DismissalLike[],
): FactWatchSummary {
  const base: FactWatchSummary = {
    state: "none",
    headline: "",
    detail: "",
    tone: "neutral",
    wrongCount: 0,
    severityCounts: EMPTY_COUNTS(),
    groups: [],
    dismissed: [],
    noReference: [],
    noReferenceByField: [],
    matches: [],
    discarded: [],
    discardedReadable: true,
    meta: null,
  };
  if (!row) {
    return {
      ...base,
      headline: "아직 점검하지 않았습니다",
      detail: "이 병원의 AI 오답 감시 결과가 없습니다. 발행된 측정 회차가 있으면 정기 점검이 확인합니다.",
    };
  }
  if (!row.ok) {
    return {
      ...base,
      state: "unreadable",
      tone: "warn",
      headline: "점검 결과를 읽지 못했습니다",
      detail: `저장된 결과의 형식이 예상과 다릅니다${row.run_id ? ` (회차 ${row.run_id})` : ""}. 결과를 확인하지 못한 상태입니다.`,
    };
  }

  const { core, findings, claims } = row.check;
  const byKey = new Map(dismissals.map((d) => [d.finding_key, d]));
  const counts = EMPTY_COUNTS();
  const bySeverity = new Map<Severity, FactFinding[]>();
  const dismissed: FactWatchSummary["dismissed"] = [];
  const noReference: FactFinding[] = [];
  const matches: FactFinding[] = [];
  for (const finding of findings) {
    const severity = severityOf(finding);
    if (severity === null) {
      if (finding.verdict === "no_reference") noReference.push(finding);
      else matches.push(finding);
      continue;
    }
    const hidden = byKey.get(finding.finding_key);
    if (hidden) {
      dismissed.push({ finding, note: hidden.note ?? null, dismissed_at: hidden.dismissed_at ?? null });
      continue;
    }
    counts[severity] += 1;
    bySeverity.set(severity, [...(bySeverity.get(severity) ?? []), finding]);
  }
  const groups = ([1, 2, 3] as const)
    .filter((s) => (bySeverity.get(s) ?? []).length > 0)
    .map((s) => ({ severity: s, label: FACT_SEVERITY_LABELS[s], findings: bySeverity.get(s)! }));
  const fieldCounts = new Map<string, number>();
  for (const f of noReference) fieldCounts.set(f.field, (fieldCounts.get(f.field) ?? 0) + 1);
  const discardMap = new Map<string, FactClaim[]>();
  for (const claim of claims ?? []) {
    if (!claim.discard_reason) continue;
    discardMap.set(claim.discard_reason, [...(discardMap.get(claim.discard_reason) ?? []), claim]);
  }

  const wrongCount = counts[1] + counts[2];
  // 실제로 기준과 대조한 주장 수(match·wrong·needs_check, 숨긴 것 포함). no_reference 는 대조하지 못한 것이다.
  const claimCount = (list: readonly FactFinding[]) => list.reduce((n, f) => n + Math.max(1, f.claims.length), 0);
  const comparedCount = claimCount(findings.filter((f) => f.verdict !== "no_reference"));
  const comparedNote = ` 대조한 주장 ${comparedCount}건.`;
  const checked = core.answers_checked;
  const total = core.answers_total;
  const ratio = `${checked}/${total}`;
  const errorText = checkErrorLabel(core.error);
  const hiddenWrong = dismissed.filter((d) => d.finding.verdict === "wrong").length;
  const hiddenNote = hiddenWrong > 0 ? ` 숨긴 ${hiddenWrong}건은 세지 않았습니다.` : "";

  let state: FactWatchState;
  let headline: string;
  let detail: string;
  let tone: Tone;
  if (core.status === "pending") {
    state = "pending";
    tone = "warn";
    headline = "점검이 끝나지 않았습니다";
    detail = `진행 중이거나 중간에 멈춘 시도입니다(시도 ${core.attempts}회). 아직 결과가 아닙니다.`;
  } else if (core.status === "failed") {
    state = "failed";
    tone = "warn";
    headline = "점검에 실패했습니다";
    detail = `사유: ${errorText ?? "알 수 없음"}. 답변 ${ratio}개까지만 확인한 결과이며 전체 결과가 아닙니다(시도 ${core.attempts}회).`;
  } else if (core.status === "skipped") {
    if (core.error === "no_reference") {
      state = "no_reference";
      tone = "warn";
      headline = "확인하지 못했습니다 — 병원 기준 없음";
      detail = "대조할 병원 기준(전화·주소·진료시간·의료진 등)이 없습니다. 아래 기준 정보를 채우면 정기 점검이 확인합니다.";
    } else {
      state = "skipped";
      tone = "warn";
      headline = "점검을 건너뛰었습니다";
      detail = `사유: ${errorText ?? "알 수 없음"}. 결과를 확인하지 못한 상태입니다.`;
    }
  } else if ((core.error ?? "").startsWith("partial_") || checked < total) {
    state = "partial";
    tone = "warn";
    headline = "일부만 확인했습니다";
    // '틀린 정보 N건'이라는 말은 전부 확인했을 때만 쓴다(일부 확인의 0건이 '0건'으로 읽히지 않게).
    const found = wrongCount > 0
      ? `확인한 범위에서 바로 고칠 것·고칠 것 ${wrongCount}건이 나왔고`
      : "확인한 범위에서는 바로 고칠 것·고칠 것이 없었지만";
    detail = `답변 ${ratio}개만 확인했습니다${errorText ? `(사유: ${errorText})` : ""}. ${found}, 나머지 답변은 확인하지 못했습니다.${comparedNote}${hiddenNote}`;
  } else if (total === 0) {
    state = "no_mentions";
    tone = "neutral";
    headline = "대조할 주장이 없었습니다";
    detail = "이번 회차 AI 답변에 병원 이름이 나오지 않아 확인할 주장이 없었습니다.";
  } else if (findings.length === 0) {
    // AI 가 병원 사실(전화·주소·시간 등)을 말하지 않았다 — 확인은 마쳤고 틀린 것도 없다.
    state = "clean";
    tone = "win";
    headline = "틀린 정보 0건";
    detail = `답변 ${ratio}개를 확인했습니다. 병원 사실에 대한 주장이 없었습니다.${hiddenNote}`;
  } else if (comparedCount === 0) {
    // 주장은 있었지만 전부 기준이 없는 항목이었다 — '0건'이 아니라 '대조하지 못함'이다.
    state = "not_compared";
    tone = "warn";
    headline = "대조한 주장이 없습니다";
    detail = `답변 ${ratio}개를 확인했지만 기준이 있는 항목에 대한 주장이 없었습니다. 주장 ${claimCount(findings)}건은 병원 기준이 없어 대조하지 못했습니다.`;
  } else if (wrongCount === 0) {
    state = "clean";
    tone = "win";
    headline = "틀린 정보 0건";
    detail = `답변 ${ratio}개를 확인했고 바로 고칠 것·고칠 것이 없습니다.${comparedNote}${hiddenNote}`;
  } else {
    state = "wrong";
    tone = "loss";
    headline = `틀린 정보 ${wrongCount}건`;
    detail = `답변 ${ratio}개를 확인했습니다. 바로 고칠 것 ${counts[1]}건 · 고칠 것 ${counts[2]}건 · 확인해 볼 것 ${counts[3]}건.${comparedNote}${hiddenNote}`;
  }

  return {
    state,
    headline,
    detail,
    tone,
    wrongCount,
    severityCounts: counts,
    groups,
    dismissed,
    noReference,
    noReferenceByField: [...fieldCounts].map(([field, n]) => ({ field, label: fieldLabel(field), count: n })),
    matches,
    discarded: [...discardMap].map(([reason, list]) => ({
      reason,
      label: FACT_DISCARD_REASON_LABELS[reason] ?? reason,
      claims: list,
    })),
    discardedReadable: claims !== null,
    meta: {
      run_id: core.run_id,
      checkedAt: core.checked_at ?? core.last_attempt_at ?? null,
      answersChecked: checked,
      answersTotal: total,
      costUsd: core.cost_usd,
      attempts: core.attempts,
      model: core.model ?? null,
      error: core.error ?? null,
    },
  };
}

// ---------------------------------------------------------------- 기준 정보

export type OperatorFacts = Record<string, string[]>;

export interface ReferenceRow {
  key: OperatorFactKey;
  label: string;
  example: string;
  /** 마지막 점검 때 기준의 해석 상태. 항목이 둘(hours+closed_days)이면 나쁜 쪽. null = 스냅샷 없음 */
  state: "ok" | "missing" | "unparsed" | null;
  source: string | null;
  raw: string[];
  /** 해석 못 함·없음일 때 고치는 법 */
  hint: string | null;
  /** 운영자가 저장한 값 */
  operatorLines: string[];
  /** 저장한 운영자 값이 마지막 점검 기준과 달라 아직 반영되지 않음 */
  pending: boolean;
}

const STATE_RANK = { ok: 0, missing: 1, unparsed: 2 } as const;

function sameLines(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((line, i) => line === b[i]);
}

export function referenceRows(reference: FactReference | null, operatorFacts: OperatorFacts): ReferenceRow[] {
  return OPERATOR_FACT_SPECS.map((spec) => {
    const operatorLines = (operatorFacts[spec.key] ?? []).filter((line) => typeof line === "string");
    const example = spec.example.split("\n").join(" / ");
    let state: ReferenceRow["state"] = null;
    let source: string | null = null;
    let raw: string[] = [];
    if (reference) {
      if (spec.key === "branch") {
        const branch = reference.branch ?? null;
        state = branch ? "ok" : "missing";
        source = null; // 스냅샷은 지점명의 출처를 남기지 않는다
        raw = branch ? [branch] : [];
      } else {
        const fields = spec.fields.map((f) => reference.fields[f]).filter(Boolean);
        if (fields.length) {
          const worst = fields.reduce((a, b) => (STATE_RANK[b.state] > STATE_RANK[a.state] ? b : a));
          state = worst.state;
          source = fields[0].source ?? null;
          raw = fields[0].raw;
        } else {
          state = "missing";
        }
      }
    }
    const hint =
      state === "unparsed"
        ? `입력은 있지만 해석하지 못했습니다. 예: ${example}`
        : state === "missing" && spec.key !== "branch"
          ? `기준이 없습니다. 예: ${example}`
          : null;
    let pending = false;
    if (reference) {
      if (spec.key === "branch") pending = operatorLines.length > 0 && operatorLines[0] !== (reference.branch ?? null);
      else if (operatorLines.length) pending = source !== "operator" || !sameLines(raw, operatorLines);
      else pending = source === "operator";
    }
    return { key: spec.key, label: spec.label, example, state, source, raw, hint, operatorLines, pending };
  });
}

/** 화면의 줄 단위 입력 → 저장 요청 facts(모든 key 포함, 빈 줄·앞뒤 공백 제거). */
export function factsFromDrafts(drafts: Partial<Record<OperatorFactKey, string>>): Required<OperatorFactsInput> {
  const out = {} as Required<OperatorFactsInput>;
  for (const key of OPERATOR_FACT_KEYS) {
    out[key] = (drafts[key] ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  }
  return out;
}

export function draftsFromOperatorFacts(facts: OperatorFacts): Record<OperatorFactKey, string> {
  const out = {} as Record<OperatorFactKey, string>;
  for (const key of OPERATOR_FACT_KEYS) out[key] = (facts[key] ?? []).join("\n");
  return out;
}

/** 저장 병합: 요청에 있는 key 만 바꾼다(빈 목록 = 지움). 이 화면이 다루지 않는 key(products 등)는 그대로 둔다. */
export function mergeOperatorFacts(current: Record<string, unknown>, input: OperatorFactsInput): OperatorFacts {
  const out: OperatorFacts = {};
  for (const [key, value] of Object.entries(current ?? {})) {
    if (Array.isArray(value)) out[key] = value.filter((v): v is string => typeof v === "string");
  }
  for (const key of OPERATOR_FACT_KEYS) {
    const lines = input[key];
    if (lines === undefined) continue;
    const clean = lines.map((line) => line.trim()).filter(Boolean);
    if (clean.length) out[key] = clean;
    else delete out[key];
  }
  return out;
}
