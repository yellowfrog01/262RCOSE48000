/**
 * 병원(고객) 메뉴와 숨김 경로 규칙. Edge-safe 순수 모듈 — JSX·아이콘 import 금지.
 * 아이콘은 키만 들고 있고 Sidebar 가 lucide 아이콘으로 해석한다.
 */
import type { BrandScope } from "../access";

export type NavIconKey = "home" | "diagnosis" | "content" | "site" | "clinic";

export interface CustomerNavItem {
  label: string;
  href: string;
  icon: NavIconKey;
  /** 활성 판정 방식 — exact: 정확히 일치(홈), prefix: 하위 경로 포함 */
  match: "exact" | "prefix";
}

export interface NavGroup {
  label: string;
  items: CustomerNavItem[];
}

export function customerNav(base: string): NavGroup[] {
  return [
    {
      label: "메뉴",
      items: [
        { label: "홈", href: base, icon: "home", match: "exact" },
        { label: "AI 진단", href: `${base}/diagnosis`, icon: "diagnosis", match: "prefix" },
        { label: "콘텐츠", href: `${base}/content`, icon: "content", match: "prefix" },
        { label: "홈페이지 수정", href: `${base}/site-audit`, icon: "site", match: "prefix" },
        { label: "병원 정보", href: `${base}/onboarding`, icon: "clinic", match: "prefix" },
      ],
    },
  ];
}

/**
 * 고객에게 숨기는 `/[brand]/<segment>` 경로. 세그먼트 단위 정확 일치이고 하위 경로도 포함한다.
 * 두 단계 항목("a/b")은 `/[brand]/a/b` 와 그 하위만 숨긴다.
 * 전문가 화면(prompts·sources)은 여기 없다 — 메뉴에는 없지만 링크로 들어간다.
 */
export const CUSTOMER_HIDDEN_SEGMENTS: readonly string[] = [
  "run",
  "trace",
  "history",
  "method",
  "plan",
  "print",
  "review",
  "competitor-review",
  "factbook",
  "content-opportunities",
  "brands",
  "raw", // 원본 응답 다운로드 — 운영자 전용
  "onboarding/confirm", // 운영자 측정 설계 확정
  "fact-watch", // AI 오답 감시 — 운영자 전용
];

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function pageSegments(pathname: string): string[] | null {
  if (pathname.startsWith("/api/")) return null;
  return pathname.split("/").filter(Boolean).map(decodeSegment);
}

export function isCustomerHiddenPath(pathname: string): boolean {
  const segs = pageSegments(pathname);
  if (!segs || segs.length < 2) return false;
  const rest = segs.slice(1);
  return CUSTOMER_HIDDEN_SEGMENTS.some((hidden) => {
    const parts = hidden.split("/");
    return parts.every((part, i) => rest[i] === part);
  });
}

/** 미들웨어 판정: 고객이 숨김 경로를 열면 `/[brand]` 로 보낸다. admin·API·그 밖의 경로는 null. */
export function customerRedirect(pathname: string, session: BrandScope): string | null {
  if (session.admin) return null;
  if (!isCustomerHiddenPath(pathname)) return null;
  const segs = pageSegments(pathname)!;
  return `/${encodeURIComponent(segs[0])}`;
}
