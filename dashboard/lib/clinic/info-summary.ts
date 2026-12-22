/**
 * "병원 정보" 화면의 분기와 읽기 전용 요약. 순수 함수만 둔다.
 * 제출 뒤에는 정보를 직접 고치지 않는다(측정 설계가 잠겼다). 고칠 내용은 변경 요청으로 받는다.
 */
import { isInfoStep } from "../../components/onboarding/OnboardingShell";
import { REQUIRED_FIELDS, type OnboardingStatus, type OnboardingView } from "../onboarding/contracts";
import { resolveFinalItems } from "../onboarding/generate";

export type OnboardingPageMode = "form" | "summary" | "progress";

export function onboardingPageMode(status: OnboardingStatus, isAdmin: boolean): OnboardingPageMode {
  if (status === "awaiting_customer" || status === "submitted") return "form";
  return !isAdmin && !isInfoStep(status) ? "summary" : "progress";
}

export interface ClinicInfoRow {
  label: string;
  values: string[];
}

export function clinicInfoRows(state: OnboardingView): ClinicInfoRow[] {
  const finals = resolveFinalItems(state.research, state.customer_answers);
  const rows: ClinicInfoRow[] = [{ label: "병원 이름", values: [state.display_name] }];
  const push = (label: string, values: string[] | undefined) => {
    const clean = (values ?? []).map((value) => value.trim()).filter(Boolean);
    if (clean.length > 0) rows.push({ label, values: clean });
  };
  const shown = new Set<string>();
  for (const field of REQUIRED_FIELDS) {
    shown.add(field.answerKey);
    push(field.label, finals.get(field.answerKey));
  }
  for (const item of state.research?.items ?? []) {
    if (shown.has(item.key)) continue;
    shown.add(item.key);
    push(item.label, finals.get(item.key));
  }
  const answers = state.customer_answers;
  push("고객이 찾는 이유", answers?.strengths_text ? [answers.strengths_text] : []);
  push("의식하는 경쟁 병원", answers?.competition_text ? [answers.competition_text] : []);
  push("강점", answers?.differentiators_confirmed);
  return rows;
}

const INQUIRY_OPEN_STATUSES: readonly OnboardingStatus[] = [
  "awaiting_customer", "submitted", "operator_confirming", "generating", "prompts_review",
];

/** 질문을 확인해 잠그기 전까지만 문의를 받는다. 라우트도 같은 함수로 막는다. */
export function inquiryUploadOpen(state: Pick<OnboardingView, "status" | "prompts_locked_at">): boolean {
  return !state.prompts_locked_at && INQUIRY_OPEN_STATUSES.includes(state.status);
}

/** 질문 생성은 그 시점의 요약만 읽는다. 이미 만든 질문에는 저절로 들어가지 않으므로 올리기 전에 말한다. */
export function inquiryUploadNotice(state: Pick<OnboardingView, "status">): string | null {
  return state.status === "prompts_review"
    ? "질문이 이미 만들어져 있어, 지금 올리는 문의는 이번 질문에 바로 반영되지 않습니다. 반영을 원하시면 아래 변경 요청으로 알려 주세요."
    : null;
}
