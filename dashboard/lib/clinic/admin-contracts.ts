/**
 * 운영자 병원 보드 계약 — 서버(admin.ts)·핸들러·클라이언트 컴포넌트가 공유한다.
 * 서버 전용 import 금지(클라이언트 번들에 들어간다).
 */
import { ONBOARDING_STATUS_LABELS, type OnboardingStatus } from "../onboarding/contracts";
import { maskPatterns } from "./inquiry-mask";
import { NEXT_ACTION_LABELS } from "../ops/contracts";
import { ENGINE_LABELS, ENGINE_ORDER, type EngineCode } from "../engines";

/** lib/paths.ts isValidSlug 와 같은 규칙(그쪽은 node:fs 를 끌어와 클라이언트에 못 넣는다). */
export function isSlug(slug: string): boolean {
  return /^[a-z0-9_-]+$/i.test(slug) && slug.length > 0 && slug.length < 64;
}

/** 하루 가입이 이 값에 이르면 운영자 웹훅으로 한 번 알리고 보드 상단에 표시한다. 상한(SIGNUP_DAILY_CAP)보다 먼저 울려야 한다. */
export const ADMIN_SIGNUP_ALERT_THRESHOLD = 10;
export const SUPPORT_KINDS = ["문의", "오류", "환불", "기타"] as const;
export type SupportKind = (typeof SUPPORT_KINDS)[number];
export const SUPPORT_MINUTES_MAX = 600;
export const SUPPORT_NOTE_MAX = 500;
/** 열린 실패 = 이 기간의 ops_events level=error */
export const OPEN_FAILURE_DAYS = 7;
/** 일꾼 박동이 이만큼 없으면 경고 */
export const HEARTBEAT_STALE_MS = 2 * 3600_000;

export const HOLD_ACTIONS = ["recheck", "publish", "discard"] as const;
export type HoldAction = (typeof HOLD_ACTIONS)[number];
/**
 * 엔진 실패 보류에서 고르는 것. 일꾼(ops/tick.py)에는 run_audit 요청의 payload.mode 로 간다
 * (RESUME_FAILED_MODE·PUBLISH_PARTIAL_MODE 와 같은 값). 보류 중에도 이 두 mode 만 받는다.
 */
export const ENGINE_HOLD_ACTIONS = ["resume_failed", "publish_partial"] as const;
export type EngineHoldAction = (typeof ENGINE_HOLD_ACTIONS)[number];
/** ops/tick.py ENGINE_FAILED_PREFIX 와 같아야 한다. held_reason 이 이것으로 시작하면 엔진 실패 보류. */
export const ENGINE_FAILED_PREFIX = "엔진 실패";
/** 측정에 쓸 수 있는 엔진(03 API 엔진). rufus 는 브라우저 수집이라 뺀다. ops/tick.py ALLOWED_ENGINES 와 같다. */
export const MEASUREMENT_ENGINES = ENGINE_ORDER.filter((e) => e !== "rufus") as EngineCode[];
/** brand_ops.engines 가 비었을 때 일꾼이 쓰는 값(ops/tick.py CLINIC_ENGINES, 0024 기본값). */
export const DEFAULT_CLINIC_ENGINES = ["openai", "gemini", "searchapi"];

export function engineLabelFor(code: string): string {
  return ENGINE_LABELS[code as EngineCode] ?? code;
}

/** 서버가 한 번 더 검증한다. 중복은 하나로, 순서는 입력 순서. */
export function validateEngines(input: unknown): { ok: true; value: string[] } | { ok: false; error: string } {
  if (!Array.isArray(input)) return { ok: false, error: "engines 는 목록이어야 합니다" };
  const out: string[] = [];
  for (const item of input) {
    if (typeof item !== "string" || !(MEASUREMENT_ENGINES as string[]).includes(item)) {
      return { ok: false, error: `측정에 쓸 수 없는 엔진: ${String(item)}` };
    }
    if (!out.includes(item)) out.push(item);
  }
  if (out.length === 0) return { ok: false, error: "엔진을 하나 이상 골라야 합니다" };
  return { ok: true, value: out };
}

export function parseEngines(value: unknown): string[] {
  const list = String(value ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return list.length > 0 ? [...new Set(list)] : [...DEFAULT_CLINIC_ENGINES];
}
export const CYCLE_ACTIONS = ["pause", "resume", "unblock"] as const;
export type CycleAction = (typeof CYCLE_ACTIONS)[number];

export const CONTENT_HOLD_LABELS: Record<string, string> = {
  awaiting_medical_eval: "의료광고 실측 평가 대기",
  budget_cap: "월 예산 상한",
  medical_judge_unavailable: "의료광고 검사기 사용 불가",
  factbook_unconfirmed: "팩트북 미확인",
  no_diagnosis: "진단 결과 없음",
  unpriced_model: "모델 단가 미등록",
};

export interface ClinicBoardRow {
  slug: string;
  name: string;
  status: string;
  statusLabel: string;
  nextAction: string | null;
  nextActionLabel: string;
  nextActionNote: string | null;
  heldReason: string | null;
  contentHoldReason: string | null;
  blockedReason: string | null;
  /** brand_ops 행이 없으면 null */
  cycleEnabled: boolean | null;
  inquiryEnabled: boolean;
  monthCostUsd: number;
  monthSupportMinutes: number;
  signupCountToday: number;
  openFailures7d: number;
  /** 일꾼이 아직 집어가지 않은 요청 종류 */
  pendingRequest: string | null;
  /** 병원이 보낸 정보 변경 요청 중 아직 닫지 않은 것 */
  infoChangeRequests: { id: string; note: string; createdAt: string }[];
  /** 측정 엔진(brand_ops.engines, 비면 기본값) */
  engines: string[];
}

export interface ClinicBoard {
  rows: ClinicBoardRow[];
  lastHeartbeatAt: string | null;
  signupsToday: number;
  signupsFlagged: boolean;
  /** 이번 달(KST) 시작 — 화면 문구용 */
  monthLabel: string;
}

export function heldStatusLabel(status: string): string {
  if (status === "held") return "공개 보류";
  return ONBOARDING_STATUS_LABELS[status as OnboardingStatus] ?? (status === "unknown" ? "상태 없음" : status);
}

export function nextActionLabel(code: string | null): string {
  if (!code) return "일꾼 대기";
  return NEXT_ACTION_LABELS[code] ?? code;
}

// ---------- KST 경계 ----------

const KST_OFFSET_MS = 9 * 3600_000;

/** 이번 달 1일 00:00 KST 를 UTC Date 로. */
export function kstMonthStart(now: Date): Date {
  const kst = new Date(now.getTime() + KST_OFFSET_MS);
  return new Date(Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), 1) - KST_OFFSET_MS);
}

/** 오늘 00:00 KST 를 UTC Date 로. */
export function kstDayStart(now: Date): Date {
  const kst = new Date(now.getTime() + KST_OFFSET_MS);
  return new Date(Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate()) - KST_OFFSET_MS);
}

export function kstMonthLabel(now: Date): string {
  const kst = new Date(now.getTime() + KST_OFFSET_MS);
  return `${kst.getUTCFullYear()}-${String(kst.getUTCMonth() + 1).padStart(2, "0")}`;
}

// ---------- 상담 기록 검증 ----------

export interface SupportLogInput {
  brand: string;
  kind: string;
  minutes: number;
  note?: string;
}

export type SupportLogValidation =
  | { ok: true; value: { brand: string; kind: SupportKind; minutes: number; note: string | null } }
  | { ok: false; error: string };

/** 서버가 한 번 더 검증한다. 화면 검증은 편의일 뿐이다. */
export function validateSupportLog(input: Record<string, unknown>): SupportLogValidation {
  const brand = input.brand;
  if (typeof brand !== "string" || !isSlug(brand)) return { ok: false, error: "병원 값이 올바르지 않습니다" };
  const kind = input.kind;
  if (typeof kind !== "string" || !(SUPPORT_KINDS as readonly string[]).includes(kind)) {
    return { ok: false, error: `종류는 ${SUPPORT_KINDS.join("·")} 중 하나여야 합니다` };
  }
  const minutes = input.minutes;
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 0 || minutes > SUPPORT_MINUTES_MAX) {
    return { ok: false, error: `분은 0~${SUPPORT_MINUTES_MAX} 사이 정수여야 합니다` };
  }
  let note: string | null = null;
  if (input.note != null) {
    if (typeof input.note !== "string") return { ok: false, error: "메모 형식이 올바르지 않습니다" };
    const trimmed = input.note.trim();
    if (trimmed.length > SUPPORT_NOTE_MAX) return { ok: false, error: `메모는 ${SUPPORT_NOTE_MAX}자까지입니다` };
    if (maskPatterns(trimmed).count > 0) {
      return { ok: false, error: "메모에 전화번호·이메일 등 개인 정보가 있습니다. 지우고 다시 저장하세요" };
    }
    note = trimmed || null;
  }
  return { ok: true, value: { brand, kind: kind as SupportKind, minutes, note } };
}

// ---------- 버튼 ----------

export interface AdminAction {
  id: string;
  label: string;
  tone: "primary" | "neutral" | "danger";
  endpoint: "hold" | "cycle" | "inquiry";
  body: Record<string, unknown>;
  confirm?: string;
}

export function isHeld(row: ClinicBoardRow): boolean {
  return row.status === "held" || row.nextAction === "held" || Boolean(row.heldReason);
}

export function isEngineHold(row: ClinicBoardRow): boolean {
  return Boolean(row.heldReason?.startsWith(ENGINE_FAILED_PREFIX));
}

/** 이 병원에서 사람이 누를 수 있는 것만. 리포트·리마인드 수동 버튼은 없다(해당 단계가 없어졌다). */
export function actionsFor(row: ClinicBoardRow): AdminAction[] {
  const out: AdminAction[] = [];
  if (!row.pendingRequest) {
    if (isHeld(row) && isEngineHold(row)) {
      // 엔진이 빠진 run 은 04~06 도 안 돌았다 — 그대로 공개·재점검은 없다.
      out.push(
        {
          id: "resume_failed",
          label: "실패 엔진만 재개",
          tone: "primary",
          endpoint: "hold",
          body: { action: "resume_failed" },
          confirm: `${row.heldReason ?? ""}\n\n크레딧 충전·키 수정을 마쳤나요? 같은 측정을 이어서 실패한 호출만 다시 합니다(성공분은 다시 과금되지 않음). 진행할까요?`,
        },
        {
          id: "publish_partial",
          label: "이번 달만 성공 엔진으로 발행",
          tone: "neutral",
          endpoint: "hold",
          body: { action: "publish_partial" },
          confirm: `${row.heldReason ?? ""}\n\n실패한 엔진을 빼고 이번 달 결과를 발행합니다. 발행 기록에 '일부 엔진'으로 남고 다음 달에는 원래 엔진으로 잽니다. 진행할까요?`,
        },
        {
          id: "discard",
          label: "폐기",
          tone: "danger",
          endpoint: "hold",
          body: { action: "discard" },
          confirm: `${row.heldReason ?? ""}\n\n이 측정 결과를 버립니다. 되돌릴 수 없습니다. 진행할까요?`,
        },
      );
    } else if (isHeld(row)) {
      out.push(
        { id: "recheck", label: "재점검", tone: "neutral", endpoint: "hold", body: { action: "recheck" } },
        {
          id: "publish",
          label: "공개 해제",
          tone: "primary",
          endpoint: "hold",
          body: { action: "publish" },
          confirm: `${row.heldReason ?? ""}\n\n점검을 통과하지 못한 결과를 고객에게 공개합니다. 진행할까요?`,
        },
        {
          id: "discard",
          label: "폐기",
          tone: "danger",
          endpoint: "hold",
          body: { action: "discard" },
          confirm: `${row.heldReason ?? ""}\n\n이 측정 결과를 버립니다. 되돌릴 수 없습니다. 진행할까요?`,
        },
      );
    }
    if (row.blockedReason) {
      out.push({
        id: "unblock",
        label: "막힘 해제",
        tone: "danger",
        endpoint: "cycle",
        body: { action: "unblock" },
        confirm: `막힘 사유를 확인했나요?\n\n${row.blockedReason}\n\n해제하면 다음 점검에서 한 번 더 시도합니다.`,
      });
    }
    if (row.cycleEnabled === true && row.status === "live") {
      out.push({ id: "pause", label: "일시정지", tone: "neutral", endpoint: "cycle", body: { action: "pause" } });
    } else if (row.cycleEnabled === false) {
      out.push({ id: "resume", label: "재개", tone: "primary", endpoint: "cycle", body: { action: "resume" } });
    }
  }
  out.push(
    row.inquiryEnabled
      ? {
          id: "inquiry_off",
          label: "문의 데이터 끄기",
          tone: "neutral",
          endpoint: "inquiry",
          body: { enabled: false },
          confirm: "끄면 저장된 문의 요약이 다음 점검에서 삭제(지워짐)됩니다. 진행할까요?",
        }
      : {
          id: "inquiry_on",
          label: "문의 데이터 켜기",
          tone: "neutral",
          endpoint: "inquiry",
          body: { enabled: true },
        },
  );
  return out;
}
