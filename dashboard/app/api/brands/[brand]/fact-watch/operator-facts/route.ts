import { NextRequest, NextResponse } from "next/server";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import {
  FACT_WATCH_RECHECK_NOTICE,
  SaveOperatorFactsRequestSchema,
} from "@/lib/clinic/fact-watch-contracts";
import {
  FactWatchConflictError,
  FactWatchNotReadyError,
  FactWatchOnboardingMissingError,
  FactWatchStorageError,
  saveOperatorFacts,
} from "@/lib/clinic/fact-watch";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * AI 오답 감시 — 운영자가 병원 기준(operator_facts)을 고친다. admin 전용(review:write — 운영자 확정과 같은 권한).
 * 저장만 한다. 다시 대조하는 것은 다음 정기 점검(tick)이다.
 */
export async function PUT(req: NextRequest, { params }: { params: { brand: string } }) {
  if (!isValidSlug(params.brand)) return new NextResponse("invalid brand", { status: 400 });
  const authorization = await authorizeBrand(params.brand, "review:write");
  if (!authorization.ok) return authorization.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const parsed = SaveOperatorFactsRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid_request", issues: parsed.error.flatten() }, { status: 400 });
  }

  try {
    const next = await saveOperatorFacts(params.brand, parsed.data.expected_facts, parsed.data.facts);
    return NextResponse.json({
      ok: true,
      version: next.version,
      operator_facts: next.operator_facts,
      notice: FACT_WATCH_RECHECK_NOTICE,
    });
  } catch (error) {
    if (error instanceof FactWatchConflictError) return NextResponse.json({ error: error.code }, { status: 409 });
    if (error instanceof FactWatchOnboardingMissingError) return NextResponse.json({ error: error.code }, { status: 404 });
    if (error instanceof FactWatchNotReadyError || error instanceof FactWatchStorageError) {
      return NextResponse.json({ error: error.code }, { status: 503 });
    }
    console.error("[fact-watch-operator-facts] unexpected error", error);
    return NextResponse.json({ error: "fact_watch_save_failed" }, { status: 500 });
  }
}
