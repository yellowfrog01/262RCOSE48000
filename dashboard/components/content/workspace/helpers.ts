import { BATCH_CONTENT_LOCKED_MESSAGE, type ContentStatus, type ContentType, type ContentViewItem } from "@/lib/content/contracts";
import { koMonthDayHour, koMonthDayTime } from "@/lib/format-ko";
import { STATUS_META } from "./constants";
import type { CreateForm, EditableContent, Filter } from "./types";

export function matchesFilter(status: ContentStatus, filter: Filter): boolean {
  if (filter === "all") return true;
  if (filter === "scheduled") return status === "review" || status === "approved";
  return status === filter;
}

/**
 * 고객에게 승인 완료는 내부 사정이다 — review/approved 를 "발행 예정" 하나로
 * 접고, published 는 "발행됨"으로 보여준다. 운영자는 작업 큐라서 4단계 유지.
 */
export function statusMetaFor(
  status: ContentStatus,
  canManage: boolean,
): { label: string; tone: string; dot: string } {
  if (!canManage) {
    if (status === "review" || status === "approved") {
      return {
        label: "발행 예정",
        tone: "bg-violet-50 text-violet-700",
        dot: "bg-violet-500",
      };
    }
    if (status === "published") {
      return {
        label: "발행됨",
        tone: "bg-emerald-50 text-emerald-700",
        dot: "bg-emerald-500",
      };
    }
  }
  return STATUS_META[status];
}

export function emptyCreateForm(): CreateForm {
  return {
    title: "",
    topic: "",
    content_type: "guide",
    length: "medium",
    goal: "AI가 반복해서 받는 질문에 답할 공식 근거 콘텐츠를 만듭니다.",
    target_axis: "",
    target_prompts: [],
  };
}

export function editable(item: ContentViewItem): EditableContent {
  return {
    title: item.title,
    topic: item.topic,
    content_type: item.content_type,
    length: item.length,
    goal: item.goal ?? "",
    summary: item.summary,
    body_markdown: item.body_markdown,
    target_axis: item.target_axis,
    meta_title: item.meta_title,
    meta_description: item.meta_description,
    slug: item.slug,
    published_url: item.published_url ?? "",
  };
}

export function sameEditable(item: ContentViewItem, draft: EditableContent): boolean {
  const base = editable(item);
  return (Object.keys(base) as Array<keyof EditableContent>).every(
    (key) => base[key] === draft[key],
  );
}

export function changedFields(
  item: ContentViewItem,
  draft: EditableContent,
): Record<string, unknown> {
  const base = editable(item);
  const patch: Record<string, unknown> = {};
  (Object.keys(base) as Array<keyof EditableContent>).forEach((key) => {
    if (base[key] === draft[key]) return;
    patch[key] =
      key === "published_url" ? draft[key].trim() || null : draft[key];
  });
  return patch;
}

export function formatDate(value: string): string {
  return koMonthDayTime(value);
}

export function inferType(format: string): ContentType {
  const normalized = format.toLowerCase();
  if (normalized.includes("비교")) return "comparison";
  if (normalized.includes("faq")) return "faq";
  if (normalized.includes("사례")) return "case";
  if (normalized.includes("관리")) return "care";
  return "guide";
}

export function errorMessage(code: string | undefined): string {
  switch (code) {
    case "content_storage_unavailable":
      return "콘텐츠 저장소가 아직 연결되지 않았습니다.";
    case "content_version_conflict":
      return "다른 화면에서 먼저 수정되었습니다. 페이지를 새로고침해 주세요.";
    case "invalid_content_status_transition":
      return "현재 상태에서는 해당 단계로 이동할 수 없습니다.";
    case "batch_content_locked":
      return BATCH_CONTENT_LOCKED_MESSAGE;
    case "content_fields_locked":
      return "검수 중인 본문은 수정 단계로 돌린 뒤 변경해 주세요.";
    case "content_transition_precondition":
      return "본문 또는 발행 URL을 먼저 준비해 주세요.";
    case "content_generation_unavailable":
      return "AI 작성 연결이 아직 준비되지 않았습니다.";
    case "content_knowledge_invalid":
      return "브랜드 지식 파일을 확인해야 AI 작성을 실행할 수 있습니다.";
    case "content_execution_busy":
      return "이 콘텐츠에서 다른 작업이 진행 중입니다. 잠시 후 다시 시도해 주세요.";
    case "content_plan_blocked":
      return "타겟 질문 구성이나 근거가 갖춰지지 않아 AI 작성을 보류했습니다. 타겟 프롬프트(질문 유형 혼합·비교 대상)와 팩트북 확인 상태를 점검해 주세요.";
    case "content_generation_provider_failed":
      return "AI 작성 요청이 일시적으로 실패했습니다. 다시 시도해 주세요.";
    case "content_generation_time_budget":
      return "AI 작성이 제한 시간(5분) 안에 끝나지 않았습니다. 다시 시도해 주세요.";
    case "content_generation_invalid_output":
    case "generated_content_failed_safety_check":
      return "AI 결과가 검증 기준을 통과하지 못했습니다. 지시를 조정해 다시 실행해 주세요.";
    case "content_generation_failed_quality_gate":
      return "자동 QA 하드게이트(금지 표현·제품 비중·CTA 상한)를 자동 수정 후에도 통과하지 못해 반려했습니다. 팩트북 금지 표현과 타겟 구성을 확인해 주세요.";
    case "content_publication_not_ready":
      return "발행 채널의 연결 검증이 필요합니다.";
    case "content_publication_provider_failed":
      return "외부 발행 요청이 실패했습니다. 연결 상태를 확인해 주세요.";
    case "content_not_ready_for_publication":
      return "승인된 본문과 요약이 있어야 발행할 수 있습니다.";
    case "forbidden":
      return "이 작업을 변경할 권한이 없습니다.";
    default:
      return "작업을 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.";
  }
}

export function formatApproveDeadline(value: string): string {
  return koMonthDayHour(value);
}

/** contentPublicationSlug(lib/content/execution-contracts)와 같은 규칙 — 발행 시 실제로 쓰이는 자동 슬러그. */
export function autoContentSlug(
  item: Pick<ContentViewItem, "id" | "content_type">,
): string {
  return `${item.content_type}-${item.id.replace(/-/g, "").slice(0, 12).toLowerCase()}`;
}

export function lengthBadge(
  length: number,
  min: number,
  max: number,
): { label: string; tone: string } {
  if (length === 0) return { label: "비어 있음", tone: "bg-ink-100 text-ink-500" };
  if (length < min) return { label: "짧음", tone: "bg-amber-50 text-amber-700" };
  if (length > max) return { label: "길어서 잘릴 수 있음", tone: "bg-amber-50 text-amber-700" };
  return { label: "적정", tone: "bg-teal-50 text-teal-700" };
}

/** 권장 길이 진행 바 + 판정 배지 — 레퍼런스의 필드별 길이 가이드 차용. */
