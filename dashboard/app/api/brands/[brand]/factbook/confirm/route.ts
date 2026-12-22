import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import {
  FactbookStorageUnavailableError,
  FactbookVersionConflictError,
  confirmFactbook,
} from "@/lib/brands/factbook";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ConfirmRequestSchema = z
  .object({ version: z.number().int().positive() })
  .strict();

/** 팩트북 확인 도장 — 확인한 버전을 기록한다. 내용이 바뀌면 재확인 필요. */
export async function POST(
  req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "factbook:write");
  if (!authorization.ok) return authorization.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const parsed = ConfirmRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  try {
    const factbook = await confirmFactbook(
      params.brand,
      authorization.session.sub,
      parsed.data.version,
    );
    return NextResponse.json({ ok: true, factbook });
  } catch (error) {
    if (error instanceof FactbookStorageUnavailableError) {
      return NextResponse.json({ error: error.code }, { status: 503 });
    }
    if (error instanceof FactbookVersionConflictError) {
      return NextResponse.json({ error: error.code }, { status: 409 });
    }
    console.error("[factbook-confirm] unexpected error", error);
    return NextResponse.json({ error: "factbook_request_failed" }, { status: 500 });
  }
}
