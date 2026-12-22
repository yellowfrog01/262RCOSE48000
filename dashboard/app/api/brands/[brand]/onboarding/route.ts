import { NextRequest, NextResponse } from "next/server";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import { getOnboardingState } from "@/lib/onboarding";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** 온보딩 상태 조회 — 행이 없거나(=온보딩 대상 아님) 저장소 미적용이면 state:null. */
export async function GET(
  _req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "read");
  if (!authorization.ok) return authorization.response;

  const state = await getOnboardingState(params.brand);
  if (!state) return NextResponse.json({ state: null });
  return NextResponse.json({ state });
}
