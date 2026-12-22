// 병원 셀프 가입 — Node 전용(bcrypt·service client). middleware/Edge 에서 import 금지.
import { PRIVACY_VERSION, TERMS_VERSION } from "../legal/documents";
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { escapeLike } from "../accounts";
import { isSharedHost } from "../brands/shared-hosts";
import { getServiceClient } from "../supabase";
import {
  alertSignupThreshold,
  kstDay,
  signupAlertThreshold,
  signupDailyCap,
  signupEnabled,
  type LimitEnv,
} from "./signup-limits";

export { kstDay, signupDailyCap, signupEnabled };

export const SIGNUP_LIMIT_PER_HOUR = 10;
const WINDOW_MS = 3600_000;
const MAX_SLUG_TRIES = 5;
const BCRYPT_MAX_BYTES = 72;

export class ClinicSignupError extends Error {
  constructor(
    readonly status: 400 | 409 | 429 | 500 | 503,
    message: string,
  ) {
    super(message);
    this.name = "ClinicSignupError";
  }
}

export interface ClinicDeps {
  db?: SupabaseClient;
  now?: () => Date;
  /** 요청 IP 의 해시(원문 IP 는 저장하지 않는다). 있을 때만 시간당 한도를 적용한다. */
  ipHash?: string;
  /** 시험용 슬러그 생성기 */
  slug?: () => string;
  /** 없으면 process.env */
  env?: LimitEnv;
  /** 운영자 웹훅 전송. 없으면 fetch */
  alertFetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

export interface ClinicSignupInput {
  email: string;
  password: string;
  clinicName: string;
  websiteUrl: string;
  /** 가입 화면에서 동의한 약관·처리방침 버전. 지금 버전과 다르면(낡은 화면) 다시 동의를 받는다. */
  termsVersion: string;
  privacyVersion: string;
}

/** 일꾼(ops)이 브랜드 폴더·DB 키로 쓰는 규칙: c_ + 소문자 hex 8자리. */
export function clinicSlug(): string {
  return `c_${randomBytes(4).toString("hex")}`;
}

export function normalizeEmail(raw: unknown): string {
  return String(raw ?? "").trim().toLowerCase();
}

export { escapeLike };

export function isValidEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/** 8자 이상, bcrypt 가 조용히 자르는 72바이트 초과는 거부. */
export function passwordProblem(password: string): string | null {
  if (password.length < 8) return "비밀번호는 8자 이상이어야 합니다";
  if (Buffer.byteLength(password, "utf8") > BCRYPT_MAX_BYTES) {
    return "비밀번호가 너무 깁니다 (한글은 24자 이내)";
  }
  return null;
}

export function parseWebsiteUrl(raw: string): URL | null {
  try {
    const url = new URL(raw.trim());
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) return null;
    return url;
  } catch {
    return null;
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "23505";
}

const GENERIC_DUPLICATE =
  "가입할 수 없습니다. 이미 가입한 이메일이라면 로그인하거나 비밀번호를 재설정해 주세요.";

export async function createClinicAccount(
  input: ClinicSignupInput,
  deps: ClinicDeps = {},
): Promise<{ accountId: string; brandSlug: string }> {
  const env = deps.env ?? process.env;
  if (!signupEnabled(env)) {
    throw new ClinicSignupError(503, "지금은 새 가입을 받지 않습니다. 잠시 후 다시 시도해 주세요.");
  }

  const email = normalizeEmail(input.email);
  const clinicName = String(input.clinicName ?? "").trim();
  const password = String(input.password ?? "");
  const url = parseWebsiteUrl(String(input.websiteUrl ?? ""));

  if (!isValidEmail(email)) throw new ClinicSignupError(400, "이메일 형식이 올바르지 않습니다");
  const pwProblem = passwordProblem(password);
  if (pwProblem) throw new ClinicSignupError(400, pwProblem);
  if (!clinicName || clinicName.length > 100) {
    throw new ClinicSignupError(400, "병원 이름을 100자 이내로 입력하세요");
  }
  if (!url || url.href.length > 300) {
    throw new ClinicSignupError(400, "홈페이지 주소는 http:// 또는 https:// 로 시작해야 합니다");
  }
  if (input.termsVersion !== TERMS_VERSION || input.privacyVersion !== PRIVACY_VERSION) {
    throw new ClinicSignupError(400, "이용약관과 개인정보 처리방침에 동의해 주세요");
  }

  const db = deps.db ?? getServiceClient();
  const now = deps.now ?? (() => new Date());

  // 시간당 한도. 검증을 통과한 시도만 센다(중복 이메일 탐색 시도도 포함).
  // 조회→기록은 원자적이지 않아 동시 요청이 한도를 소폭 넘길 수 있다(허용).
  if (deps.ipHash) {
    const since = new Date(now().getTime() - WINDOW_MS).toISOString();
    const { count, error } = await db
      .from("signup_attempts")
      .select("id", { count: "exact", head: true })
      .eq("ip_hash", deps.ipHash)
      .gte("created_at", since);
    if (error) throw new ClinicSignupError(500, "가입 처리 중 오류가 발생했습니다");
    if ((count ?? 0) >= SIGNUP_LIMIT_PER_HOUR) {
      throw new ClinicSignupError(429, "잠시 후 다시 시도해 주세요");
    }
    const { error: insertError } = await db
      .from("signup_attempts")
      .insert({ ip_hash: deps.ipHash, created_at: now().toISOString() });
    if (insertError) throw new ClinicSignupError(500, "가입 처리 중 오류가 발생했습니다");
  }

  const { data: existing, error: lookupError } = await db
    .from("accounts")
    .select("id")
    .ilike("email", escapeLike(email))
    .limit(1)
    .maybeSingle();
  if (lookupError) throw new ClinicSignupError(500, "가입 처리 중 오류가 발생했습니다");
  if (existing) throw new ClinicSignupError(409, GENERIC_DUPLICATE);

  // 하루 가입 상한(한국시간). 가입마다 유료 조사가 도는 데다 인증 없이 열려 있어 DB 가 한 문장으로 센다.
  // 뒤에서 실패해도 되돌리지 않는다. 장애 중 시도가 상한을 쓰는 쪽으로 틀리는 편이 돈이 나가는 쪽보다 낫다.
  const cap = signupDailyCap(env);
  const { data: slot, error: slotError } = await db.rpc("claim_signup_slot", { p_day: kstDay(now()), p_cap: cap });
  if (slotError) {
    console.error("[clinic-signup] 상한 확인 실패:", slotError.message);
    throw new ClinicSignupError(500, "가입 처리 중 오류가 발생했습니다");
  }
  if (Number(slot) < 0) {
    throw new ClinicSignupError(429, "오늘 가입 신청이 많아 접수를 마쳤습니다. 내일 다시 시도해 주세요.");
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const makeSlug = deps.slug ?? clinicSlug;
  const domain = url.hostname.replace(/^www\./, "");

  // 생성한 행을 기록해 두고, 중간 실패 시 역순으로 지워 같은 이메일로 재시도할 수 있게 한다.
  let slug = "";
  const made = { brand: false, account: null as string | null, onboarding: false, ops: false, request: false };
  const cleanup = async () => {
    const steps: PromiseLike<unknown>[] = [];
    if (made.request) steps.push(db.from("ops_requests").delete().eq("brand_slug", slug));
    if (made.ops) steps.push(db.from("brand_ops").delete().eq("brand_slug", slug));
    if (made.onboarding) steps.push(db.from("brand_onboarding").delete().eq("brand_slug", slug));
    for (const step of steps) await Promise.resolve(step).catch(() => undefined);
    if (made.account) {
      await Promise.resolve(db.from("accounts").delete().eq("id", made.account)).catch(() => undefined);
    }
    if (made.brand) {
      await Promise.resolve(db.from("brands").delete().eq("slug", slug)).catch(() => undefined);
    }
  };

  try {
    // 1) brands — slug 충돌(23505)이면 새 slug 로 재시도.
    for (let attempt = 0; attempt < MAX_SLUG_TRIES; attempt++) {
      slug = makeSlug();
      const { error } = await db.from("brands").insert({
        slug,
        name: clinicName,
        domains: isSharedHost(domain) ? [] : [domain], // 블로그 주소의 소유는 brand_url 경로로 판정한다
        brand_url: url.href,
        status: "active",
      });
      if (!error) {
        made.brand = true;
        break;
      }
      if (!isUniqueViolation(error)) throw error;
    }
    if (!made.brand) throw new Error("slug collision retries exhausted");

    // 2) accounts — 1계정=1브랜드(brand_slug). 비-admin 이라 lib/access 의 legacy brand 경로로 본인 브랜드만 접근.
    const { data: account, error: accountError } = await db
      .from("accounts")
      .insert({
        email,
        password_hash: passwordHash,
        brand_slug: slug,
        is_admin: false,
        // 동의 기록(0026). 두 동의는 필수라 가입 시각이 곧 동의 시각이다.
        terms_version: TERMS_VERSION,
        terms_agreed_at: now().toISOString(),
        privacy_version: PRIVACY_VERSION,
        privacy_agreed_at: now().toISOString(),
      })
      .select("id")
      .single();
    if (accountError) {
      if (isUniqueViolation(accountError)) {
        await cleanup();
        throw new ClinicSignupError(409, GENERIC_DUPLICATE);
      }
      throw accountError;
    }
    made.account = String((account as { id: string }).id);

    // 3) 온보딩(created) — scripts/onboard.ts 와 같은 행.
    const { error: onboardingError } = await db
      .from("brand_onboarding")
      .insert({ brand_slug: slug, display_name: clinicName, status: "created" });
    if (onboardingError) throw onboardingError;
    made.onboarding = true;

    // 4) brand_ops — 컬럼 기본값 그대로(일꾼 tick 의 upsert 와 동일한 최소 행).
    const { error: opsError } = await db.from("brand_ops").insert({ brand_slug: slug });
    if (opsError) throw opsError;
    made.ops = true;

    // 5) 리서치 시작 요청 — 일꾼이 집어 간다.
    const { error: requestError } = await db.from("ops_requests").insert({
      brand_slug: slug,
      kind: "start_research",
      status: "pending",
      payload: { display_name: clinicName, website_url: url.href },
      requested_by: made.account,
    });
    if (requestError) throw requestError;
    made.request = true;

    // 기준을 넘긴 그 가입에서만 바로 보낸다. 못 보내면 10분 cron 이 다시 보내므로 가입은 실패하지 않는다.
    if (Number(slot) === signupAlertThreshold(env)) {
      await alertSignupThreshold(db, {
        now: now(),
        env,
        post: deps.alertFetch ?? fetch,
        logError: (message) => console.error(`[clinic-signup] ${message}`),
      }).catch((error) => console.error("[clinic-signup] 알림 실패:", (error as Error)?.message ?? error));
    }

    return { accountId: made.account, brandSlug: slug };
  } catch (error) {
    if (error instanceof ClinicSignupError) throw error;
    await cleanup();
    console.error("[clinic-signup] 실패:", (error as Error)?.message ?? error);
    throw new ClinicSignupError(500, "가입 처리 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요");
  }
}
