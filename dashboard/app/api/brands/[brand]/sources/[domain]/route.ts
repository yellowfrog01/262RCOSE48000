import { NextRequest, NextResponse } from "next/server";
import path from "node:path";
import { brandDir, isValidSlug } from "@/lib/paths";
import { loadBrandConfig, loadBrandData } from "@/lib/report/data";
import { loadDomainCitations } from "@/lib/citations";
import { isDbBackend } from "@/lib/runs";
import { authorizeBrand } from "@/lib/route-access";

export const dynamic = "force-dynamic";

// 도메인 인라인 펼침용 — 한 도메인이 인용시킨 페이지 목록(주체·콘텐츠 유형 포함)을 반환.
// 도메인 순위 카드에서 행을 펼칠 때 lazy fetch 한다.
export async function GET(
  req: NextRequest,
  { params }: { params: { brand: string; domain: string } },
) {
  if (!isValidSlug(params.brand)) {
    return new NextResponse("invalid brand", { status: 400 });
  }
  const authorization = await authorizeBrand(params.brand, "read");
  if (!authorization.ok) return authorization.response;
  const dir = isDbBackend()
    ? (await loadBrandData(params.brand, null, null, {
        includeCitationSummary: false,
        includeParsedEnrichment: false,
      }))?.dir ?? null
    : await brandDir(params.brand);
  if (!dir) return new NextResponse("brand not found", { status: 404 });

  const domain = decodeURIComponent(params.domain).toLowerCase();

  // 라이브 경쟁사(Supabase 정본)를 주체 판정에 주입.
  const config = await loadBrandConfig(params.brand);
  // 도메인 순위와 같은 엔진 스코프의 인용만 상세에 보여준다 — 스코프 불일치 시
  // 보조 엔진만 인용한 도메인이 전부 빈 목록으로 보인다.
  const enginesParam =
    req.nextUrl.searchParams.get("engines") || req.nextUrl.searchParams.get("engine") || "";
  const selectedEngines = enginesParam
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  const detail = await loadDomainCitations(
    path.join(dir, ".."),
    domain,
    config?.competitors ?? [],
    "",
    selectedEngines,
  );
  if (!detail) return NextResponse.json({ domain, pages: [] });

  // form 은 데이터 계층에서 스크랩 분류 우선으로 이미 해석됨.
  const pages = detail.pages.map((p) => ({
    url: p.url,
    title: p.title,
    count: p.count,
    subject: p.subject,
    form: p.form,
  }));
  return NextResponse.json({
    domain: detail.domain,
    totalCitations: detail.totalCitations,
    uniqueUrls: detail.uniqueUrls,
    pages,
  });
}
