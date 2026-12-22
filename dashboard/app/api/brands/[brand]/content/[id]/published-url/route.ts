import type { NextRequest } from "next/server";
import { handlePublishedUrl } from "@/lib/clinic/content-confirm";
import { liveConfirmDeps } from "@/lib/clinic/content-confirm-deps";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: NextRequest, { params }: { params: { brand: string; id: string } }) {
  return handlePublishedUrl(req, params, liveConfirmDeps);
}
