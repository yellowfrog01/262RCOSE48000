import { NextRequest } from "next/server";
import { handleClinicEngines } from "@/lib/clinic/admin-handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** 운영자 전용(admin, 브랜드 제한 admin 은 허용 병원만). 실제 처리는 lib/clinic/admin-handlers.ts */
export async function POST(req: NextRequest, { params }: { params: { brand: string } }) {
  return handleClinicEngines(req, params.brand);
}
