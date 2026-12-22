// 운영자 웹훅. 일꾼이 멈춰도 알릴 수 있게 Vercel 쪽에서 직접 보낸다. 실패해도 예외를 던지지 않는다.
const WEBHOOK_TIMEOUT_MS = 10_000;

export type WebhookPost = (url: string, init?: RequestInit) => Promise<Response>;

export async function postOperatorWebhook(
  url: string | undefined,
  text: string,
  post: WebhookPost,
  logError: (message: string) => void,
): Promise<boolean> {
  if (!url) {
    logError(`OPERATOR_ALERT_WEBHOOK_URL 미설정 — 알림 못 보냄: ${text}`);
    return false;
  }
  try {
    const res = await post(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (res.ok) return true;
    logError(`웹훅 응답 HTTP ${res.status}`);
  } catch (err) {
    logError(`웹훅 실패: ${err instanceof Error ? err.name : "unknown"}`);
  }
  return false;
}
