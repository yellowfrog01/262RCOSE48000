/**
 * 로그인·비밀번호 재설정 시도 제한. 원문 IP·이메일은 저장하지 않고 HMAC 만 auth_attempts 에 남긴다.
 * 세는 일과 기록은 DB 함수 한 번으로 끝나 동시 요청이 한도를 넘지 못한다. 시도를 먼저 잡고, 로그인이 성공하면 되돌린다.
 */
import { createHmac } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

export const LOGIN_FAILURE_LIMIT = 10;
export const LOGIN_WINDOW_SECONDS = 15 * 60;
export const RESET_ACCOUNT_LIMIT = 3;
export const RESET_IP_LIMIT = 10;
export const RESET_WINDOW_SECONDS = 3600;

export const LOGIN_LOCKED_MESSAGE = "로그인 시도가 너무 많습니다. 15분 뒤에 다시 시도해 주세요.";
export const LOGIN_UNAVAILABLE_MESSAGE = "지금은 로그인할 수 없습니다. 잠시 후 다시 시도해 주세요.";

/** 계정 키. 가입 여부와 무관하게 같은 값이 나오므로 제한이 계정 존재를 드러내지 않는다. */
export function hashAccountKey(email: string): string {
  return createHmac("sha256", process.env.SESSION_SECRET ?? "").update(`account:${email}`).digest("hex");
}

export type AttemptKind = "login" | "reset";

/** 자리가 있으면 시도 id, 한도에 걸렸으면 null. DB 오류는 던진다(호출자가 닫는 쪽으로 처리한다). */
export async function takeAuthAttempt(
  db: Pick<SupabaseClient, "rpc">,
  kind: AttemptKind,
  ipHash: string,
  accountHash: string,
): Promise<string | null> {
  const isLogin = kind === "login";
  const { data, error } = await db.rpc("take_auth_attempt", {
    p_kind: kind,
    p_ip_hash: ipHash,
    p_account_hash: accountHash,
    p_ip_limit: isLogin ? LOGIN_FAILURE_LIMIT : RESET_IP_LIMIT,
    p_account_limit: isLogin ? LOGIN_FAILURE_LIMIT : RESET_ACCOUNT_LIMIT,
    p_window_seconds: isLogin ? LOGIN_WINDOW_SECONDS : RESET_WINDOW_SECONDS,
  });
  if (error) throw new Error(`take_auth_attempt 실패: ${error.message}`);
  return data ? String(data) : null;
}

/** 로그인 성공: 이번 시도와 이 계정의 지난 실패를 지운다. 못 지워도 로그인은 막지 않는다. */
export async function clearLoginAttempts(
  db: Pick<SupabaseClient, "from">,
  attemptId: string,
  accountHash: string,
): Promise<void> {
  const steps = [
    db.from("auth_attempts").delete().eq("attempt_id", attemptId),
    db.from("auth_attempts").delete().eq("kind", "login").eq("scope", "account").eq("key_hash", accountHash),
  ];
  for (const step of steps) {
    const { error } = await step;
    if (error) console.error("[auth] 시도 기록 정리 실패:", error.message);
  }
}
