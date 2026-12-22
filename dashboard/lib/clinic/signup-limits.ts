// 가입 차단·하루 상한·운영자 알림. Node 전용(서비스 클라이언트를 받는다).
import type { SupabaseClient } from "@supabase/supabase-js";
import { postOperatorWebhook, type WebhookPost } from "../ops/operator-webhook";
import { ADMIN_SIGNUP_ALERT_THRESHOLD } from "./admin-contracts";

export const SIGNUP_DAILY_CAP_DEFAULT = 20;
const THRESHOLD_EVENT_KIND = "signup.daily_threshold";
const KST_MS = 9 * 3600_000;

export type LimitEnv = Record<string, string | undefined>;

/** 기본은 켜짐. 사고 때 Vercel 환경변수 하나로 끈다. */
export function signupEnabled(env: LimitEnv): boolean {
  return !["0", "false", "off", "no"].includes((env.SIGNUP_ENABLED ?? "").trim().toLowerCase());
}

export function signupDailyCap(env: LimitEnv): number {
  const raw = (env.SIGNUP_DAILY_CAP ?? "").trim();
  return /^\d+$/.test(raw) ? Number(raw) : SIGNUP_DAILY_CAP_DEFAULT;
}

/** 상한이 기준보다 낮으면 상한에 이를 때 알린다. */
export function signupAlertThreshold(env: LimitEnv): number {
  return Math.min(ADMIN_SIGNUP_ALERT_THRESHOLD, signupDailyCap(env));
}

export function kstDay(now: Date): string {
  return new Date(now.getTime() + KST_MS).toISOString().slice(0, 10);
}

/**
 * 오늘 가입이 기준에 이르렀으면 웹훅으로 한 번 알린다. 표시를 먼저 잡아 동시 호출이 두 번 보내지 않게 하고,
 * 못 보냈으면 표시를 풀어 다음 호출(10분 cron)이 다시 보낸다.
 */
export async function alertSignupThreshold(
  db: SupabaseClient,
  options: { now: Date; env: LimitEnv; post: WebhookPost; logError: (message: string) => void },
): Promise<boolean> {
  const threshold = signupAlertThreshold(options.env);
  if (threshold <= 0) return false;
  const day = kstDay(options.now);
  const { data, error } = await db
    .from("signup_daily_counters")
    .select("count, alert_sent_at")
    .eq("day", day)
    .maybeSingle();
  if (error) throw new Error(`signup_daily_counters 읽기 실패: ${error.message}`);
  const row = data as { count?: number; alert_sent_at?: string | null } | null;
  if (!row || Number(row.count) < threshold || row.alert_sent_at) return false;

  const claimed = await db
    .from("signup_daily_counters")
    .update({ alert_sent_at: options.now.toISOString() })
    .eq("day", day)
    .is("alert_sent_at", null)
    .select("day");
  if (claimed.error) throw new Error(`signup_daily_counters 쓰기 실패: ${claimed.error.message}`);
  if ((claimed.data ?? []).length === 0) return false;

  const cap = signupDailyCap(options.env);
  const message = `[clinic-auto] 오늘(${day}) 가입이 ${row.count}건에 이르렀습니다. 상한 ${cap}건. 비정상이면 SIGNUP_ENABLED=0 으로 막으세요.`;
  const sent = await postOperatorWebhook(options.env.OPERATOR_ALERT_WEBHOOK_URL, message, options.post, options.logError);
  if (!sent) {
    await db.from("signup_daily_counters").update({ alert_sent_at: null }).eq("day", day);
    return false;
  }
  const { error: eventError } = await db
    .from("ops_events")
    .insert({ brand_slug: null, level: "warn", kind: THRESHOLD_EVENT_KIND, message });
  if (eventError) options.logError(`알림 기록 실패: ${eventError.message}`);
  return true;
}
