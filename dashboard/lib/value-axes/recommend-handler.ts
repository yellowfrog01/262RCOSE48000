// POST /value-axes/recommend 처리 — 유료 LLM(haiku) 호출이라 admin 전용(audit:run). 시험 가능하게 분리.
import { NextResponse } from "next/server";
import type { BrandCapability } from "../access";
import type { BrandAuthorization } from "../route-access";

export interface RecommendDeps {
  authorize: (brand: string, capability: BrandCapability) => Promise<BrandAuthorization>;
  available: () => boolean;
  recommend: (brand: string) => Promise<unknown>;
  isValidSlug: (slug: string) => boolean;
}

export async function handleRecommend(brand: string, deps: RecommendDeps): Promise<NextResponse> {
  if (!deps.isValidSlug(brand)) return new NextResponse("invalid brand", { status: 400 });
  // 고객 계정이 열려 있는 가입 구조에서 비용이 무제한으로 샐 수 있어 admin 전용 capability 를 쓴다.
  const authorization = await deps.authorize(brand, "audit:run");
  if (!authorization.ok) return authorization.response;
  if (!deps.available()) {
    return NextResponse.json({ error: "axis_recommend_unavailable" }, { status: 503 });
  }
  try {
    const candidates = await deps.recommend(brand);
    return NextResponse.json({ ok: true, candidates });
  } catch (e) {
    console.error("[value-axes] recommend failed", e);
    return NextResponse.json({ error: "axis_recommend_failed" }, { status: 502 });
  }
}
