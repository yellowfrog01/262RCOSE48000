import { NextRequest, NextResponse } from "next/server";
import { isValidSlug } from "@/lib/paths";
import {
  getCompetitors,
  getDismissed,
  addCompetitor,
  updateCompetitor,
  deleteCompetitor,
  dismissCompetitor,
  undismissCompetitor,
} from "@/lib/brands/competitors";
import { authorizeBrand } from "@/lib/route-access";

export const dynamic = "force-dynamic";

// 경쟁자 관리 API — 정본은 Supabase(env 설정 시), 미설정 시 brand_config.json 파일 폴백.
// 쓰기 로직은 전부 lib/brands/competitors.ts 에 위임 (대시보드/스크립트 공용).

// 현재 등록 경쟁자 + 무시 목록 조회 (클라이언트 갱신용)
export async function GET(
  _req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "read");
  if (!authorization.ok) return authorization.response;
  const [competitors, dismissed] = await Promise.all([
    getCompetitors(params.brand),
    getDismissed(params.brand),
  ]);
  return NextResponse.json({ competitors, dismissed });
}

type Action = "approve" | "add" | "update" | "delete" | "dismiss" | "undismiss";
const ACTIONS = new Set<Action>(["approve", "add", "update", "delete", "dismiss", "undismiss"]);

export async function POST(
  req: NextRequest,
  { params }: { params: { brand: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "brand:configure");
  if (!authorization.ok) return authorization.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return new NextResponse("invalid json", { status: 400 });
  }
  const b = body as Record<string, unknown>;
  const action = String(b?.action ?? "") as Action;
  const name = String(b?.name ?? "").trim();
  if (!ACTIONS.has(action)) {
    return new NextResponse("invalid action", { status: 400 });
  }
  if (!name) return new NextResponse("missing name", { status: 400 });

  const keywords = Array.isArray(b?.keywords)
    ? (b.keywords as unknown[]).map((k) => String(k).trim()).filter(Boolean).slice(0, 50)
    : [];
  // domains 는 키가 있을 때만 전달(undefined = 미변경, [] = 초기화). 단일 문자열도 수용.
  const domains =
    "domains" in b
      ? (Array.isArray(b.domains) ? (b.domains as unknown[]).map((d) => String(d)) : [String(b.domains)])
      : "domain" in b
        ? [String(b.domain ?? "")]
        : undefined;

  try {
    switch (action) {
      case "approve": {
        // 리뷰 큐에서 자동 후보 승인 → 경쟁자 등록
        const { added } = await addCompetitor(params.brand, name, keywords, "approved", domains);
        return NextResponse.json({ ok: true, action, name, added });
      }
      case "add": {
        // 수동 추가
        const { added } = await addCompetitor(params.brand, name, keywords, "manual", domains);
        return NextResponse.json({ ok: true, action, name, added });
      }
      case "update": {
        const newName = String(b?.newName ?? name).trim();
        if (!newName) return new NextResponse("missing newName", { status: 400 });
        await updateCompetitor(params.brand, name, newName, keywords, domains);
        return NextResponse.json({ ok: true, action, name: newName });
      }
      case "delete": {
        await deleteCompetitor(params.brand, name);
        return NextResponse.json({ ok: true, action, name });
      }
      case "dismiss": {
        await dismissCompetitor(params.brand, name);
        return NextResponse.json({ ok: true, action, name });
      }
      case "undismiss": {
        await undismissCompetitor(params.brand, name);
        return NextResponse.json({ ok: true, action, name });
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : "write failed";
    return new NextResponse(msg, { status: 500 });
  }
}
