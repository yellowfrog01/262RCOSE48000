import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import { ContentTargetPromptListSchema } from "@/lib/content/contracts";
import {
  ContentNotFoundError,
  ContentStorageUnavailableError,
  getContentItem,
} from "@/lib/content";
import { replaceContentTargets } from "@/lib/content/targets";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const TargetsPutSchema = z
  .object({ target_prompts: ContentTargetPromptListSchema })
  .strict();

export async function PUT(
  req: NextRequest,
  { params }: { params: { brand: string; id: string } },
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
  const parsed = TargetsPutSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_request", issues: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    // The read enforces brand scoping before any write touches the link table.
    await getContentItem(params.brand, params.id);
    const targets = await replaceContentTargets(
      params.brand,
      params.id,
      parsed.data.target_prompts,
      "manual",
    );
    return NextResponse.json({ ok: true, targets });
  } catch (error) {
    if (error instanceof ContentNotFoundError) {
      return NextResponse.json({ error: error.code }, { status: 404 });
    }
    if (error instanceof ContentStorageUnavailableError) {
      return NextResponse.json({ error: error.code }, { status: 503 });
    }
    console.error("[content-targets-api] failed", error);
    return NextResponse.json({ error: "content_targets_failed" }, { status: 500 });
  }
}
