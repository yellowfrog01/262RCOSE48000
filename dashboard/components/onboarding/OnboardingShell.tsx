import type { OnboardingStatus } from "@/lib/onboarding/contracts";

/**
 * 온보딩 게이팅 헬퍼 — 온보딩 중인 브랜드는 일반 대시보드 셸(Sidebar/Topbar)
 * 안에서 렌더되고, 사이드바의 다른 탭은 비활성화된다(Sidebar onboarding prop).
 * 여기는 layout 게이팅이 쓰는 경로 판정만 담당한다.
 *
 * 고객에게 보이는 단계는 2개: 정보 확인(입력 전·중) → 질문 검수(그 이후).
 * 내부 상태 머신(11개 상태)은 그대로다.
 */

/** 정보 확인 단계(고객 입력 이전·중)에 속하는 상태들. */
const INFO_STEP_STATUSES: OnboardingStatus[] = [
  "created",
  "researching",
  "research_failed",
  "awaiting_customer",
  "submitted",
];

export function isInfoStep(status: OnboardingStatus): boolean {
  return INFO_STEP_STATUSES.includes(status);
}

/** 고객이 지금 있어야 할 홈 경로 — layout 리다이렉트와 페이지 분기가 공유. */
export function onboardingHomePath(brand: string, status: OnboardingStatus): string {
  return isInfoStep(status) ? `/${brand}/onboarding` : `/${brand}/prompts`;
}

/** 온보딩 중 접근 가능한 경로 판정 — layout 게이팅에서 사용. */
export function onboardingPathAllowed(
  pathname: string,
  brand: string,
  status: OnboardingStatus,
  isAdmin: boolean,
): boolean {
  const base = `/${brand}`;
  const rel = pathname.startsWith(base) ? pathname.slice(base.length) || "/" : pathname;
  if (rel === "/onboarding" || rel === "/onboarding/") return true;
  if (rel.startsWith("/onboarding/confirm")) return isAdmin;
  if (rel === "/prompts" || rel.startsWith("/prompts/")) return true;
  if (isAdmin && (rel === "/brands" || rel === "/factbook" || rel.startsWith("/api/"))) {
    return true;
  }
  return false;
}
