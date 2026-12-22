import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ContentOpportunityView } from "@/components/opportunities/ContentOpportunityView";
import { Section } from "@/components/primitives/Section";
import { getSession } from "@/lib/auth";
import { loadContentOpportunities } from "@/lib/content/opportunities";
import { getCompetitors } from "@/lib/brands/competitors";
import { loadBrandConfig, loadBrandData } from "@/lib/report/data";
import { isValidSlug } from "@/lib/paths";

export const dynamic = "force-dynamic";

export default async function ContentOpportunitiesPage({
  params,
  searchParams,
}: {
  params: { brand: string };
  searchParams?: { engine?: string; engines?: string };
}) {
  if (!isValidSlug(params.brand)) notFound();
  const session = await getSession();
  if (!session?.admin) redirect(`/${params.brand}`);

  const engine = searchParams?.engines || searchParams?.engine || null;
  const [brandData, config, competitors] = await Promise.all([
    loadBrandData(params.brand, null, engine, {
      includeCitationSummary: false,
      includeParsedEnrichment: false,
    }),
    loadBrandConfig(params.brand),
    getCompetitors(params.brand),
  ]);
  if (!brandData) notFound();

  const promptTexts = new Map(brandData.byPrompt.map((row) => [row.prompt_id, row.prompt_text] as const));
  const opportunityData = await loadContentOpportunities(
    brandData.dir,
    promptTexts,
    {
      name: config?.brand_name || params.brand,
      keywords: [config?.brand_name_en || "", ...(config?.brand_keywords ?? [])].filter(Boolean),
      domains: config?.brand_url ? [config.brand_url] : [],
    },
    competitors,
  );

  return (
    <Section
      id="content-opportunities"
      title="콘텐츠 기회"
      caption="분석가 전용 · 질문 의도/팬아웃 × 출처 유형 × 등록 경쟁사 × final citation coverage"
      action={<Link href={`/${params.brand}/trace`} className="text-sm text-ink-600 hover:text-ink-900 dark:text-ink-400">전체 호출 추적 →</Link>}
    >
      <ContentOpportunityView brand={params.brand} data={opportunityData} />
    </Section>
  );
}
