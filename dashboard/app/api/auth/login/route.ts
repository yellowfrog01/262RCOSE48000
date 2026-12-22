import { handleLogin } from "@/lib/clinic/handlers";

export const dynamic = "force-dynamic";

/** 실제 처리는 lib/clinic/handlers.ts. 시도 제한은 거기서 건다. */
export async function POST(req: Request) {
  return handleLogin(req);
}
