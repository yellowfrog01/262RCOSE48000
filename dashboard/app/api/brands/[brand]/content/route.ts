import { NextRequest, NextResponse } from "next/server";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import {
  ContentBatchLockedError,
  ContentCreateRequestSchema,
  ContentMutationNotAllowedError,
  ContentStatusTransitionError,
  ContentTransitionPreconditionError,
  ContentUpdateRequestSchema,
  isContentVisibleToCustomer,
  toContentViewItem,
} from "@/lib/content/contracts";
import {
  ContentNotFoundError,
  ContentStorageUnavailableError,
  ContentVersionConflictError,
  ContentWriteError,
  createContentItem,
  listContentItems,
  updateContentItem,
} from "@/lib/content";
import { attachContentTargets } from "@/lib/content/targets";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function invalidInput(error: { flatten(): unknown }) {
  return NextResponse.json(
    { error: "invalid_request", issues: error.flatten() },
    { status: 400 },
  );
}

function contentErrorResponse(error: unknown): NextResponse {
  if (error instanceof ContentBatchLockedError) {
    return NextResponse.json({ error: error.code, message: error.message }, { status: 409 });
  }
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
    console.error("[content-api] content write failed", error.cause);
    return NextResponse.json({ error: error.code }, { status: 500 });
  }
  console.error("[content-api] unexpected error", error);
  return NextResponse.json({ error: "content_request_failed" }, { status: 500 });
}

export async function GET(
  _req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "read");
  if (!authorization.ok) return authorization.response;

  try {
    const state = await listContentItems(params.brand);
    const includeInternal = authorization.session.admin;
    return NextResponse.json({
      ...state,
      items: state.items
        .filter((item) => includeInternal || isContentVisibleToCustomer(item))
        .map((item) => toContentViewItem(item, includeInternal)),
    });
  } catch (error) {
    return contentErrorResponse(error);
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "content:write");
  if (!authorization.ok) return authorization.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const parsed = ContentCreateRequestSchema.safeParse(body);
  if (!parsed.success) return invalidInput(parsed.error);

  try {
    const item = await createContentItem(
      params.brand,
      authorization.session.sub,
      parsed.data,
    );
    // Recommendation-born items carry their target prompts here so the
    // diagnosis→content link is recorded without any operator action.
    const targets = await attachContentTargets(
      params.brand,
      item.id,
      parsed.data.target_prompts ?? [],
      "auto",
    );
    return NextResponse.json(
      { ok: true, item: toContentViewItem(item, true), targets },
      { status: 201 },
    );
  } catch (error) {
    return contentErrorResponse(error);
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "content:write");
  if (!authorization.ok) return authorization.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const parsed = ContentUpdateRequestSchema.safeParse(body);
  if (!parsed.success) return invalidInput(parsed.error);

  try {
    const item = await updateContentItem(
      params.brand,
      authorization.session.sub,
      parsed.data,
    );
    return NextResponse.json({ ok: true, item: toContentViewItem(item, true) });
  } catch (error) {
    return contentErrorResponse(error);
  }
}
