import { NextRequest, NextResponse } from "next/server";
import { ZodError } from "zod";
import { isValidSlug } from "@/lib/paths";
import { authorizeBrand } from "@/lib/route-access";
import { getValueAxes, updateValueAxes } from "@/lib/value-axes";
import { resolveValueAxes } from "@/lib/value-axes/contracts";

export const dynamic = "force-dynamic";

// 가치 축 설정 API — 보편 5축(고정) + 브랜드 축(담당자 확정)의 정본 읽기/쓰기.
// 정본은 Supabase brands.value_axes, env 미설정 시 brand_config.json 폴백.

export async function GET(
  _req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "read");
  if (!authorization.ok) return authorization.response;

  const setting = await getValueAxes(params.brand);
  return NextResponse.json({
    ok: true,
    setting,
    axes: resolveValueAxes(setting),
  });
}

export async function PUT(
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
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }

  try {
    const setting = await updateValueAxes(params.brand, body);
    return NextResponse.json({
      ok: true,
      setting,
      axes: resolveValueAxes(setting),
    });
  } catch (e) {
    if (e instanceof ZodError) {
      return NextResponse.json(
        { error: "invalid_request", issues: e.flatten() },
        { status: 400 },
      );
    }
    console.error("[value-axes] write failed", e);
    return NextResponse.json({ error: "value_axes_write_failed" }, { status: 500 });
  }
}
