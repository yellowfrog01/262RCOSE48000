import type { NextRequest } from "next/server";
import { handleSignup } from "@/lib/clinic/handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  return handleSignup(req);
}
