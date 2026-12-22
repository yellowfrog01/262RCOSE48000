import { NextRequest, NextResponse } from "next/server";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import { getServiceClient, supabaseEnabled } from "@/lib/supabase";
import { handleInquiryStatus, handleInquiryUpload } from "@/lib/clinic/inquiry-upload";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * 문의 데이터 첨부 — 고객이 자기 병원에만(inquiries:upload). 브라우저가 이름·연락처를 지운 글만 보낸다.
 * 원본 파일은 이 라우트에 오지 않는다. 글 내용은 로그에 남기지 않는다.
 */
export async function GET(_req: NextRequest, { params }: { params: { brand: string } }) {
  if (!isValidSlug(params.brand)) return new NextResponse("invalid brand", { status: 400 });
  const authorization = await authorizeBrand(params.brand, "inquiries:upload");
  if (!authorization.ok) return authorization.response;
  if (!supabaseEnabled()) return NextResponse.json({ enabled: false });
  return handleInquiryStatus(params.brand, { db: getServiceClient() });
}

export async function POST(req: NextRequest, { params }: { params: { brand: string } }) {
  if (!isValidSlug(params.brand)) return new NextResponse("invalid brand", { status: 400 });
  const authorization = await authorizeBrand(params.brand, "inquiries:upload");
  if (!authorization.ok) return authorization.response;
  if (!supabaseEnabled()) return NextResponse.json({ error: "storage_unavailable" }, { status: 503 });
  return handleInquiryUpload(req, params.brand, {
    db: getServiceClient(),
    session: authorization.session,
  });
}
