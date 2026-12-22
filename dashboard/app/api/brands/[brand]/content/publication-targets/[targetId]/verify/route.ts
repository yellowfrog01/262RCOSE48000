import { NextResponse } from "next/server";
import { z } from "zod";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import {
  ContentStorageUnavailableError,
  ContentWriteError,
} from "@/lib/content";
import {
  ContentPublicationNotReadyError,
  getContentExecutionCapabilities,
  getPublicationTargetForVerification,
  setPublicationTargetVerification,
} from "@/lib/content/execution";
import {
  ContentPublicationProviderError,
  verifyGitHubPublicationTarget,
} from "@/lib/content/publication";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 30;

const TargetIdSchema = z.string().uuid();
const EmptyRequestSchema = z.object({}).strict();

function responseForError(error: unknown): NextResponse {
  if (
    error instanceof ContentStorageUnavailableError ||
    error instanceof ContentPublicationNotReadyError
  ) {
    return NextResponse.json({ error: error.code }, { status: 503 });
  }
  if (error instanceof ContentPublicationProviderError) {
    return NextResponse.json({ error: error.code }, { status: 502 });
  }
  if (error instanceof ContentWriteError) {
    return NextResponse.json({ error: error.code }, { status: 500 });
  }
  console.error(
    "[content-publication-verify] unexpected failure",
    error instanceof Error ? error.name : "unknown",
  );
  return NextResponse.json(
    { error: "content_publication_verification_failed" },
    { status: 500 },
  );
}

export async function POST(
  request: Request,
  { params }: { params: { brand: string; targetId: string } },
) {
  if (!isValidSlug(params.brand)) {
    return NextResponse.json({ error: "invalid_brand" }, { status: 400 });
  }
  const targetId = TargetIdSchema.safeParse(params.targetId);
  if (!targetId.success) {
    return NextResponse.json(
      { error: "invalid_publication_target" },
      { status: 400 },
    );
  }
  const authorization = await authorizeBrand(params.brand, "content:write");
  if (!authorization.ok) return authorization.response;
  const rawBody = await request.text();
  if (rawBody.trim()) {
    let body: unknown;
    try {
      body = JSON.parse(rawBody) as unknown;
    } catch {
      return NextResponse.json({ error: "invalid_json" }, { status: 400 });
    }
    if (!EmptyRequestSchema.safeParse(body).success) {
      return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    }
  }

  let targetResolved = false;
  try {
    const resolved = await getPublicationTargetForVerification(
      params.brand,
      targetId.data,
    );
    targetResolved = true;
    await verifyGitHubPublicationTarget(resolved);
    await setPublicationTargetVerification({
      brand: params.brand,
      targetId: targetId.data,
      actorId: authorization.session.sub,
      verified: true,
    });
  } catch (error) {
    if (targetResolved) {
      try {
        await setPublicationTargetVerification({
          brand: params.brand,
          targetId: targetId.data,
          actorId: authorization.session.sub,
          verified: false,
        });
      } catch {
        console.error(
          "[content-publication-verify] failed to store verification failure",
        );
      }
    }
    return responseForError(error);
  }

  try {
    return NextResponse.json({
      ok: true,
      execution: await getContentExecutionCapabilities(params.brand),
    });
  } catch {
    console.error(
      "[content-publication-verify] verified but capability refresh failed",
    );
    return NextResponse.json({ ok: true, execution: null });
  }
}
