import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import {
  MeasurementDesignSchema,
  OnboardingStorageUnavailableError,
  OnboardingTransitionConflictError,
  transitionOnboarding,
} from "@/lib/onboarding";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ConfirmRequestSchema = z
  .object({
    version: z.number().int().positive(),
    measurement_design: MeasurementDesignSchema,
  })
  .strict();

/** 운영자 확정 — 측정 설계 저장 + generating 전이. admin 전용(review:write). */
export async function POST(
  req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "review:write");
  if (!authorization.ok) return authorization.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const parsed = ConfirmRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_request", issues: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    const next = await transitionOnboarding(
      params.brand,
      ["submitted", "operator_confirming"],
      "generating",
      parsed.data.version,
      {
        measurement_design: parsed.data.measurement_design,
        confirmed_by: authorization.session.sub,
        confirmed_at: new Date().toISOString(),
      },
    );
    return NextResponse.json({ ok: true, state: next });
  } catch (error) {
    if (error instanceof OnboardingTransitionConflictError) {
      return NextResponse.json({ error: error.code }, { status: 409 });
    }
    if (error instanceof OnboardingStorageUnavailableError) {
      return NextResponse.json({ error: error.code }, { status: 503 });
    }
    console.error("[onboarding-confirm] unexpected error", error);
    return NextResponse.json({ error: "onboarding_confirm_failed" }, { status: 500 });
  }
}
