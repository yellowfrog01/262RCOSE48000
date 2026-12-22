/**
 * Pure authentication/authorization policy shared by middleware and server pages.
 *
 * Keep this module Edge-safe: it must not import Node-only modules or database clients.
 */
export interface BrandScope {
  admin: boolean;
  brand: string | null;
  brands?: readonly string[] | null;
}

export type BrandCapability =
  | "read"
  | "brand:configure"
  | "content:write"
  | "content:approve" // 고객 검수 승인 (review→approved) — 고객 계정 허용
  | "content:confirm" // 월간 글 내용 확인 기록 — 병원 계정 전용 행위(라우트가 운영자를 거부), 본인 병원 글만
  | "content:report-url" // 월간 글 게시 주소 기록(표시용) — 고객 계정 허용
  | "site-fixes:update" // 홈페이지 수정 항목 완료 표시 — 고객 계정 허용, 본인 병원만(항목 키는 라우트가 현재 목록과 대조)
  | "factbook:write" // 팩트북 입력·확인 — 사실의 주인은 고객이므로 고객 계정 허용
  | "prompts:review" // 질문 확인 단계(prompts_review)에서 고객이 질문을 고침 — 상태·잠금은 라우트 로직이 확인
  | "inquiries:upload" // 문의 데이터 첨부(마스킹된 글만) — 고객 계정 허용. 병원별 inquiry_enabled 는 라우트가 확인
  | "measurement:write"
  | "review:write"
  | "audit:run";

const ADMIN_ONLY_CAPABILITIES = new Set<BrandCapability>([
  "brand:configure", // 측정 대상(자사명·경쟁사·가치 축) 정의 — 고객 입력은 onboarding submit·prompts:review 로만
  "content:write",
  "measurement:write",
  "review:write",
  "audit:run",
]);

const PUBLIC_PATHS = new Set([
  "/login",
  "/api/auth/login",
  "/signup",
  "/api/auth/signup",
  "/reset-password",
  "/api/auth/password-reset",
  "/terms", // 가입 전에 읽는 약관·처리방침
  "/privacy",
  "/api/cron/worker-health", // 세션 없음. 라우트가 CRON_SECRET 으로 직접 막는다
  "/logo.png",
  "/clinic-auto.svg",
  "/favicon.ico",
]);

function uniqueBrands(values: readonly string[] | null | undefined): string[] {
  return Array.from(
    new Set((values ?? []).map((value) => String(value).trim()).filter(Boolean)),
  ).sort();
}

/**
 * Return null for an unrestricted admin, otherwise the exact accessible brand list.
 * An explicit grants list always restricts an account, including an admin account.
 */
export function brandRestriction(scope: BrandScope): string[] | null {
  const grants = uniqueBrands(scope.brands);
  if (grants.length > 0) return grants;
  if (scope.admin) return null;
  const legacyBrand = String(scope.brand ?? "").trim();
  return legacyBrand ? [legacyBrand] : [];
}

export function canAccessBrand(scope: BrandScope, brand: string): boolean {
  const restriction = brandRestriction(scope);
  return restriction === null || restriction.includes(brand);
}

export function canUseBrandCapability(
  scope: BrandScope,
  brand: string,
  capability: BrandCapability,
): boolean {
  if (!canAccessBrand(scope, brand)) return false;
  return !ADMIN_ONLY_CAPABILITIES.has(capability) || scope.admin;
}

/** First safe redirect target for a restricted account. */
export function fallbackBrand(scope: BrandScope): string | null {
  const restriction = brandRestriction(scope);
  return restriction && restriction.length > 0 ? restriction[0] : null;
}

/**
 * Brand returned by login for backward compatibility.
 * Multi-brand accounts land on the chooser unless they are legacy non-admin users.
 */
export function loginBrand(scope: BrandScope): string | null {
  const grants = uniqueBrands(scope.brands);
  if (grants.length === 1) return grants[0];
  if (scope.admin) return null;
  return String(scope.brand ?? "").trim() || null;
}

/** Static files may be public, but an API path is never public by file extension. */
export function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.has(pathname);
}

function decodePathSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // Keep malformed input non-empty so a restricted account fails closed.
    return value;
  }
}

/** Extract the tenant slug from a page/API pathname, if it is tenant-scoped. */
export function brandFromPath(pathname: string): string | null {
  const api = pathname.match(/^\/api\/brands\/([^/]+)/);
  if (api) return decodePathSegment(api[1]);
  if (pathname.startsWith("/api/")) return null;
  const page = pathname.match(/^\/([^/]+)/);
  return page ? decodePathSegment(page[1]) : null;
}
