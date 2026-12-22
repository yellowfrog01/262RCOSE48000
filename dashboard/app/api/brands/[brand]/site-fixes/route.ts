import type { NextRequest } from "next/server";
import { handleSiteFixUpdate, liveSiteFixDeps } from "@/lib/clinic/site-fixes-store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: NextRequest, { params }: { params: { brand: string } }) {
  return handleSiteFixUpdate(req, params, liveSiteFixDeps);
}
