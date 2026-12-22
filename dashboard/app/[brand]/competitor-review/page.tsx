import { notFound } from "next/navigation";
import {
  loadBrandConfig,
  loadBrandData,
  loadDismissedCompetitors,
  deriveRecommendedCompetitors,
} from "@/lib/report/data";
import { isValidSlug } from "@/lib/paths";
import { CompetitorReviewQueue } from "@/components/brands/CompetitorReviewQueue";
import { CompetitorManager } from "@/components/brands/CompetitorManager";
import { EmptyState } from "@/components/primitives/EmptyState";

export const dynamic = "force-dynamic";

export default async function CompetitorReviewPage({
  params,
}: {
  params: { brand: string };
}) {
  if (!isValidSlug(params.brand)) notFound();

  const [config, data, dismissed] = await Promise.all([
    loadBrandConfig(params.brand),
    loadBrandData(params.brand, null, null, {
      includeCitationSummary: false,
      includeParsedEnrichment: false,
    }),
    loadDismissedCompetitors(params.brand),
  ]);

  if (!config) {
    return <EmptyState message="brand_config.json 을 찾을 수 없습니다." />;
  }

  const recommendations = deriveRecommendedCompetitors(
    config,
    [data?.neutralBrandRanking ?? null, data?.compOnlyBrandRanking ?? null],
    { dismissed },
  );

  return (
    <div className="flex flex-col gap-8">
      <div>
        <div className="mb-4">
          <h1 className="text-[18px] font-bold tracking-tight text-ink-900">경쟁사 관리</h1>
          <p className="mt-1 text-[13px] leading-relaxed text-ink-500">
            추적 중인 경쟁사를 직접 추가·수정·삭제할 수 있습니다. 이름과 별칭은 다음 감사부터
            경쟁사 인식에 반영됩니다.
          </p>
        </div>
        <CompetitorManager brand={params.brand} competitors={config.competitors} />
      </div>

      <div>
        <div className="mb-3">
          <h2 className="text-[16px] font-bold tracking-tight text-ink-900">자동탐지 후보</h2>
          <p className="mt-1 text-[13px] leading-relaxed text-ink-500">
            audit 응답에서 자주 등장했지만 아직 미등록인 브랜드 후보입니다. 마켓플레이스·플랫폼과
            자사 별칭은 자동으로 걸러집니다. <strong className="text-ink-700">승인</strong>하면
            경쟁사에 추가되고, <strong className="text-ink-700">무시</strong>하면 다음 audit 부터
            다시 뜨지 않습니다.
          </p>
        </div>
        <CompetitorReviewQueue brand={params.brand} recommendations={recommendations} />
      </div>
    </div>
  );
}
