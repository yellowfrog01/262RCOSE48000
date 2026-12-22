import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { isValidSlug } from "@/lib/paths";
import { getServiceClient, supabaseEnabled } from "@/lib/supabase";
import { OpsRequestSchema } from "@/lib/ops/contracts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * 상태판 버튼 → ops_requests 행 하나. 실제 실행은 로컬 일꾼(ops/tick.py)이
 * 다음 tick 에 한다. 화면과 일꾼은 이 테이블로만 대화한다. admin 전용.
 */
export async function POST(req: NextRequest) {
  const session = await getSession();
  if (!session) return new NextResponse("unauthorized", { status: 401 });
  if (!session.admin || (session.brands?.length ?? 0) > 0) {
    return new NextResponse("forbidden", { status: 403 });
  }
  if (!supabaseEnabled()) {
    return NextResponse.json({ error: "supabase_unavailable" }, { status: 503 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const parsed = OpsRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_request", issues: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const { brand, kind, payload, note } = parsed.data;
  if (!isValidSlug(brand)) return new NextResponse("invalid brand", { status: 400 });

  const db = getServiceClient();

  // 같은 브랜드에 같은 종류의 미처리 요청이 있으면 중복 생성하지 않는다.
  const dup = await db
    .from("ops_requests")
    .select("id")
    .eq("brand_slug", brand)
    .eq("kind", kind)
    .in("status", ["pending", "running"])
    .limit(1);
  if (dup.error) {
    return NextResponse.json({ error: dup.error.message }, { status: 503 });
  }
  if ((dup.data ?? []).length > 0) {
    return NextResponse.json({ ok: true, duplicate: true, id: dup.data![0].id });
  }

  const inserted = await db
    .from("ops_requests")
    .insert({
      brand_slug: brand,
      kind,
      payload,
      note: note ?? null,
      requested_by: session.sub,
    })
    .select("id")
    .single();
  if (inserted.error) {
    return NextResponse.json({ error: inserted.error.message }, { status: 503 });
  }

  await db.from("ops_events").insert({
    brand_slug: brand,
    level: "action",
    kind: "request.created",
    message: `상태판 요청 등록: ${kind}${note ? ` — ${note}` : ""}`,
    payload: { request_id: inserted.data.id, kind, payload, by: session.email },
  });

  return NextResponse.json({ ok: true, id: inserted.data.id });
}
