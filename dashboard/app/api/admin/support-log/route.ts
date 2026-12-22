import { NextRequest } from "next/server";
import { handleSupportLog } from "@/lib/clinic/admin-handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** 병원별 응대 시간 기록 — 운영자 전용. 검증은 서버에서 다시 한다. */
export async function POST(req: NextRequest) {
  return handleSupportLog(req);
}
