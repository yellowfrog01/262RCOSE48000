import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import {
  ContentPublishRequestSchema,
  GeneratedContentSafetyError,
  assertSafeGeneratedMarkdown,
  serializeContentMdx,
} from "@/lib/content/execution-contracts";
import { sha256 } from "@/lib/content/hash";
import { contentImageStorageUrlPrefix } from "@/lib/content/images";
import {
  ContentNotFoundError,
  ContentStorageUnavailableError,
  ContentVersionConflictError,
  ContentWriteError,
  getContentItem,
} from "@/lib/content";
import {
  ContentExecutionBusyError,
  ContentPublicationNotReadyError,
  beginContentPublicationAttempt,
  completeContentPublicationAttempt,
  failContentPublicationAttempt,
  getReadyPublicationTarget,
} from "@/lib/content/execution";
import {
  ContentPublicationProviderError,
  publishContentAsGitHubPullRequest,
} from "@/lib/content/publication";
import {
  ContentKnowledgeInvalidError,
  loadContentKnowledge,
} from "@/lib/content/knowledge";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const ItemIdSchema = z.string().uuid();

function responseForError(error: unknown): NextResponse {
  if (
    error instanceof ContentStorageUnavailableError ||
    error instanceof ContentPublicationNotReadyError ||
    error instanceof ContentKnowledgeInvalidError
  ) {
    return NextResponse.json({ error: error.code }, { status: 503 });
  }
  if (error instanceof ContentNotFoundError) {
    return NextResponse.json({ error: error.code }, { status: 404 });
  }
  if (
    error instanceof ContentVersionConflictError ||
    error instanceof ContentExecutionBusyError
  ) {
    return NextResponse.json({ error: error.code }, { status: 409 });
  }
  if (error instanceof GeneratedContentSafetyError) {
    return NextResponse.json({ error: error.code }, { status: 400 });
  }
  if (error instanceof ContentPublicationProviderError) {
    console.error(
      "[content-publish] provider request failed",
      error.providerStatus ?? "network",
    );
    return NextResponse.json({ error: error.code }, { status: 502 });
  }
  if (error instanceof ContentWriteError) {
    console.error("[content-publish] storage write failed");
    return NextResponse.json({ error: error.code }, { status: 500 });
  }
  console.error(
    "[content-publish] unexpected failure",
    error instanceof Error ? error.name : "unknown",
  );
  return NextResponse.json(
    { error: "content_publication_failed" },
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
  const request = ContentPublishRequestSchema.safeParse(body);
  if (!request.success) {
    return NextResponse.json(
      { error: "invalid_request", issues: request.error.flatten() },
      { status: 400 },
    );
  }

  let attemptId: string | null = null;
  try {
    const item = await getContentItem(params.brand, id.data);
    if (item.version !== request.data.version) {
      throw new ContentVersionConflictError();
    }
    if (
      item.status !== "approved" ||
      !item.body_markdown.trim() ||
      !item.summary.trim()
    ) {
      return NextResponse.json(
        { error: "content_not_ready_for_publication" },
        { status: 409 },
      );
    }
    const [{ target, credential }, knowledge] = await Promise.all([
      getReadyPublicationTarget(params.brand, request.data.target_id),
      loadContentKnowledge(params.brand),
    ]);
    assertSafeGeneratedMarkdown(
      item.body_markdown,
      knowledge.allowedExternalUrls,
      contentImageStorageUrlPrefix(),
    );
    const serialized = serializeContentMdx(
      item,
      knowledge.brandName,
      item.updated_at.slice(0, 10),
    );
    const contentHash = sha256(serialized.mdx);
    const idempotencyKey = sha256(
      [
        params.brand,
        item.id,
        item.version,
        target.id,
        contentHash,
      ].join(":"),
    );
    const started = await beginContentPublicationAttempt({
      brand: params.brand,
      itemId: item.id,
      targetId: target.id,
      contentVersion: item.version,
      idempotencyKey,
      contentHash,
      actorId: authorization.session.sub,
    });
    if (!started.created) {
      if (started.attempt.status === "running") {
        throw new ContentExecutionBusyError();
      }
      return NextResponse.json({
        ok: true,
        reused: true,
        attempt: started.attempt,
      });
    }
    attemptId = started.attempt.id;

    const published = await publishContentAsGitHubPullRequest({
      target,
      credential,
      item,
      serialized,
    });
    const attempt = await completeContentPublicationAttempt({
      brand: params.brand,
      attemptId,
      status: published.status,
      remoteId: published.remoteId,
      remoteUrl: published.remoteUrl,
      commitSha: published.commitSha,
      proposedPublicUrl: published.proposedPublicUrl ?? undefined,
    });
    return NextResponse.json({
      ok: true,
      reused: false,
      attempt,
      proposed_public_url: published.proposedPublicUrl,
    });
  } catch (error) {
    if (attemptId) {
      try {
        await failContentPublicationAttempt({
          brand: params.brand,
          attemptId,
          errorCode:
            error instanceof Error &&
            "code" in error &&
            typeof error.code === "string"
              ? error.code
              : "content_publication_failed",
        });
      } catch {
        console.error("[content-publish] failed to close publication attempt");
      }
    }
    return responseForError(error);
  }
}
