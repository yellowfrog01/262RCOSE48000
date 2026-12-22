import type { NextRequest } from "next/server";
import { handlePasswordReset } from "@/lib/clinic/handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  return handlePasswordReset(req);
}
