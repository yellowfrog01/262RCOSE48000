import { notFound } from "next/navigation";
import { loadBrandConfig, loadBrandData, deriveRecommendedCompetitors } from "@/lib/report/data";
import { isValidSlug } from "@/lib/paths";
import { BrandConfigView } from "@/components/brands/BrandConfigView";
import { EmptyState } from "@/components/primitives/EmptyState";

export const dynamic = "force-dynamic";

export default async function BrandsPage({
  params,
}: {
  params: { brand: string };
}) {
  if (!isValidSlug(params.brand)) notFound();
  const [config, data] = await Promise.all([
    loadBrandConfig(params.brand),
    loadBrandData(params.brand, null, null, {
      includeCitationSummary: false,
      includeParsedEnrichment: false,
    }),
  ]);

  if (!config) {
    return <EmptyState message="brand_config.json 을 찾을 수 없습니다." />;
  }

  const recommendations = deriveRecommendedCompetitors(config, [
    data?.neutralBrandRanking ?? null,
    data?.compOnlyBrandRanking ?? null,
  ]);

  return (
    <div>
      <BrandConfigView brand={params.brand} config={config} recommendations={recommendations} />
    </div>
  );
}
