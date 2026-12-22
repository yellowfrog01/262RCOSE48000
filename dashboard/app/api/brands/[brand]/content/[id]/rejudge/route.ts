import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { BatchRejudgeError, rejudgeBatchItem } from "@/lib/clinic/content-batch";
import {
  ContentNotFoundError,
  ContentStorageUnavailableError,
  ContentVersionConflictError,
} from "@/lib/content";
import { toContentViewItem } from "@/lib/content/contracts";
import { isValidSlug } from "@/lib/paths";
import { authorizeBrand } from "@/lib/route-access";
import { getServiceClient } from "@/lib/supabase";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

const BodySchema = z.object({ version: z.number().int().positive() }).strict();

const REJUDGE_MESSAGES: Record<BatchRejudgeError["code"], { status: number; message: string }> = {
  not_batch_item: { status: 409, message: "월간 글이 아니거나 취소된 글입니다." },
  no_diagnosis: { status: 409, message: "진단 결과가 없어 판정할 수 없습니다." },
  unpriced_model: { status: 503, message: "판정 모델의 단가가 등록되어 있지 않습니다." },
  medical_judge_unavailable: { status: 502, message: "의료 판정을 받지 못했습니다. 잠시 후 다시 시도하세요." },
};

/** 판정 비용을 병원 원장에 남긴다. 못 남기면 상한이 지출을 과소평가하므로 로그를 남긴다. */
async function recordSpend(brand: string, costUsd: number): Promise<void> {
  if (costUsd <= 0) return;
  const { error } = await getServiceClient()
    .from("spend_ledger")
    .insert({ brand_slug: brand, stage: "rejudge", cost_usd: Number(costUsd.toFixed(4)) });
  if (error) console.error("[content-rejudge] 원장 기록 실패", error.message);
}

/** 운영자 전용. 표시가 어긋난 월간 글을 글자 그대로 다시 판정한다. 유료(판정 1회). 통과하면 고객에게 다시 보인다. */
export async function POST(req: NextRequest, { params }: { params: { brand: string; id: string } }) {
  if (!isValidSlug(params.brand)) return NextResponse.json({ error: "invalid_brand" }, { status: 400 });
  const id = z.string().uuid().safeParse(params.id);
  if (!id.success) return NextResponse.json({ error: "invalid_content_id" }, { status: 400 });
  const authorization = await authorizeBrand(params.brand, "content:write");
  if (!authorization.ok) return authorization.response;

  const parsed = BodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  if (!process.env.ANTHROPIC_API_KEY) {
    return NextResponse.json({ error: "judge_unavailable", message: "서버에 Anthropic 키가 없어 판정할 수 없습니다." }, { status: 503 });
  }

  try {
    const result = await rejudgeBatchItem(params.brand, id.data, parsed.data.version, authorization.session.sub);
    await recordSpend(params.brand, result.costUsd);
    return NextResponse.json({
      ok: true,
      passed: result.passed,
      failures: result.failures,
      cost_usd: result.costUsd,
      item: toContentViewItem(result.item, true),
    });
  } catch (error) {
    if (error instanceof BatchRejudgeError) {
      await recordSpend(params.brand, error.costUsd);
      const { status, message } = REJUDGE_MESSAGES[error.code];
      return NextResponse.json({ error: error.code, message }, { status });
    }
    if (error instanceof ContentNotFoundError) return NextResponse.json({ error: error.code }, { status: 404 });
    if (error instanceof ContentVersionConflictError) return NextResponse.json({ error: error.code }, { status: 409 });
    if (error instanceof ContentStorageUnavailableError) return NextResponse.json({ error: error.code }, { status: 503 });
    console.error("[content-rejudge] 실패", error instanceof Error ? error.name : "unknown");
    return NextResponse.json({ error: "content_rejudge_failed" }, { status: 500 });
  }
}
