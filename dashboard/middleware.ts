import { NextResponse, type NextRequest } from "next/server";
import { verifySession, SESSION_COOKIE } from "@/lib/auth";
import {
  brandFromPath,
  canAccessBrand,
  fallbackBrand,
  isPublicPath,
} from "@/lib/access";
import { customerRedirect } from "@/lib/clinic/menu";

/**
 * 세션 기반 인증 + 브랜드 slug 인가 (단일 진입점).
 *  - 미로그인: 페이지는 /login 리다이렉트, /api/* 는 401.
 *  - 고객은 본인 브랜드 slug 만 접근, admin 은 전 브랜드.
 *  - Server Components 가 pathname 을 읽도록 x-pathname 헤더 주입.
 */

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  if (isPublicPath(pathname)) return injectPathname(req);

  const session = await verifySession(req.cookies.get(SESSION_COOKIE)?.value);
  const isApi = pathname.startsWith("/api/");

  // 1) 인증
  if (!session) {
    if (isApi) return new NextResponse("unauthorized", { status: 401 });
    const url = req.nextUrl.clone();
    url.pathname = "/login";
    url.search = "";
    return NextResponse.redirect(url);
  }

  // 2) 브랜드 slug 인가. 명시 grants는 admin 여부와 무관하게 제한한다.
  const slug = brandFromPath(pathname);
  if (slug && !canAccessBrand(session, slug)) {
    if (isApi) return new NextResponse("forbidden", { status: 403 });
    const url = req.nextUrl.clone();
    const fallback = fallbackBrand(session);
    url.pathname = fallback ? `/${fallback}` : "/login";
    url.search = "";
    return NextResponse.redirect(url);
  }

  // 3) 고객에게 숨기는 화면(run·trace·history 등)은 홈으로. admin 은 통과.
  if (!isApi) {
    const home = customerRedirect(pathname, session);
    if (home) {
      const url = req.nextUrl.clone();
      url.pathname = home;
      url.search = "";
      return NextResponse.redirect(url);
    }
  }

  return injectPathname(req);
}

function injectPathname(req: NextRequest) {
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-pathname", req.nextUrl.pathname);
  return NextResponse.next({ request: { headers: requestHeaders } });
}

export const config = {
  // 정적자산·로그인 화면만 제외. API 포함 전 경로를 게이트.
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
