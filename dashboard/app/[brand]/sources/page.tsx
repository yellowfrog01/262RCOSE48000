import { notFound } from "next/navigation";
import { loadBrandData, loadBrandConfig } from "@/lib/report/data";
import { isValidSlug } from "@/lib/paths";
import {
  loadCitationTrend,
  buildCitationSeries,
  buildBrandSeries,
} from "@/lib/trends/citation";
import { buildCeoCitationBattlefield } from "@/lib/ceo-home/citation-battlefield";
import { CitationSources } from "@/components/sources/CitationSources";
import { DataSlotPlaceholder } from "@/components/primitives/DataSlotPlaceholder";

export const dynamic = "force-dynamic";

export default async function SourcesPage({
  params,
  searchParams,
}: {
  params: { brand: string };
  searchParams?: { domain?: string; engine?: string; engines?: string };
}) {
  if (!isValidSlug(params.brand)) notFound();
  const openDomain = searchParams?.domain ?? null;
  const engine = searchParams?.engines || searchParams?.engine || null;
  const [data, config] = await Promise.all([
    loadBrandData(params.brand, null, engine, {
      includeParsedEnrichment: false,
    }),
    loadBrandConfig(params.brand),
  ]);
  if (!data) notFound();

  // 경쟁사 비교 드롭다운 — 우리가 등록한 경쟁사(정본=Supabase)만 노출.
  const registeredCompetitors = config?.competitors ?? [];
  const brandName = config?.brand_name || data.summary?.brand_name || params.brand;

  if (!data.citationSummary) {
    return (
      <div className="space-y-5">
        <div className="grid gap-5 lg:h-[420px] lg:grid-cols-12">
          <DataSlotPlaceholder
            title="인용 출처"
            message="이번 감사에서는 외부 citation이 관측되지 않았습니다. 0건도 동일한 출처 슬롯에서 유지합니다."
            className="lg:col-span-7"
          />
          <DataSlotPlaceholder
            title="콘텐츠 유형"
            message="citation이 관측되면 이 위치에 콘텐츠 유형 분포가 표시됩니다."
            className="lg:col-span-5"
          />
        </div>
        <DataSlotPlaceholder
          title="도메인별 인용 추이"
          message="첫 citation 측정값이 생기면 기준점으로 기록하고, 다음 회차부터 실제 추이를 연결합니다."
          className="min-h-[345px]"
        />
        <DataSlotPlaceholder
          title="인용 출처 히트맵"
          message="자사·경쟁사 citation이 관측되면 이 위치에서 출처별 점유를 비교합니다."
          className="min-h-[240px]"
        />
        <DataSlotPlaceholder
          title="도메인 순위"
          message="인용된 도메인이 아직 없습니다. 다음 진단에서도 이 순위 슬롯은 유지됩니다."
          className="min-h-[260px]"
        />
      </div>
    );
  }

  // 회차별 인용 추이 — 실제 과거 박제 + 현재 회차만 사용한다.
  // 첫 회차에 합성 과거점을 만들지 않고 차트 슬롯 안에서 누적 안내를 보여준다.
  const auditEnd = data.auditMetadata?.audit_end ?? null;
  const past = await loadCitationTrend(data.dir);
  const trend = buildCitationSeries(past, data.citationSummary, auditEnd);

  // 브랜드별 추이도 실제 회차만 사용한다.
  const brandTrend = buildBrandSeries(past, data.citationSummary.brandCitations, auditEnd);

  // 가치 축별 인용 점유 — 축 태그(v8) 없는 산출물이면 null(카드 숨김).
  const battlefield = await buildCeoCitationBattlefield(
    params.brand,
    data.byPrompt,
    data.citationSummary.axisStats,
  );

  return (
    <div>
      <CitationSources
        data={data.citationSummary}
        brand={params.brand}
        brandName={brandName}
        trend={trend}
        brandTrend={brandTrend}
        registeredCompetitors={registeredCompetitors}
        battlefield={battlefield}
        openDomain={openDomain}
      />
    </div>
  );
}
