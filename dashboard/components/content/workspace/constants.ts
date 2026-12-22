import type { ContentLength, ContentStatus, ContentType } from "@/lib/content/contracts";
import type { DetailMode, Filter } from "./types";

export const STATUS_META: Record<ContentStatus, { label: string; tone: string; dot: string }> = {
  requested: {
    label: "요청됨",
    tone: "bg-sky-50 text-sky-700",
    dot: "bg-sky-500",
  },
  drafting: {
    label: "작성 중",
    tone: "bg-amber-50 text-amber-700",
    dot: "bg-amber-500",
  },
  review: {
    label: "검수 대기",
    tone: "bg-violet-50 text-violet-700",
    dot: "bg-violet-500",
  },
  approved: {
    label: "승인됨",
    tone: "bg-teal-50 text-teal-700",
    dot: "bg-teal-500",
  },
  published: {
    label: "발행 완료",
    tone: "bg-emerald-50 text-emerald-700",
    dot: "bg-emerald-500",
  },
  cancelled: {
    label: "취소됨",
    tone: "bg-ink-100 text-ink-500",
    dot: "bg-ink-400",
  },
};

/** internalOnly 탭은 고객 화면에서 아예 렌더링하지 않는다. */
export const DETAIL_TABS: Array<{
  value: DetailMode;
  label: string;
  internalOnly?: boolean;
}> = [
  { value: "preview", label: "미리보기" },
  { value: "edit", label: "편집", internalOnly: true },
  { value: "meta", label: "메타·노출" },
  { value: "provenance", label: "제작 근거" },
];

export const TYPE_OPTIONS: Array<{ value: ContentType; label: string }> = [
  { value: "guide", label: "가이드" },
  { value: "comparison", label: "비교" },
  { value: "faq", label: "FAQ" },
  { value: "case", label: "사례" },
  { value: "care", label: "관리법" },
];

export const LENGTH_OPTIONS: Array<{ value: ContentLength; label: string }> = [
  { value: "short", label: "짧게 · 1,000~1,500자" },
  { value: "medium", label: "보통 · 1,800~2,500자" },
  { value: "long", label: "길게 · 2,800~3,800자" },
];

export const FILTERS: Array<{ value: Filter; label: string }> = [
  { value: "all", label: "전체" },
  { value: "requested", label: "요청" },
  { value: "drafting", label: "작성 중" },
  { value: "review", label: "검수" },
  { value: "approved", label: "승인" },
  { value: "published", label: "발행" },
];

export const CUSTOMER_FILTERS: Array<{ value: Filter; label: string }> = [
  { value: "all", label: "전체" },
  { value: "scheduled", label: "발행 예정" },
  { value: "published", label: "발행됨" },
];
