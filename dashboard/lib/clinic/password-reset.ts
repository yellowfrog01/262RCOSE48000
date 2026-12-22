// 비밀번호 재설정 — Node 전용. 토큰은 해시만 저장한다.
import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { getServiceClient } from "../supabase";
import { escapeLike } from "../accounts";
import { isValidEmail, normalizeEmail, passwordProblem, type ClinicDeps } from "./signup";

export const RESET_TOKEN_TTL_MS = 3600_000; // 1시간
const RESEND_COOLDOWN_MS = 60_000;

export function hashResetToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * 재설정 요청. 가입 여부와 무관하게 항상 같은 모습으로 끝난다(예외는 DB 장애뿐).
 * 모르는 이메일/최근 발송 건은 비슷한 수의 읽기 질의를 돌려 소요 시간을 비슷하게 맞춘다.
 */
export async function requestPasswordReset(email: string, deps: ClinicDeps = {}): Promise<void> {
  const db = deps.db ?? getServiceClient();
  const now = deps.now ?? (() => new Date());
  const clean = normalizeEmail(email);

  const dummyReads = async () => {
    const probe = hashResetToken(randomBytes(16).toString("hex"));
    // 실제 경로(조회 1 + 쿨다운 1 + 폐기 1 + 토큰 1 + 큐 1)와 비슷한 왕복 수를 맞춘다.
    for (let i = 0; i < 4; i++) {
      await db.from("password_reset_tokens").select("id").eq("token_hash", probe).maybeSingle();
    }
  };

  if (!isValidEmail(clean)) return dummyReads();

  const { data: account, error } = await db
    .from("accounts")
    .select("id, email, brand_slug")
    .ilike("email", escapeLike(clean))
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`accounts lookup failed: ${error.message}`);
  if (!account) return dummyReads();

  const accountId = String(account.id);
  const since = new Date(now().getTime() - RESEND_COOLDOWN_MS).toISOString();
  const { count, error: cooldownError } = await db
    .from("password_reset_tokens")
    .select("id", { count: "exact", head: true })
    .eq("account_id", accountId)
    .gte("created_at", since);
  if (cooldownError) {
    console.error("[password-reset] 쿨다운 조회 실패:", cooldownError.message);
    return dummyReads();
  }
  // 메일 폭탄 방지: 60초 안 재요청은 조용히 무시(응답은 동일).
  if ((count ?? 0) > 0) return dummyReads();

  const nowIso = now().toISOString();
  // 이전에 열려 있던 토큰은 폐기 — 가장 최근 링크만 유효하다.
  const { error: revokeError } = await db
    .from("password_reset_tokens")
    .update({ used_at: nowIso })
    .eq("account_id", accountId)
    .is("used_at", null);
  if (revokeError) {
    // 폐기에 실패하면 옛 토큰이 살아 있다 — 새 토큰을 발급하지 않고, 공개 응답은 그대로 둔다.
    console.error("[password-reset] 기존 토큰 폐기 실패:", revokeError.message);
    return;
  }

  const token = randomBytes(32).toString("base64url");
  const { data: tokenRow, error: tokenError } = await db
    .from("password_reset_tokens")
    .insert({
      account_id: accountId,
      token_hash: hashResetToken(token),
      expires_at: new Date(now().getTime() + RESET_TOKEN_TTL_MS).toISOString(),
    })
    .select("id")
    .single();
  if (tokenError) throw new Error(`token insert failed: ${tokenError.message}`);

  // 평문 토큰이 일꾼에게 닿을 다른 경로가 없어 ops_requests.payload 에 싣는다.
  // password_reset_tokens 에는 해시만 있다. 메일 발송을 마친 Task 4 핸들러는 반드시
  // payload.token 을 null 로 지워야 한다(큐 행에 평문이 남지 않게). 1시간 뒤에는 토큰 자체도 무효다.
  const { error: requestError } = await db.from("ops_requests").insert({
    brand_slug: account.brand_slug ? String(account.brand_slug) : "_account",
    kind: "send_password_reset",
    payload: { account_id: accountId, email: String(account.email), token },
    requested_by: accountId,
  });
  if (requestError) {
    // 보낼 방법이 없는 토큰은 남기지 않는다.
    await db.from("password_reset_tokens").delete().eq("id", (tokenRow as { id: string }).id);
    throw new Error(`reset request insert failed: ${requestError.message}`);
  }
}

/** 토큰이 유효하면 비밀번호를 바꾸고 true. 만료·사용됨·모름은 모두 false. */
export async function resetPassword(
  token: string,
  newPassword: string,
  deps: ClinicDeps = {},
): Promise<boolean> {
  const plain = String(token ?? "");
  if (!plain || plain.length > 200) return false;
  if (passwordProblem(String(newPassword ?? ""))) return false;

  const db = deps.db ?? getServiceClient();
  const now = deps.now ?? (() => new Date());
  const nowIso = now().toISOString();

  // 먼저 토큰을 원자적으로 소비(used_at null → 지금)한다. 동시 사용 시 한쪽만 성공.
  const { data: claimed, error } = await db
    .from("password_reset_tokens")
    .update({ used_at: nowIso })
    .eq("token_hash", hashResetToken(plain))
    .is("used_at", null)
    .gt("expires_at", nowIso)
    .select("id, account_id");
  if (error) throw new Error(`token claim failed: ${error.message}`);
  const row = (claimed as { id: string; account_id: string }[] | null)?.[0];
  if (!row) return false;

  const passwordHash = await bcrypt.hash(newPassword, 10);
  const { error: updateError } = await db
    .from("accounts")
    .update({ password_hash: passwordHash })
    .eq("id", row.account_id);
  if (updateError) {
    await db.from("password_reset_tokens").update({ used_at: null }).eq("id", row.id);
    throw new Error(`password update failed: ${updateError.message}`);
  }
  return true;
}
