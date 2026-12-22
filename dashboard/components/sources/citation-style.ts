import type { SourceAffiliation } from "@/lib/citations";

// 인용 출처 화면 공유 스타일 — 서버/클라이언트 컴포넌트 양쪽에서 import.

// 보편 채널 분류 색상 (lib/citations/index.ts RULES 와 동일 키)
export const BUCKET_COLORS: Record<string, string> = {
  official: "#0ea5e9",
  commerce: "#14b8a6",
  news: "#2563eb",
  portal: "#0891b2",
  review: "#f59e0b",
  blog: "#16a34a",
  community: "#ec4899",
  video: "#ef4444",
  social: "#a855f7",
  reference: "#14b8a6",
  etc: "#94a3b8",
};
const FALLBACK_COLORS = ["#eab308", "#f472b6", "#a3e635", "#fb923c", "#22d3ee"];

export function bucketColor(key: string, i: number): string {
  return BUCKET_COLORS[key] ?? FALLBACK_COLORS[i % FALLBACK_COLORS.length];
}

// 보편 채널 11분류 (RULES + official + etc). 0건이어도 빈 막대로 노출.
export const CANON_BUCKETS: { key: string; label: string }[] = [
  { key: "official", label: "공식·1차" },
  { key: "commerce", label: "커머스" },
  { key: "news", label: "뉴스·언론" },
  { key: "portal", label: "포털" },
  { key: "review", label: "리뷰·평점" },
  { key: "blog", label: "블로그" },
  { key: "community", label: "커뮤니티·Q&A" },
  { key: "video", label: "동영상" },
  { key: "social", label: "SNS" },
  { key: "reference", label: "백과·레퍼런스" },
  { key: "etc", label: "기타 정보 사이트" },
];

// 소속 색 — 자사(주인공)/경쟁사(보조)/외부(=기회 갭)
export const AFF_OWNED = "var(--accent)";
export const AFF_COMPETITOR = "#f43f5e";
export const AFF_THIRD = "#d4d4d8";

// 콘텐츠 주체 색 — 우리 다룸 / 경쟁사 다룸 / 무관
export const SUBJ_OURS = "#14b8a6";
export const SUBJ_COMP = "#f43f5e";
export const SUBJ_NONE = "#d4d4d8";

// 콘텐츠 유형(form) 색 — 도넛/범례용
export const FORM_COLORS: Record<string, string> = {
  ranked_list: "#14b8a6",
  comparison: "#2563eb",
  detail: "#16a34a",
  catalog: "#a855f7",
  pricing: "#ec4899",
  guide: "#14b8a6",
  editorial: "#0891b2",
  homepage: "#f59e0b",
  etc: "#94a3b8",
};
const FORM_FALLBACK = ["#eab308", "#f472b6", "#a3e635", "#fb923c", "#22d3ee"];
export function formColor(key: string, i: number): string {
  return FORM_COLORS[key] ?? FORM_FALLBACK[i % FORM_FALLBACK.length];
}

export const AFFILIATION_LABELS: Record<SourceAffiliation, string> = {
  owned: "자사",
  competitor: "경쟁사",
  third_party: "외부",
};

export function affiliationClass(value: SourceAffiliation): string {
  if (value === "owned") return "border-teal-200 bg-teal-50 text-teal-700";
  if (value === "competitor") return "border-rose-200 bg-rose-50 text-rose-700";
  return "border-ink-200 bg-ink-50 text-ink-600";
}
