/**
 * 월간 글 통과율·원장 확인 표시 측정. 순수 함수만 둔다 — 입력은 일괄 생성 결과(dry-run 메모리 저장소)나
 * 저장된 생성 run(content_generation_runs) 행이고, 읽기·쓰기는 호출자(lib/clinic/content-dryrun.ts) 몫이다.
 */
import { failureKeys, type DraftAttemptRecord } from "./content-batch";
import type { ClinicReviewNote } from "./content-copy";

/** 글 한 편의 측정 단위. */
export interface QualityItem {
  itemId: string;
  title: string;
  outcome: "passed" | "failed";
  /** 통과 글에 남은 원장 확인 표시. 실패 글은 비어 있다. */
  reviewNotes: ClinicReviewNote[];
  /** 실패 글의 마지막 시도 실패 키(failureKeys). 의료광고 block 은 "medical_violation:56-2-n". 통과 글은 비어 있다. */
  failureKeys: string[];
  /** 원고 시도 횟수(review 고쳐 쓰기 포함). 저장된 통과 글은 시도 기록이 없어 null. */
  attempts: number | null;
  /** 생성(계획·원고) 비용. 판정 비용은 들어 있지 않다. 모르면 null. */
  costUsd: number | null;
}

export interface QualitySummary {
  /** 생성을 시도한 글 수(통과 + 실패). */
  attempted: number;
  passed: number;
  failed: number;
  /** 원장 확인 표시가 하나 이상 붙은 통과 글 수. */
  passedWithNotes: number;
  /** 통과 글에 붙은 표시 총수. */
  notesTotal: number;
  /** 조문별 표시 수. */
  notesByClause: Record<string, number>;
  /** 의료광고 block 이 남아 탈락한 글 수. */
  blockedItems: number;
  /** 조문별로 그 block 이 남아 탈락한 글 수(한 글이 두 조문이면 둘 다 센다). */
  blockedByClause: Record<string, number>;
  /** 실패 키별 탈락 글 수(block 외의 형식·잘림 실패 포함). */
  failedByKey: Record<string, number>;
  /** 통과율(통과/시도). 시도가 없으면 null. */
  passRate: number | null;
  /** 표시 없이 통과한 비율(표시 없는 통과/시도). */
  cleanPassRate: number | null;
  attemptsPerItem: { known: number; mean: number | null; max: number | null };
  /** 비용. 일괄 생성은 계량기 합계(판정 포함), 저장 기록은 생성 run 합계(판정 제외). */
  costUsd: number | null;
}

const BLOCK_KEY = /^medical_violation:(56-2-\d+)$/u;

function bump(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function sorted(counts: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(counts).sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true })),
  );
}

function ratio(part: number, whole: number): number | null {
  return whole > 0 ? Number((part / whole).toFixed(4)) : null;
}

export function summarizeQuality(
  items: readonly QualityItem[],
  options: { costUsd?: number | null } = {},
): QualitySummary {
  const notesByClause: Record<string, number> = {};
  const blockedByClause: Record<string, number> = {};
  const failedByKey: Record<string, number> = {};
  let passed = 0;
  let passedWithNotes = 0;
  let notesTotal = 0;
  let blockedItems = 0;
  for (const item of items) {
    if (item.outcome === "passed") {
      passed += 1;
      if (item.reviewNotes.length > 0) passedWithNotes += 1;
      notesTotal += item.reviewNotes.length;
      for (const note of item.reviewNotes) bump(notesByClause, note.clause || "(조문 없음)");
      continue;
    }
    const clauses = new Set<string>();
    for (const key of item.failureKeys) {
      bump(failedByKey, key);
      const clause = BLOCK_KEY.exec(key)?.[1];
      if (clause) clauses.add(clause);
    }
    if (clauses.size > 0) blockedItems += 1;
    for (const clause of clauses) bump(blockedByClause, clause);
  }
  const attempts = items.map((item) => item.attempts).filter((value): value is number => value !== null);
  const knownCosts = items.map((item) => item.costUsd).filter((value): value is number => value !== null);
  const costUsd =
    options.costUsd !== undefined
      ? options.costUsd
      : knownCosts.length > 0
        ? Number(knownCosts.reduce((sum, value) => sum + value, 0).toFixed(6))
        : null;
  return {
    attempted: items.length,
    passed,
    failed: items.length - passed,
    passedWithNotes,
    notesTotal,
    notesByClause: sorted(notesByClause),
    blockedItems,
    blockedByClause: sorted(blockedByClause),
    failedByKey: sorted(failedByKey),
    passRate: ratio(passed, items.length),
    cleanPassRate: ratio(passed - passedWithNotes, items.length),
    attemptsPerItem: {
      known: attempts.length,
      mean: attempts.length > 0 ? Number((attempts.reduce((a, b) => a + b, 0) / attempts.length).toFixed(2)) : null,
      max: attempts.length > 0 ? Math.max(...attempts) : null,
    },
    costUsd,
  };
}

/** 실패한 글의 키. 시도 기록에서 못 뽑으면(공급자 오류 등) run 의 오류 코드. */
export function failureKeysOf(attempts: readonly DraftAttemptRecord[], errorCode: string | null): string[] {
  const keys = [...failureKeys(attempts)];
  if (keys.length === 0 && errorCode) keys.push(`run:${errorCode}`);
  return keys;
}

// ---------------------------------------------------------------------------
// 저장된 기록 → 측정 단위
// ---------------------------------------------------------------------------

export interface StoredItemRow {
  id: string;
  title: string;
}

export interface StoredRunRow {
  content_item_id: string;
  status: string;
  error_code: string | null;
  qa_json: unknown;
  cost_usd: number | string | null;
  started_at: string;
}

function parseNotes(qa: unknown): ClinicReviewNote[] {
  const raw = qa && typeof qa === "object" ? (qa as Record<string, unknown>).review_notes : null;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const { clause, sentence, reason } = entry as Record<string, unknown>;
    if (typeof sentence !== "string" || !sentence.trim()) return [];
    return [{ clause: typeof clause === "string" ? clause : "", sentence, reason: typeof reason === "string" ? reason : "" }];
  });
}

function parseAttempts(qa: unknown): DraftAttemptRecord[] | null {
  const raw = qa && typeof qa === "object" ? (qa as Record<string, unknown>).attempts : null;
  if (!Array.isArray(raw)) return null;
  return raw.map((entry) => {
    const record = (entry && typeof entry === "object" ? entry : {}) as Partial<DraftAttemptRecord>;
    return {
      ...record,
      precheck: Array.isArray(record.precheck) ? record.precheck : [],
      hard_failures: Array.isArray(record.hard_failures) ? record.hard_failures : [],
    } as DraftAttemptRecord;
  });
}

/**
 * 한 달 글과 그 생성 run 들. 성공 run 이 있으면 통과(표시는 최신 성공 run 의 qa_json.review_notes, 생성 당시 그대로),
 * 없고 실패 run 이 있으면 실패(최신 실패 run 의 qa_json.attempts). run 이 끝나지 않은 글은 시도로 세지 않는다.
 * 저장된 통과 run 에는 시도 기록이 없어 attempts 는 null 이다.
 */
export function storedQualityItems(items: readonly StoredItemRow[], runs: readonly StoredRunRow[]): QualityItem[] {
  const byItem = new Map<string, StoredRunRow[]>();
  for (const run of runs) {
    const list = byItem.get(run.content_item_id) ?? [];
    list.push(run);
    byItem.set(run.content_item_id, list);
  }
  const out: QualityItem[] = [];
  for (const item of items) {
    const list = (byItem.get(item.id) ?? []).slice().sort((a, b) => (a.started_at < b.started_at ? -1 : a.started_at > b.started_at ? 1 : 0));
    const costs = list.map((run) => (run.cost_usd === null ? null : Number(run.cost_usd))).filter((v): v is number => v !== null && Number.isFinite(v));
    const costUsd = costs.length > 0 ? Number(costs.reduce((a, b) => a + b, 0).toFixed(6)) : null;
    const succeeded = list.filter((run) => run.status === "succeeded").at(-1);
    if (succeeded) {
      out.push({ itemId: item.id, title: item.title, outcome: "passed", reviewNotes: parseNotes(succeeded.qa_json), failureKeys: [], attempts: null, costUsd });
      continue;
    }
    const failed = list.filter((run) => run.status === "failed").at(-1);
    if (!failed) continue;
    const attempts = parseAttempts(failed.qa_json);
    out.push({
      itemId: item.id,
      title: item.title,
      outcome: "failed",
      reviewNotes: [],
      failureKeys: failureKeysOf(attempts ?? [], failed.error_code),
      attempts: attempts ? attempts.length : null,
      costUsd,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 사람이 읽는 표
// ---------------------------------------------------------------------------

function percent(value: number | null): string {
  return value === null ? "-" : `${(value * 100).toFixed(1)}%`;
}

function counts(record: Record<string, number>): string {
  const entries = Object.entries(record);
  return entries.length > 0 ? entries.map(([key, n]) => `${key} ${n}`).join(", ") : "-";
}

export function formatQualityReport(summary: QualitySummary, items: readonly QualityItem[]): string {
  const lines = [
    "| 항목 | 값 |",
    "|---|---|",
    `| 시도한 글 | ${summary.attempted} |`,
    `| 통과 | ${summary.passed} (${percent(summary.passRate)}) |`,
    `| 표시 없이 통과 | ${summary.passed - summary.passedWithNotes} (${percent(summary.cleanPassRate)}) |`,
    `| 표시가 붙은 통과 글 | ${summary.passedWithNotes} |`,
    `| 표시 총수 | ${summary.notesTotal} |`,
    `| 조문별 표시 | ${counts(summary.notesByClause)} |`,
    `| block 으로 탈락한 글 | ${summary.blockedItems} |`,
    `| 조문별 block 탈락 | ${counts(summary.blockedByClause)} |`,
    `| 실패 키별 탈락 | ${counts(summary.failedByKey)} |`,
    `| 글당 시도(평균/최대, 기록 ${summary.attemptsPerItem.known}편) | ${summary.attemptsPerItem.mean ?? "-"} / ${summary.attemptsPerItem.max ?? "-"} |`,
    `| 비용(USD) | ${summary.costUsd ?? "-"} |`,
    "",
  ];
  items.forEach((item, index) => {
    const head = `${index + 1}. [${item.outcome === "passed" ? "통과" : "탈락"}] ${item.title} (시도 ${item.attempts ?? "-"})`;
    lines.push(head);
    for (const note of item.reviewNotes) lines.push(`   - (${note.clause}) "${note.sentence}" — ${note.reason}`);
    if (item.outcome === "failed") lines.push(`   - 실패: ${item.failureKeys.join(", ") || "-"}`);
  });
  return lines.join("\n");
}
