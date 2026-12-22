import { notFound } from "next/navigation";
import { getSession } from "@/lib/auth";
import { loadClinicBrandData, loadClinicHomeData } from "@/lib/clinic/home-data";
import { ClinicDiagnosis } from "@/components/clinic/ClinicDiagnosis";
import { loadBrandData } from "@/lib/report/data";
import { loadHistory } from "@/lib/report/history";
import { isValidSlug } from "@/lib/paths";
import { deriveReportContext } from "@/lib/report/derive";
import { buildNeutralTrends } from "@/lib/trends/neutral";
import { buildCategoryMetricTrend } from "@/lib/trends/category";
import { loadCompCompetitorTrends } from "@/lib/trends/comp-competitor";
import { loadRecognitionTrend } from "@/lib/trends/recognition";
import { loadH2HCompetitorTrends } from "@/lib/trends/h2h-competitor";
import { DiagnosisTabs, type DiagnosisTab } from "@/components/diagnosis/DiagnosisTabs";
import { Section } from "@/components/primitives/Section";
import { DataSlotPlaceholder } from "@/components/primitives/DataSlotPlaceholder";
import { NeutralDetail } from "@/components/category/NeutralDetail";
import { BrandOnlyDetail } from "@/components/category/BrandOnlyDetail";
import { CompOnlyDetail } from "@/components/category/CompOnlyDetail";
import { H2HDetail } from "@/components/category/H2HDetail";
import {
  StabilitySummary,
  type StabilityDigest,
} from "@/components/core/StabilitySummary";
import {
  BottleneckPortfolio,
  type BottleneckPortfolioData,
} from "@/components/core/BottleneckPortfolio";
import {
  ValueAxisScoreboard,
  type AxisPromptRow,
} from "@/components/diagnosis/ValueAxisScoreboard";
import { buildAxisScoreboard } from "@/lib/value-axes/report";
import { getValueAxes } from "@/lib/value-axes";
import { resolveValueAxes } from "@/lib/value-axes/contracts";
import { targetMetric } from "@/lib/content/provenance";

export const dynamic = "force-dynamic";

export default async function DiagnosisPage({
  params,
  searchParams,
}: {
  params: { brand: string };
  searchParams?: { engine?: string; engines?: string };
}) {
  if (!isValidSlug(params.brand)) notFound();
  const engine = searchParams?.engines || searchParams?.engine || null;
  // 엔진 지정이 없으면 병원 홈과 같은 요청 캐시를 공유해 한 번만 읽는다.
  const data = engine
    ? await loadBrandData(params.brand, null, engine, {
        includeCitationSummary: false,
        includeParsedEnrichment: false,
      })
    : await loadClinicBrandData(params.brand);
  if (!data) notFound();

  // 병원 고객: 쉬운 말 진단 화면(4유형 모두). 4유형 상세 탭은 운영자(admin)에게만 아래에 이어 붙인다.
  const session = await getSession();
  // 월별 변화 그래프용으로 최근 6개월을 읽는다.
  const clinicData = await loadClinicHomeData(params.brand, 6);
  if (!clinicData) notFound();
  const clinicView = <ClinicDiagnosis brand={params.brand} data={clinicData} />;
  if (!session?.admin) return clinicView;

  const history = await loadHistory(data.dir, {
    currentAuditEnd: data.auditMetadata?.audit_end ?? null,
  });
  const previous = history.length > 0 ? history[history.length - 1] : null;
  const ctx = deriveReportContext(data, previous);
  const previousCompOnlyByCompetitor = Object.fromEntries(
    (previous?.summary?.comp_only_by_competitor ?? []).map((row) => [row.target_competitor, row]),
  );
  const previousH2HByCompetitor = Object.fromEntries(
    (previous?.summary?.h2h_by_competitor ?? []).map((row) => [row.target_competitor, row]),
  );
  const summary = data.summary;
  const brand = params.brand;
  // Print/PDF 경로와 같은 summary contract를 사용한다. 구버전 summary에는 이 블록이
  // 없을 수 있으므로, 없는 값을 0이나 실패로 바꾸지 않고 섹션 자체를 생략한다.
  const diagnosticSummary = summary as
    | (typeof summary & {
        stability_digest?: StabilityDigest;
        bottleneck_portfolio?: BottleneckPortfolioData;
      })
    | undefined;
  const stabilityDigest = diagnosticSummary?.stability_digest;
  const bottleneckPortfolio = diagnosticSummary?.bottleneck_portfolio;
  const hasDiagnosticContext = Boolean(stabilityDigest || bottleneckPortfolio);

  const isZero = (code: string) => ctx.zeroCards.some((c) => c.category_code === code);

  // 중립 발견성 회차별 추이 — 상단 발견성 요약 stat 클릭으로 그래프 지표가 바뀐다.
  const neutralCard = ctx.cardByCode["NEUTRAL"];
  const neutralTrends = buildNeutralTrends(
    history,
    neutralCard,
    data.auditMetadata?.audit_end ?? null,
  );

  // 나머지 3유형 핵심(primary) 지표 회차별 추이 — BRAND_ONLY 긍정률 / COMP_ONLY 노출률 / H2H 승률
  const auditEnd = data.auditMetadata?.audit_end ?? null;
  const brandOnlyTrend = buildCategoryMetricTrend(history, ctx.cardByCode["BRAND_ONLY"], auditEnd, "BRAND_ONLY");

  // 긍정 비율이 높은 프롬프트 — spotlights 에 별도 버킷이 없어 by_prompt 에서 파생.
  const brandOnlyPositive = (data.byPrompt ?? [])
    .filter((r) => r.category_code === "BRAND_ONLY" && r.runs > 0 && r.positive_count > 0)
    .sort(
      (a, b) =>
        b.positive_count / b.runs - a.positive_count / a.runs ||
        b.positive_count - a.positive_count,
    )
    .slice(0, 3)
    .map((r) => ({
      prompt_id: r.prompt_id,
      category_code: r.category_code,
      target_competitor: "",
      prompt_text: r.prompt_text ?? "",
      mention_rate: 0,
      recommendation_rate: 0,
      wins: 0,
      losses: 0,
      draws: 0,
      surfaced_count: 0,
      not_surfaced_count: 0,
      positive_count: r.positive_count,
      negative_count: r.negative_count,
    }));
  // 자사 인식 정확도 — BRAND_ONLY 정상응답률(기존 insufficient_info·evasion 측정값 재사용).
  const brandOnlyRows = (data.byPrompt ?? []).filter((r) => r.category_code === "BRAND_ONLY");
  const recoTotal = brandOnlyRows.reduce((s, r) => s + r.runs, 0);
  const recoNormal = brandOnlyRows.reduce(
    (s, r) => s + Math.max(0, r.runs - r.insufficient_info_count - r.evasion_count),
    0,
  );
  const recognitionAccuracy = {
    value: recoTotal > 0 ? (recoNormal / recoTotal) * 100 : 0,
    normal: recoNormal,
    total: recoTotal,
  };
  // 서로 독립인 회차별 추이는 병렬로 로드한다. DB 모드의 공통 runs/metrics는 요청 캐시가 공유한다.
  const [recognitionTrend, compTrends, h2hTrends, valueAxesSetting] = await Promise.all([
    loadRecognitionTrend(data.dir, data.byPrompt ?? [], auditEnd),
    loadCompCompetitorTrends(data.dir, data.compOnlyByCompetitor, auditEnd),
    loadH2HCompetitorTrends(data.dir, data.h2hByCompetitor, auditEnd),
    getValueAxes(brand),
  ]);

  // 가치 축별 성적표 — v8 질문셋(value_axis 태그)부터 표시된다.
  const axisScoreboard = buildAxisScoreboard(
    data.byPrompt ?? [],
    resolveValueAxes(valueAxesSetting),
  );
  const axisPrompts: Record<string, AxisPromptRow[]> = {};
  for (const row of data.byPrompt ?? []) {
    const axisId = (row.value_axis ?? "").trim();
    if (!axisId) continue;
    const { metric, losing } = targetMetric(row);
    (axisPrompts[axisId] ??= []).push({
      prompt_id: row.prompt_id,
      prompt_text: row.prompt_text ?? "",
      category_code: row.category_code,
      metric,
      losing,
    });
  }

  const tabs: DiagnosisTab[] = [
    {
      key: "NEUTRAL",
      label: "중립 질문",
      alert: isZero("NEUTRAL"),
      content: (
        <NeutralDetail
          brand={brand}
          card={ctx.cardByCode["NEUTRAL"]}
          previousCard={ctx.previousCardByCode["NEUTRAL"]}
          previousLabel={ctx.previousLabel}
          strong={ctx.spotlights.neutral_strong}
          weak={ctx.spotlights.neutral_weak}
          brandRanking={data.neutralBrandRanking}
          subcategoryBreakdown={summary?.neutral_by_subcategory ?? []}
          trends={neutralTrends}
          trendDefaultKey="mention"
        />
      ),
    },
    {
      key: "BRAND_ONLY",
      label: "브랜드 긍정",
      alert: isZero("BRAND_ONLY"),
      content: (
        <BrandOnlyDetail
          brand={brand}
          card={ctx.cardByCode["BRAND_ONLY"]}
          previousCard={ctx.previousCardByCode["BRAND_ONLY"]}
          previousLabel={ctx.previousLabel}
          recognition={recognitionAccuracy}
          recognitionTrend={recognitionTrend}
          positiveSpotlight={brandOnlyPositive}
          negativeSpotlight={ctx.spotlights.brand_only_negative.slice(0, 3)}
          trend={brandOnlyTrend}
          trendLabel="긍정률"
        />
      ),
    },
    {
      key: "COMP_ONLY",
      label: "경쟁사 대안",
      alert: isZero("COMP_ONLY"),
      content: (
        <CompOnlyDetail
          brand={brand}
          rows={data.compOnlyByCompetitor}
          previousByCompetitor={previousCompOnlyByCompetitor}
          previousCard={ctx.previousCardByCode["COMP_ONLY"]}
          previousLabel={ctx.previousLabel}
          card={ctx.cardByCode["COMP_ONLY"]}
          surfacedSpotlight={ctx.spotlights.comp_only_surfaced}
          notSurfacedSpotlight={ctx.spotlights.comp_only_not_surfaced}
          brandRanking={data.compOnlyBrandRanking}
          compTrends={compTrends}
        />
      ),
    },
    {
      key: "H2H",
      label: "직접 비교",
      alert: isZero("H2H"),
      content: (
        <H2HDetail
          brand={brand}
          rows={data.h2hByCompetitor}
          previousByCompetitor={previousH2HByCompetitor}
          previousCard={ctx.previousCardByCode["H2H"]}
          previousLabel={ctx.previousLabel}
          card={ctx.cardByCode["H2H"]}
          winSpotlight={ctx.spotlights.h2h_win}
          lossSpotlight={ctx.spotlights.h2h_loss}
          h2hTrends={h2hTrends}
        />
      ),
    },
  ];

  return (
    <div className="space-y-10">
      {clinicView}
      <DiagnosisTabs tabs={tabs} />
      <Section
          id="diagnostic-context"
          title="전체 진단 공통"
          caption="선택한 질문 유형 탭과 무관한 현재 run 전체 요약입니다. 가치 축별 AI 어필 현황과 재현성, 개선 병목(B1~B4별 가장 취약한 범위)을 한 번씩 보여줍니다."
        >
          <div className="space-y-4">
            <ValueAxisScoreboard
              rows={axisScoreboard.rows}
              promptsByAxis={axisPrompts}
              untaggedPrompts={axisScoreboard.untaggedPrompts}
            />
            {hasDiagnosticContext ? (
              <>
                <StabilitySummary digest={stabilityDigest} />
                <BottleneckPortfolio portfolio={bottleneckPortfolio} />
              </>
            ) : (
              <DataSlotPlaceholder
                title="재현성과 개선 병목"
                message="반복 진단 데이터가 누적되면 이 위치에 재현성 요약과 개선 병목이 표시됩니다."
                className="min-h-[220px]"
              />
            )}
          </div>
        </Section>
    </div>
  );
}
