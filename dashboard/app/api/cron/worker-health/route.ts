import { handleWorkerHealth } from "@/lib/ops/worker-health";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Vercel cron(GET + Authorization: Bearer CRON_SECRET). 세션 없이 들어오므로 middleware 공개 경로다. */
export async function GET(req: Request) {
  return handleWorkerHealth(req);
}
