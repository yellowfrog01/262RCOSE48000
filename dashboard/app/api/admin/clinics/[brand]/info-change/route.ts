import { NextRequest } from "next/server";
import { handleClinicInfoChangeResolve } from "@/lib/clinic/admin-handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** 운영자 전용. 병원 정보 변경 요청을 처리했다고 닫는다. */
export async function POST(req: NextRequest, { params }: { params: { brand: string } }) {
  return handleClinicInfoChangeResolve(req, params.brand);
}
