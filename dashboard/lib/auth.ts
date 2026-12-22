// 세션 서명/검증 — Edge(middleware)·Node(server component) 양쪽에서 동작.
// ⚠️ Edge 안전: 이 파일에서 bcrypt 등 Node 전용 모듈을 import 하지 말 것.
//    비번 해시/비교는 lib/accounts 의 Node 전용 경로(login 라우트·스크립트)에서만.
import { SignJWT, jwtVerify } from "jose";

export const SESSION_COOKIE = "geo_session";
const MAX_AGE_SEC = 60 * 60 * 24 * 7; // 7일

export interface Session {
  sub: string; // account id
  email: string;
  brand: string | null; // 1계정=1브랜드 (admin 은 null)
  admin: boolean;
  brands: string[]; // 값이 있으면 admin 여부와 무관하게 이 브랜드들로 제한
}

function secret(): Uint8Array {
  const s = process.env.SESSION_SECRET;
  if (!s) throw new Error("SESSION_SECRET 미설정");
  return new TextEncoder().encode(s);
}

export async function signSession(s: Session): Promise<string> {
  return new SignJWT({ email: s.email, brand: s.brand, admin: s.admin, brands: s.brands })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(s.sub)
    .setIssuedAt()
    .setExpirationTime(`${MAX_AGE_SEC}s`)
    .sign(secret());
}

export async function verifySession(token: string | undefined): Promise<Session | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secret());
    return {
      sub: String(payload.sub ?? ""),
      email: String(payload.email ?? ""),
      brand: payload.brand == null ? null : String(payload.brand),
      admin: Boolean(payload.admin),
      brands: Array.isArray(payload.brands)
        ? payload.brands.map((brand) => String(brand)).filter(Boolean)
        : [],
    };
  } catch {
    return null;
  }
}

// server component 에서 현재 세션 조회 (next/headers 쿠키).
export async function getSession(): Promise<Session | null> {
  // 동적 import: next/headers 는 server 전용이라 Edge middleware 번들 분리.
  const { cookies } = await import("next/headers");
  return verifySession(cookies().get(SESSION_COOKIE)?.value);
}

// Secure 쿠키는 https 에서만 전송됨 → 로컬 http dev 에선 secure 끔(안 그러면 로그인 무한루프).
const IS_PROD = process.env.NODE_ENV === "production";

export const sessionCookieOptions = {
  httpOnly: true,
  secure: IS_PROD,
  sameSite: "lax" as const,
  path: "/",
  maxAge: MAX_AGE_SEC,
};
