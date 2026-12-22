// 일꾼 생존 감시 — Vercel cron 이 10분마다 부른다. Node 전용.
// 일꾼이 멈추면 큐에 넣은 메일도 나가지 않으므로, 알림은 큐를 거치지 않고 웹훅으로 직접 보낸다.
import { createHash, timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { purgeExpiredUploads } from "../clinic/inquiry-upload";
import { alertSignupThreshold } from "../clinic/signup-limits";
import { getServiceClient, supabaseEnabled } from "../supabase";
import { postOperatorWebhook } from "./operator-webhook";

export const WORKER_STALE_MS = 2 * 3600_000;
export const ALERT_REPEAT_MS = 6 * 3600_000;
const ALERT_EVENT_KIND = "worker_health.alert";

export interface WorkerHealthDeps {
  db?: SupabaseClient;
  now?: () => Date;
  env?: Record<string, string | undefined>;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  logError?: (message: string) => void;
}

function authorized(req: Request, secret: string | undefined): boolean {
  if (!secret) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(req.headers.get("authorization") ?? ""), digest(`Bearer ${secret}`));
}

function latestSeen(rows: { last_seen_at?: string | null }[]): number | null {
  const times = rows
    .map((row) => Date.parse(String(row.last_seen_at ?? "")))
    .filter((time) => Number.isFinite(time));
  return times.length > 0 ? Math.max(...times) : null;
}

const ATTEMPT_RETENTION_MS = 24 * 3600_000;

/** 일꾼이 멈춰도 보관 기한을 지킨다. 실패는 기록만 하고 다음 실행에서 다시 한다. */
async function sweep(db: SupabaseClient, now: Date, logError: (message: string) => void): Promise<void> {
  try {
    if (!(await purgeExpiredUploads(db, null, now))) logError("만료 문의 삭제 실패");
  } catch (err) {
    logError(`만료 문의 삭제 실패: ${err instanceof Error ? err.message : "unknown"}`);
  }
  const cutoff = new Date(now.getTime() - ATTEMPT_RETENTION_MS).toISOString();
  for (const table of ["auth_attempts", "signup_attempts"]) {
    const { error } = await db.from(table).delete().lt("created_at", cutoff);
    if (error) logError(`${table} 정리 실패: ${error.message}`);
  }
}

export async function handleWorkerHealth(req: Request, deps: WorkerHealthDeps = {}): Promise<Response> {
  const env = deps.env ?? process.env;
  if (!authorized(req, env.CRON_SECRET)) return new Response("unauthorized", { status: 401 });
  if (!deps.db && !supabaseEnabled()) return Response.json({ error: "supabase_unavailable" }, { status: 503 });

  const db = deps.db ?? getServiceClient();
  const now = (deps.now ?? (() => new Date()))();
  const logError = deps.logError ?? ((message: string) => console.error(`[worker-health] ${message}`));

  // 일꾼과 상관없이 돌아야 하는 일. 실패해도 생존 감시는 계속한다.
  const post = deps.fetch ?? fetch;
  await alertSignupThreshold(db, { now, env, post, logError }).catch((err) =>
    logError(`가입 알림 실패: ${err instanceof Error ? err.message : "unknown"}`),
  );

  await sweep(db, now, logError);

  const { data, error } = await db.from("worker_heartbeat").select("worker_id, last_seen_at");
  if (error) {
    // 읽지 못한 것과 일꾼이 멈춘 것은 다르다. 다음 실행에서 다시 본다.
    logError(`heartbeat 조회 실패: ${error.message}`);
    return Response.json({ error: "heartbeat_unavailable" }, { status: 503 });
  }
  const seen = latestSeen((data ?? []) as { last_seen_at?: string | null }[]);
  if (seen !== null && now.getTime() - seen <= WORKER_STALE_MS) {
    return Response.json({ ok: true, stale: false, alerted: false });
  }

  // 일꾼이 꺼져 있는 동안 10분마다 울리지 않게 한다. 조회가 실패하면 알리는 쪽으로 간다.
  const since = new Date(now.getTime() - ALERT_REPEAT_MS).toISOString();
  const recent = await db.from("ops_events").select("id").eq("kind", ALERT_EVENT_KIND).gte("created_at", since).limit(1);
  if ((recent.data ?? []).length > 0) return Response.json({ ok: true, stale: true, alerted: false });

  const message =
    seen === null
      ? "[clinic-auto] 일꾼 heartbeat 기록이 없습니다."
      : `[clinic-auto] 일꾼 신호가 ${new Date(seen).toISOString()} 이후 끊겼습니다.`;
  const alerted = await postOperatorWebhook(env.OPERATOR_ALERT_WEBHOOK_URL, message, post, logError);
  if (alerted) {
    const { error: insertError } = await db
      .from("ops_events")
      .insert({ brand_slug: null, level: "error", kind: ALERT_EVENT_KIND, message });
    if (insertError) logError(`알림 기록 실패: ${insertError.message}`);
  }
  return Response.json({ ok: true, stale: true, alerted });
}
