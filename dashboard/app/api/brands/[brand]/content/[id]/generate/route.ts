import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import {
  ContentGenerationRequestSchema,
  GeneratedContentSafetyError,
} from "@/lib/content/execution-contracts";
import {
  ContentBatchLockedError,
  ContentMutationNotAllowedError,
  toContentViewItem,
} from "@/lib/content/contracts";
import {
  ContentNotFoundError,
  ContentStorageUnavailableError,
  ContentVersionConflictError,
  ContentWriteError,
} from "@/lib/content";
import {
  ContentGenerationOutputError,
  ContentGenerationProviderError,
  ContentGenerationTimeBudgetError,
  ContentGenerationUnavailableError,
} from "@/lib/content/generation";
import { ContentExecutionBusyError } from "@/lib/content/execution";
import { ContentKnowledgeInvalidError } from "@/lib/content/knowledge";
import { ContentQaGateError } from "@/lib/content/qa";
import {
  ROUTE_GENERATION_TIME_BUDGET_MS,
  runContentGeneration,
} from "@/lib/content/run-generation";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// 기획 호출 + 본문 호출 + (드물게) QA 자동 수정 호출까지의 여유.
export const maxDuration = 300;

const ItemIdSchema = z.string().uuid();

function responseForError(error: unknown): NextResponse {
  if (error instanceof ContentStorageUnavailableError) {
    return NextResponse.json({ error: error.code }, { status: 503 });
  }
  if (error instanceof ContentGenerationUnavailableError) {
    return NextResponse.json({ error: error.code }, { status: 503 });
  }
  if (error instanceof ContentGenerationTimeBudgetError) {
    // 기획·본문·자동 수정이 300초 안에 끝나지 못함 — 다시 시도하면 대개 통과한다.
    return NextResponse.json({ error: error.code }, { status: 504 });
  }
  if (error instanceof ContentKnowledgeInvalidError) {
    return NextResponse.json({ error: error.code }, { status: 503 });
  }
  if (error instanceof ContentExecutionBusyError) {
    return NextResponse.json({ error: error.code }, { status: 409 });
  }
  if (error instanceof ContentNotFoundError) {
    return NextResponse.json({ error: error.code }, { status: 404 });
  }
  if (
    error instanceof ContentVersionConflictError ||
    error instanceof ContentMutationNotAllowedError
  ) {
    return NextResponse.json({ error: error.code }, { status: 409 });
  }
  if (error instanceof ContentBatchLockedError) {
    return NextResponse.json({ error: error.code, message: error.message }, { status: 409 });
  }
  if (error instanceof ContentQaGateError) {
    // 1회 자동 수정 후에도 하드게이트가 남음 — 위반 목록과 함께 반려.
    console.error("[content-generate] quality gate failed", {
      failures: error.qa.hard_failures.map((issue) => issue.code),
    });
    return NextResponse.json(
      { error: error.code, qa: error.qa },
      { status: 502 },
    );
  }
  if (
    error instanceof ContentGenerationProviderError ||
    error instanceof ContentGenerationOutputError ||
    error instanceof GeneratedContentSafetyError
  ) {
    // 실패 원인 특정용 — 안전성 검사는 위반 규칙명, 출력 오류는 파싱/스키마 원인.
    console.error("[content-generate] generation rejected", {
      code: error.code,
      reason:
        error instanceof GeneratedContentSafetyError
          ? error.reason
          : String((error as { cause?: unknown }).cause ?? "").slice(0, 500),
    });
    return NextResponse.json({ error: error.code }, { status: 502 });
  }
  if (error instanceof ContentWriteError) {
    console.error("[content-generate] storage write failed");
    return NextResponse.json({ error: error.code }, { status: 500 });
  }
  console.error(
    "[content-generate] unexpected failure",
    error instanceof Error ? error.name : "unknown",
  );
  return NextResponse.json(
    { error: "content_generation_failed" },
    { status: 500 },
  );
}

export async function POST(
  req: NextRequest,
  { params }: { params: { brand: string; id: string } },
) {
  if (!isValidSlug(params.brand)) {
    return NextResponse.json({ error: "invalid_brand" }, { status: 400 });
  }
  const id = ItemIdSchema.safeParse(params.id);
  if (!id.success) {
    return NextResponse.json({ error: "invalid_content_id" }, { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "content:write");
  if (!authorization.ok) return authorization.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const request = ContentGenerationRequestSchema.safeParse(body);
  if (!request.success) {
    return NextResponse.json(
      { error: "invalid_request", issues: request.error.flatten() },
      { status: 400 },
    );
  }

  try {
    const result = await runContentGeneration({
      brand: params.brand,
      itemId: id.data,
      expectedVersion: request.data.version,
      actorId: authorization.session.sub,
      feedback: request.data.feedback,
      timeBudgetMs: ROUTE_GENERATION_TIME_BUDGET_MS,
    });
    if (result.status === "blocked") {
      // 유형 혼합·비교 대상 누락·필수 근거 부재 — 문장으로 숨기지 않고
      // 타겟/팩트북 보강 대상으로 돌려보낸다 (v2 계약 §10.1).
      return NextResponse.json(
        { error: "content_plan_blocked", evidence_gaps: result.evidenceGaps },
        { status: 422 },
      );
    }
    const plan = result.planContext?.plan;
    return NextResponse.json({
      ok: true,
      item: toContentViewItem(result.item, true),
      usage: result.usage,
      operation: result.operation,
      plan: plan
        ? {
            readiness: plan.generationReadiness,
            selected_type: plan.selectedType,
            evidence_gaps: plan.evidenceGaps,
          }
        : null,
      content_plan: result.contentPlan,
      qa: result.qa,
    });
  } catch (error) {
    return responseForError(error);
  }
}
