import { NextRequest, NextResponse } from "next/server";
import { handleInfoChangeRequest } from "@/lib/clinic/info-change";
import { isValidSlug } from "@/lib/paths";
import { authorizeBrand } from "@/lib/route-access";
import { getServiceClient, supabaseEnabled } from "@/lib/supabase";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** 병원 정보 변경 요청 — 사실의 주인은 고객이므로 factbook:write 로 인가. 실제 처리는 lib/clinic/info-change.ts */
export async function POST(req: NextRequest, { params }: { params: { brand: string } }) {
  if (!isValidSlug(params.brand)) return new NextResponse("invalid brand", { status: 400 });
  const authorization = await authorizeBrand(params.brand, "factbook:write");
  if (!authorization.ok) return authorization.response;
  if (!supabaseEnabled()) return NextResponse.json({ error: "지금은 요청을 받을 수 없습니다." }, { status: 503 });
  return handleInfoChangeRequest(req, params.brand, { db: getServiceClient(), session: authorization.session });
}
