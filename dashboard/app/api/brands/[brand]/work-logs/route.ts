import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authorizeBrand } from "@/lib/route-access";
import { isValidSlug } from "@/lib/paths";
import {
  WorkLogCreateSchema,
  createWorkLog,
  deleteWorkLog,
  listWorkLogs,
} from "@/lib/ops/work-logs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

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
    return NextResponse.json({ ok: true, logs: await listWorkLogs(params.brand) });
  } catch (error) {
    console.error("[work-logs-api] list failed", error);
    return NextResponse.json({ error: "work_log_failed" }, { status: 500 });
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  // 작업 로그는 운영자의 서비스 수행 기록 — 콘텐츠 운영과 같은 권한 축.
  const authorization = await authorizeBrand(params.brand, "content:write");
  if (!authorization.ok) return authorization.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const parsed = WorkLogCreateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_request", issues: parsed.error.flatten() },
      { status: 400 },
    );
  }
  try {
    const log = await createWorkLog(
      params.brand,
      authorization.session.sub,
      parsed.data,
    );
    return NextResponse.json({ ok: true, log }, { status: 201 });
  } catch (error) {
    console.error("[work-logs-api] create failed", error);
    return NextResponse.json({ error: "work_log_failed" }, { status: 500 });
  }
}

const DeleteSchema = z.object({ id: z.string().uuid() }).strict();

export async function DELETE(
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
  const parsed = DeleteSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  try {
    await deleteWorkLog(params.brand, parsed.data.id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("[work-logs-api] delete failed", error);
    return NextResponse.json({ error: "work_log_failed" }, { status: 500 });
  }
}
