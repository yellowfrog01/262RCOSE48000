import { NextRequest, NextResponse } from "next/server";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import { DismissRequestSchema, FINDING_KEY_RE } from "@/lib/clinic/fact-watch-contracts";
import {
  FactWatchNotReadyError,
  FactWatchStorageError,
  dismissFinding,
  restoreFinding,
} from "@/lib/clinic/fact-watch";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** AI 오답 감시 — 오탐 숨기기(POST)·되돌리기(DELETE ?finding_key=). admin 전용(review:write). */

function storageResponse(error: unknown, label: string) {
  if (error instanceof FactWatchNotReadyError || error instanceof FactWatchStorageError) {
    return NextResponse.json({ error: error.code }, { status: 503 });
  }
  console.error(`[fact-watch-dismissals] ${label} failed`, error);
  return NextResponse.json({ error: "fact_watch_dismiss_failed" }, { status: 500 });
}

export async function POST(req: NextRequest, { params }: { params: { brand: string } }) {
  if (!isValidSlug(params.brand)) return new NextResponse("invalid brand", { status: 400 });
  const authorization = await authorizeBrand(params.brand, "review:write");
  if (!authorization.ok) return authorization.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const parsed = DismissRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid_request", issues: parsed.error.flatten() }, { status: 400 });
  }
  try {
    const dismissal = await dismissFinding(
      params.brand,
      parsed.data.finding_key,
      parsed.data.note ?? null,
      authorization.session.sub,
    );
    return NextResponse.json({ ok: true, dismissal });
  } catch (error) {
    return storageResponse(error, "dismiss");
  }
}

export async function DELETE(req: NextRequest, { params }: { params: { brand: string } }) {
  if (!isValidSlug(params.brand)) return new NextResponse("invalid brand", { status: 400 });
  const authorization = await authorizeBrand(params.brand, "review:write");
  if (!authorization.ok) return authorization.response;

  const key = req.nextUrl.searchParams.get("finding_key") ?? "";
  if (!FINDING_KEY_RE.test(key)) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  try {
    await restoreFinding(params.brand, key);
    return NextResponse.json({ ok: true, finding_key: key });
  } catch (error) {
    return storageResponse(error, "restore");
  }
}
