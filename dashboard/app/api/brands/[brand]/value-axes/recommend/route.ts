import { NextRequest } from "next/server";
import { isValidSlug } from "@/lib/paths";
import { authorizeBrand } from "@/lib/route-access";
import { axisRecommendAvailable, recommendBrandAxes } from "@/lib/value-axes/recommend";
import { handleRecommend } from "@/lib/value-axes/recommend-handler";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

// 브랜드 축 후보 자동 도출 — 팩트북·브랜드 설정을 근거로 haiku 가 제안. 유료 호출이라 admin 전용.
// 결과는 저장되지 않는다. 담당자가 선택·수정해 PUT /value-axes 로 확정한다.

export async function POST(_req: NextRequest, { params }: { params: { brand: string } }) {
  return handleRecommend(params.brand, {
    authorize: authorizeBrand,
    available: axisRecommendAvailable,
    recommend: recommendBrandAxes,
    isValidSlug,
  });
}
