import { NextRequest, NextResponse } from "next/server";
import { isValidSlug } from "@/lib/paths";
import { updateBrandSettings } from "@/lib/brands/settings";
import { authorizeBrand } from "@/lib/route-access";

export const dynamic = "force-dynamic";

// 자사 브랜드 설정 쓰기 API — 도메인(brand_url) + 추적 키워드(brand_keywords).
// 정본은 Supabase brands 테이블(env 설정 시), 미설정 시 brand_config.json 파일 폴백.
// 쓰기 로직은 lib/brands/settings.ts 에 위임 (대시보드/스크립트 공용).
// brand_name 등 나머지 설정은 db 모드에서는 brands 행을 정본으로 본다.

export async function POST(
  req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "brand:configure");
  if (!authorization.ok) return authorization.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return new NextResponse("invalid json", { status: 400 });
  }
  const b = body as Record<string, unknown>;

  const patch: { brand_url?: string; brand_keywords?: string[] } = {};
  if ("brand_url" in b) patch.brand_url = String(b.brand_url ?? "");
  if (Array.isArray(b?.brand_keywords)) {
    patch.brand_keywords = (b.brand_keywords as unknown[]).map((k) => String(k));
  }

  try {
    const saved = await updateBrandSettings(params.brand, patch);
    return NextResponse.json({
      ok: true,
      brand_url: saved.brand_url ?? null,
      brand_keywords: saved.brand_keywords,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "write failed";
    return new NextResponse(msg, { status: 500 });
  }
}
