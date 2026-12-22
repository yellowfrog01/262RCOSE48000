import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import {
  FactbookStorageUnavailableError,
  FactbookVersionConflictError,
  appendFactbookEntry,
} from "@/lib/brands/factbook";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * 검수 확인 사실의 팩트북 승격 — 콘텐츠 검수 화면의 "확인 필요 수치"
 * 체크리스트에서 원클릭으로 호출된다. 버전은 서버가 최신본 기준으로
 * 처리하므로 클라이언트가 들고 있을 필요가 없다.
 */
const PromoteRequestSchema = z
  .object({
    section: z.enum([
      "naming",
      "products",
      "certifications",
      "claims",
      "restrictions",
      "notes",
    ]),
    entry: z.string().trim().min(2).max(500),
  })
  .strict();

export async function POST(
  req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return NextResponse.json({ error: "invalid_brand" }, { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "factbook:write");
  if (!authorization.ok) return authorization.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const parsed = PromoteRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_request", issues: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    const result = await appendFactbookEntry(
      params.brand,
      authorization.session.sub,
      parsed.data.section,
      parsed.data.entry,
    );
    return NextResponse.json({
      ok: true,
      added: result.added,
      version: result.factbook.version,
    });
  } catch (error) {
    if (error instanceof FactbookStorageUnavailableError) {
      return NextResponse.json({ error: error.code }, { status: 503 });
    }
    if (error instanceof FactbookVersionConflictError) {
      return NextResponse.json({ error: error.code }, { status: 409 });
    }
    console.error("[factbook-entries] append failed", error);
    return NextResponse.json({ error: "factbook_request_failed" }, { status: 500 });
  }
}
