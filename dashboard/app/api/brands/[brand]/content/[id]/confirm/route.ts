import type { NextRequest } from "next/server";
import { handleConfirm } from "@/lib/clinic/content-confirm";
import { liveConfirmDeps } from "@/lib/clinic/content-confirm-deps";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: NextRequest, { params }: { params: { brand: string; id: string } }) {
  return handleConfirm(req, params, liveConfirmDeps);
}
