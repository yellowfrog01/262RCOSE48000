import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import {
  CustomerAnswersSchema,
  OnboardingStorageUnavailableError,
  OnboardingTransitionConflictError,
  getOnboardingState,
  transitionOnboarding,
} from "@/lib/onboarding";
import { submitOnboardingAnswers } from "@/lib/clinic/auto-design";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const SubmitRequestSchema = z
  .object({
    version: z.number().int().positive(),
    answers: CustomerAnswersSchema,
  })
  .strict();

/**
 * 고객 3섹션 답변 제출 — 사실의 주인은 고객이므로 factbook:write 로 인가.
 * 측정 설계까지 여기서 자동으로 끝낸다. 유료 호출은 없다 — 생성은 일꾼(ops.tick)이 맡는다.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "factbook:write");
  if (!authorization.ok) return authorization.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const parsed = SubmitRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_request", issues: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const state = await getOnboardingState(params.brand);
  if (!state) {
    return NextResponse.json({ error: "onboarding_not_found" }, { status: 404 });
  }
  if (state.status !== "awaiting_customer" && state.status !== "submitted") {
    return NextResponse.json(
      { error: "onboarding_not_editable", status: state.status },
      { status: 409 },
    );
  }

  try {
    const result = await submitOnboardingAnswers(
      state,
      parsed.data.answers,
      parsed.data.version,
      authorization.session.sub,
      transitionOnboarding,
    );
    return NextResponse.json(result.body, { status: result.status });
  } catch (error) {
    if (error instanceof OnboardingTransitionConflictError) {
      return NextResponse.json({ error: error.code }, { status: 409 });
    }
    if (error instanceof OnboardingStorageUnavailableError) {
      return NextResponse.json({ error: error.code }, { status: 503 });
    }
    console.error("[onboarding-submit] unexpected error", error);
    return NextResponse.json({ error: "onboarding_submit_failed" }, { status: 500 });
  }
}
