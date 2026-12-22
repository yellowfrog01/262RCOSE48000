import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import {
  FactbookPayloadSchema,
  FactbookStorageUnavailableError,
  FactbookVersionConflictError,
  loadFactbook,
  saveFactbook,
} from "@/lib/brands/factbook";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const SaveRequestSchema = z
  .object({
    version: z.number().int().positive(),
    payload: FactbookPayloadSchema,
  })
  .strict();

function factbookErrorResponse(error: unknown): NextResponse {
  if (error instanceof FactbookStorageUnavailableError) {
    return NextResponse.json({ error: error.code }, { status: 503 });
  }
  if (error instanceof FactbookVersionConflictError) {
    return NextResponse.json({ error: error.code }, { status: 409 });
  }
  console.error("[factbook-api] unexpected error", error);
  return NextResponse.json({ error: "factbook_request_failed" }, { status: 500 });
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
    const state = await loadFactbook(params.brand);
    return NextResponse.json(state);
  } catch (error) {
    return factbookErrorResponse(error);
  }
}

export async function PUT(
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
  const parsed = SaveRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_request", issues: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    const factbook = await saveFactbook(
      params.brand,
      authorization.session.sub,
      parsed.data.payload,
      parsed.data.version,
    );
    return NextResponse.json({ ok: true, factbook });
  } catch (error) {
    return factbookErrorResponse(error);
  }
}
