import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import { OnboardingStorageUnavailableError } from "@/lib/onboarding";
import { approvePrompts } from "@/lib/onboarding/prompts-approval";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ApproveRequestSchema = z
  .object({ version: z.number().int().positive() })
  .strict();

/**
 * 질문 확인(명시 승인) — content:approve(고객 허용). 이 클릭 전에는 유료 측정이 시작되지 않는다.
 * 활성 30개·중복 없음이 아니면 422, 이미 승인됐으면 200(변화 없음), 그 외 충돌은 409.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "content:approve");
  if (!authorization.ok) return authorization.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const parsed = ApproveRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  try {
    const result = await approvePrompts(params.brand, parsed.data.version);
    return NextResponse.json(result.body, { status: result.status });
  } catch (error) {
    if (error instanceof OnboardingStorageUnavailableError) {
      return NextResponse.json({ error: error.code }, { status: 503 });
    }
    console.error("[onboarding-prompts-approve] unexpected error", error);
    return NextResponse.json({ error: "prompts_approve_failed" }, { status: 500 });
  }
}
