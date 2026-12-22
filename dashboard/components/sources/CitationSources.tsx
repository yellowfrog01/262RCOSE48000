import { SourcesExplorer } from "@/components/sources/SourcesExplorer";
import type { CitationSummary } from "@/lib/citations";
import type { CeoCitationBattlefield } from "@/lib/ceo-home/citation-battlefield";
import type { CitationTrendPoint } from "@/lib/trends/citation";

// 브랜드 식별 정규화 — 공백·하이픈·괄호 등 제거 후 소문자 (이지케이/Easy-K/easy k 통일).
function norm(s: string): string {
  return s.toLowerCase().replace(/[\s\-_/.()[\]]/g, "");
}

export function CitationSources({
  data,
  brand,
  brandName = "우리 브랜드",
  trend = [],
  brandTrend = [],
  registeredCompetitors = [],
  battlefield = null,
  openDomain = null,
}: {
  data: CitationSummary;
  brand: string;
  brandName?: string;
  trend?: CitationTrendPoint[];
  brandTrend?: CitationTrendPoint[];
  registeredCompetitors?: { name: string; keywords?: string[] }[];
  battlefield?: CeoCitationBattlefield | null;
  openDomain?: string | null;
}) {
  const oursBrand = data.brandCitations.find((b) => b.isOurs)?.brand ?? null;

  // 우리가 등록한 경쟁사 이름·별칭 토큰 (정본=Supabase). 인용 브랜드를 여기에 매칭.
  const regTokens = registeredCompetitors
    .flatMap((c) => [c.name, ...(c.keywords ?? [])])
    .map(norm)
    .filter((t) => t.length >= 2);
  const isRegistered = (b: string): boolean => {
    const nb = norm(b);
    if (!nb) return false;
    return regTokens.some((t) => nb === t || nb.includes(t) || t.includes(nb));
  };

  // 경쟁사 비교 드롭다운 — 인용에 등장한 비-자사 브랜드 중 "등록된 경쟁사"만.
  const competitors = data.brandCitations
    .filter((b) => !b.isOurs && isRegistered(b.brand))
    .map((b) => b.brand);

  return (
    <>
      {data.ownedUndercounted ? (
        <p className="mb-3 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900">
          이번 회차는 사이트별 합계만 남아 있습니다. 네이버 블로그처럼 여러 사람이 함께 쓰는 곳에 올린 우리 글은 따로 세지 못해,
          우리 병원 인용이 실제보다 적게 보일 수 있습니다.
        </p>
      ) : null}
      <SourcesExplorer
        buckets={data.buckets}
        domains={data.topDomains}
        trend={trend}
        brandTrend={brandTrend}
        oursBrand={oursBrand}
        competitors={competitors}
        brand={brand}
        brandName={brandName}
        patterns={data.patterns}
        battlefield={battlefield}
        openDomain={openDomain}
      />
    </>
  );
}
