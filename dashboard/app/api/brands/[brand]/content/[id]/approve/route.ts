import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import {
  ContentMutationNotAllowedError,
  ContentStatusTransitionError,
  ContentTransitionPreconditionError,
  toContentViewItem,
} from "@/lib/content/contracts";
import {
  ContentNotFoundError,
  ContentStorageUnavailableError,
  ContentVersionConflictError,
  ContentWriteError,
  getContentItem,
  updateContentItem,
} from "@/lib/content";
import { markCustomerApproved, usesLegacyApproval } from "@/lib/content/approval";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ApproveRequestSchema = z.object({ version: z.number().int().positive() }).strict();

/**
 * 고객 검수 승인 — 유일하게 고객 계정에 열린 콘텐츠 상태 전이(review→approved).
 * 나머지 워크플로 전이는 전부 content:write(운영자 전용) PATCH 경로를 쓴다.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: { brand: string; id: string } },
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
    return NextResponse.json(
      { error: "invalid_request", issues: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    const current = await getContentItem(params.brand, params.id);
    if (!usesLegacyApproval(current)) {
      // 월간 글은 승인 버튼 대신 내용 확인 기록을 쓴다 (content/[id]/confirm).
      return NextResponse.json({ error: "batch_item_not_approvable" }, { status: 409 });
    }
    if (current.status !== "review") {
      return NextResponse.json({ error: "content_not_in_review" }, { status: 409 });
    }
    const item = await updateContentItem(params.brand, authorization.session.sub, {
      id: params.id,
      version: parsed.data.version,
      status: "approved",
    });
    // 명시 승인 기록 — 초기 N건 카운트와 승인 방식 표시에 쓰인다 (컬럼 미적용 시 무시).
    await markCustomerApproved(params.brand, params.id, item.version);
    // 기록이 version 을 올리므로 화면에는 최신 행을 돌려준다 (읽기에 실패하면 전이 직후 행으로 대신한다).
    const latest = await getContentItem(params.brand, params.id).catch(() => item);
    return NextResponse.json({
      ok: true,
      item: toContentViewItem(latest, authorization.session.admin),
    });
  } catch (error) {
    if (error instanceof ContentStorageUnavailableError) {
      return NextResponse.json({ error: error.code }, { status: 503 });
    }
    if (error instanceof ContentNotFoundError) {
      return NextResponse.json({ error: error.code }, { status: 404 });
    }
    if (
      error instanceof ContentVersionConflictError ||
      error instanceof ContentStatusTransitionError ||
      error instanceof ContentMutationNotAllowedError ||
      error instanceof ContentTransitionPreconditionError
    ) {
      return NextResponse.json({ error: error.code }, { status: 409 });
    }
    if (error instanceof ContentWriteError) {
      console.error("[content-approve] write failed", error.cause);
      return NextResponse.json({ error: error.code }, { status: 500 });
    }
    console.error("[content-approve] unexpected error", error);
    return NextResponse.json({ error: "content_request_failed" }, { status: 500 });
  }
}
