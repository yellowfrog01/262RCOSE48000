// signup / password-reset 라우트의 실제 처리 — 라우트 파일은 이 함수를 부르기만 한다(시험 가능하게 분리).
import { createHmac } from "node:crypto";
import bcrypt from "bcryptjs";
import { NextResponse } from "next/server";
import { loginBrand } from "../access";
import { findAccountByEmail } from "../accounts";
import { signSession, SESSION_COOKIE, sessionCookieOptions } from "../auth";
import { getServiceClient, supabaseEnabled } from "../supabase";
import { requestPasswordReset, resetPassword } from "./password-reset";
import {
  ClinicSignupError,
  createClinicAccount,
  normalizeEmail,
  type ClinicDeps,
} from "./signup";
import {
  LOGIN_LOCKED_MESSAGE,
  LOGIN_UNAVAILABLE_MESSAGE,
  clearLoginAttempts,
  hashAccountKey,
  takeAuthAttempt,
} from "./throttle";

/** 원문 IP 는 저장하지 않는다 — 비밀키로 HMAC 한 값만 signup_attempts 에 남긴다. */
export function hashIp(headers: Headers): string {
  const ip =
    headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    headers.get("x-real-ip")?.trim() ||
    "unknown";
  return createHmac("sha256", process.env.SESSION_SECRET ?? "").update(ip).digest("hex");
}

async function readObject(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await req.json();
    return body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const bad = (message: string) => new NextResponse(message, { status: 400 });

export async function handleSignup(req: Request, deps: ClinicDeps = {}): Promise<NextResponse> {
  const body = await readObject(req);
  if (!body) return bad("잘못된 요청입니다");
  const { email, password, clinicName, websiteUrl, agreeTerms, agreePrivacy, termsVersion, privacyVersion } = body;
  if (
    typeof email !== "string" ||
    typeof password !== "string" ||
    typeof clinicName !== "string" ||
    typeof websiteUrl !== "string"
  ) {
    return bad("입력값이 올바르지 않습니다");
  }
  // 약관·처리방침 필수 동의. 체크했다는 값과 그 화면이 보여 준 버전을 함께 받는다.
  if (agreeTerms !== true || agreePrivacy !== true || typeof termsVersion !== "string" || typeof privacyVersion !== "string") {
    return bad("이용약관과 개인정보 처리방침에 동의해 주세요");
  }
  try {
    const normalized = normalizeEmail(email);
    const { accountId, brandSlug } = await createClinicAccount(
      { email: normalized, password, clinicName, websiteUrl, termsVersion, privacyVersion },
      { ...deps, ipHash: deps.ipHash ?? hashIp(req.headers) },
    );
    const token = await signSession({
      sub: accountId,
      email: normalized,
      brand: brandSlug,
      admin: false,
      brands: [],
    });
    const res = NextResponse.json({ ok: true, brand: brandSlug });
    res.cookies.set(SESSION_COOKIE, token, sessionCookieOptions);
    return res;
  } catch (error) {
    if (error instanceof ClinicSignupError) {
      return new NextResponse(error.message, { status: error.status });
    }
    console.error("[signup] 예기치 못한 오류:", error);
    return new NextResponse("가입 처리 중 오류가 발생했습니다", { status: 500 });
  }
}

// 계정이 없을 때도 같은 시간이 걸리게 비교할 값. 어떤 비밀번호와도 맞지 않는 bcrypt 해시다.
export const DUMMY_PASSWORD_HASH = "$2b$10$.Phbo3mh7Q.bVzlO9.fz..ZSAmbn3T7LAQBmzhVJJKFRQf7Ed7gBW";

/**
 * 로그인. 계정 없음·비밀번호 불일치·잠김은 계정 존재 여부를 드러내지 않는다(잠김도 이메일 해시로 세므로 양쪽이 같다).
 * 시도를 먼저 잡고 비교한다. 동시에 들어온 요청이 한도를 함께 넘지 못한다.
 */
export async function handleLogin(req: Request, deps: Pick<ClinicDeps, "db"> = {}): Promise<NextResponse> {
  const body = await readObject(req);
  if (!body) return new NextResponse("invalid json", { status: 400 });
  const email = normalizeEmail(typeof body.email === "string" ? body.email : "");
  const password = typeof body.password === "string" ? body.password : "";
  if (!email || !password) return bad("이메일과 비밀번호를 입력하세요");

  const db = deps.db ?? (supabaseEnabled() ? getServiceClient() : null);
  const accountHash = hashAccountKey(email);
  let attempt: string | null = null;
  if (db) {
    try {
      attempt = await takeAuthAttempt(db, "login", hashIp(req.headers), accountHash);
    } catch (error) {
      console.error("[login] 시도 제한 확인 실패:", (error as Error)?.message ?? error);
      return new NextResponse(LOGIN_UNAVAILABLE_MESSAGE, { status: 503 });
    }
    if (!attempt) return new NextResponse(LOGIN_LOCKED_MESSAGE, { status: 429 });
  }

  const account = await findAccountByEmail(email, deps.db);
  const ok = await bcrypt.compare(password, account?.password_hash ?? DUMMY_PASSWORD_HASH);
  if (!account || !ok) {
    return new NextResponse("이메일 또는 비밀번호가 올바르지 않습니다", { status: 401 });
  }

  if (db && attempt) await clearLoginAttempts(db, attempt, accountHash);
  const brand = loginBrand({
    admin: account.is_admin,
    brand: account.brand_slug,
    brands: account.allowed_brands,
  });
  const token = await signSession({
    sub: account.id,
    email: account.email,
    brand,
    admin: account.is_admin,
    brands: account.allowed_brands,
  });
  const res = NextResponse.json({
    ok: true,
    brand,
    admin: account.is_admin,
    brands: account.allowed_brands,
  });
  res.cookies.set(SESSION_COOKIE, token, sessionCookieOptions);
  return res;
}

/**
 * { email }           → 재설정 메일 요청. 가입 여부와 무관하게 항상 같은 200.
 * { token, password } → 새 비밀번호 설정. 실패는 사유를 구분하지 않는 400.
 */
export async function handlePasswordReset(req: Request, deps: ClinicDeps = {}): Promise<NextResponse> {
  const body = await readObject(req);
  if (!body) return bad("잘못된 요청입니다");

  if ("token" in body) {
    if (typeof body.token !== "string" || typeof body.password !== "string") {
      return bad("입력값이 올바르지 않습니다");
    }
    try {
      const ok = await resetPassword(body.token, body.password, deps);
      if (!ok) return bad("링크가 만료되었거나 비밀번호가 조건에 맞지 않습니다");
      return NextResponse.json({ ok: true });
    } catch (error) {
      console.error("[password-reset] 설정 실패:", error);
      return new NextResponse("처리 중 오류가 발생했습니다", { status: 500 });
    }
  }

  if (typeof body.email !== "string") return bad("입력값이 올바르지 않습니다");
  try {
    // 한도는 이메일 해시로 세므로 가입 여부를 드러내지 않는다. 넘으면 조용히 아무것도 하지 않는다(응답은 같다).
    const attempt = await takeAuthAttempt(
      deps.db ?? getServiceClient(),
      "reset",
      hashIp(req.headers),
      hashAccountKey(normalizeEmail(body.email)),
    );
    if (attempt) await requestPasswordReset(body.email, deps);
  } catch (error) {
    // 오류 여부로 계정 존재가 드러나지 않도록 응답은 동일하게 유지하고 서버에만 남긴다.
    console.error("[password-reset] 요청 실패:", error);
  }
  return NextResponse.json({ ok: true });
}
