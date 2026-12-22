/**
 * 운영 상태판 계약 — 서버(lib/ops/index.ts)·클라이언트(components/ops/OpsBoard.tsx)·
 * API(app/api/ops/requests) 가 공유한다. 서버 전용 import 금지.
 *
 * 일꾼(ops/tick.py) 이 brand_ops.next_action 에 쓰는 코드와 여기 라벨이 같아야 한다.
 * HUMAN_ACTIONS 도 ops/tick.py 의 HUMAN_ACTIONS 와 같은 집합이어야 한다.
 */
import { z } from "zod";

export const OPS_REQUEST_KINDS = [
  "run_audit",
  "postprocess_publish",
  "unblock",
  "pause_cycle",
  "resume_cycle",
  "report_sent", // 더는 쓰지 않는다. 지난 요청 호환용
  "reminder_sent",
  "set_limits",
  "release_hold",
] as const;
export type OpsRequestKind = (typeof OPS_REQUEST_KINDS)[number];

export const OpsRequestSchema = z
  .object({
    brand: z.string().min(1).max(80),
    kind: z.enum(OPS_REQUEST_KINDS),
    payload: z.record(z.unknown()).default({}),
    note: z.string().max(500).optional(),
  })
  .strict();
export type OpsRequestInput = z.infer<typeof OpsRequestSchema>;

/** 사람이 해야 할 일로 표시하는 next_action 코드 (ops/tick.py HUMAN_ACTIONS 와 동일) */
export const HUMAN_ACTIONS = new Set<string>([
  "research_failed",
  "remind_customer",
  "confirm_design",
  "blocked",
  "held",
  "engine_credit_low",
]);

export const NEXT_ACTION_LABELS: Record<string, string> = {
  wait_research: "사전 조사 진행 중",
  research_failed: "조사 실패 — 재시도 필요",
  wait_customer: "고객 정보 확인 대기",
  wait_inquiries: "문의 요약 대기 (최대 10분)",
  remind_customer: "고객 리마인드 필요",
  confirm_design: "측정 설계 확정 필요",
  generating: "팩트북·질문 생성 중",
  prompts_review: "질문 확인 대기 중",
  audit: "측정 시작 예정",
  auditing: "측정·집계 실행 중",
  auditing_dashboard: "대시보드에서 시작한 감사 실행 중",
  gate: "공개 점검 중",
  held: "공개 보류 — 공개 또는 폐기 필요",
  blocked: "막힘 — 확인 필요",
  budget_blocked: "예산 상한으로 측정 보류",
  engine_credit_low: "엔진 크레딧·키 문제로 측정 보류 — 충전·수정 필요",
  retry_wait: "직전 실패 — 자동 재시도 대기",
  wait_cycle: "다음 재측정 대기",
  paused: "정기 재측정 일시정지",
  unknown: "상태 해석 불가",
};

/** 일꾼이 이만큼 안 돌았으면 상태판 상단에 경고 */
export const TICK_STALE_HOURS = 2;

export interface OpsRowOps {
  cycle_enabled: boolean;
  audit_interval_days: number;
  max_calls: number;
  max_cost_usd: number;
  next_audit_at: string | null;
  last_published_run_id: string | null;
  last_published_at: string | null;
  last_audit_cost_usd: number | null;
  report_due_run_id: string | null;
  blocked_reason: string | null;
  consecutive_failures: number;
  next_action: string | null;
  next_action_note: string | null;
  next_action_at: string | null;
  last_tick_at: string | null;
}

export interface OpsEventRow {
  level: "info" | "warn" | "error" | "action";
  kind: string;
  message: string;
  created_at: string;
}

export interface OpsBoardRow {
  slug: string;
  name: string;
  /** brand_onboarding.status, 없으면 발행 이력으로 live/unknown */
  status: string;
  statusLabel: string;
  statusSince: string | null;
  publishedRunId: string | null;
  ops: OpsRowOps | null;
  /** 아직 일꾼이 집어가지 않은 요청 종류 */
  pendingRequest: OpsRequestKind | null;
  events: OpsEventRow[];
}

export interface BoardButton {
  kind: OpsRequestKind;
  label: string;
  tone: "primary" | "neutral" | "danger";
  payload?: Record<string, unknown>;
  /** 누르기 전에 확인할 문구 (유료 실행 등) */
  confirm?: string;
}

export interface HumanAction {
  code: string;
  label: string;
  note: string | null;
  href: string | null;
}

/** 이 행에서 사람이 지금 해야 할 일. 없으면 null. */
export function humanActionFor(row: OpsBoardRow): HumanAction | null {
  const code = row.ops?.next_action ?? null;
  if (!code || !HUMAN_ACTIONS.has(code)) return null;
  const hrefByCode: Record<string, string | null> = {
    confirm_design: `/${row.slug}/onboarding/confirm`,
    held: `/${row.slug}`,
    research_failed: null,
    remind_customer: `/${row.slug}/onboarding`,
    blocked: null,
    engine_credit_low: null,
  };
  return {
    code,
    label: NEXT_ACTION_LABELS[code] ?? code,
    note: row.ops?.next_action_note ?? null,
    href: hrefByCode[code] ?? null,
  };
}

/** 이 행에 보여줄 버튼 — 사람이 눌러야 할 것만, 순서대로. */
export function buttonsFor(row: OpsBoardRow): BoardButton[] {
  const out: BoardButton[] = [];
  const ops = row.ops;
  const next = ops?.next_action ?? null;
  if (row.pendingRequest) return out; // 요청이 이미 큐에 있으면 중복 버튼 없음

  if (next === "held") {
    const reason = ops?.next_action_note ?? "";
    out.push(
      {
        kind: "release_hold",
        label: "그대로 공개",
        tone: "primary",
        payload: { action: "publish" },
        confirm: `${reason}\n\n이 결과를 고객에게 공개합니다. 진행할까요?`,
      },
      {
        kind: "release_hold",
        label: "결과 폐기",
        tone: "danger",
        payload: { action: "discard" },
        confirm: `${reason}\n\n이 결과를 버립니다. 첫 측정이면 다음 tick 에 예산 안에서 새로 측정합니다. 진행할까요?`,
      },
    );
  }
  if (next === "remind_customer") {
    out.push({ kind: "reminder_sent", label: "리마인드 보냈음", tone: "primary" });
  }
  if (ops?.blocked_reason) {
    out.push({
      kind: "unblock",
      label: "막힘 해제 (1회 강제 재시도)",
      tone: "danger",
      confirm: `막힘 사유를 확인했나요?\n\n${ops.blocked_reason}\n\n해제하면 다음 tick 에 --force 로 한 번 더 시도합니다.`,
    });
  }
  if (["audit_ready", "auditing", "live"].includes(row.status) && !ops?.blocked_reason && next !== "held") {
    if (!row.publishedRunId) {
      out.push({
        kind: "postprocess_publish",
        label: "로컬 run 발행만",
        tone: "neutral",
        confirm: "로컬에 있는 최신 미발행 run 을 파싱·집계·발행합니다 (측정 비용 없음, 파싱 비용만). 진행할까요?",
      });
    }
    const calls = ops?.max_calls ?? 200;
    const cost = ops?.max_cost_usd ?? 30;
    out.push({
      kind: "run_audit",
      label: "지금 측정",
      tone: "neutral",
      payload: { mode: "fresh" },
      confirm: `새 측정을 시작합니다. 상한: ${calls}콜 / $${cost}. 진행할까요?`,
    });
  }
  if (row.status === "live" && ops) {
    out.push(
      ops.cycle_enabled
        ? { kind: "pause_cycle", label: "정기 재측정 멈춤", tone: "neutral" }
        : { kind: "resume_cycle", label: "정기 재측정 재개", tone: "primary" },
    );
  }
  return out;
}

export function tickIsStale(lastTickAt: string | null, nowMs: number = Date.now()): boolean {
  if (!lastTickAt) return true;
  const t = new Date(lastTickAt).getTime();
  if (!Number.isFinite(t)) return true;
  return nowMs - t > TICK_STALE_HOURS * 3_600_000;
}

/** 상단 요약: 사람 필요 / 막힘 / 자동 진행 개수 */
export function summarizeBoard(rows: OpsBoardRow[]): { human: number; blocked: number; auto: number } {
  let human = 0;
  let blocked = 0;
  for (const row of rows) {
    if (row.ops?.blocked_reason) blocked += 1;
    if (humanActionFor(row)) human += 1;
  }
  return { human, blocked, auto: rows.length - human };
}
