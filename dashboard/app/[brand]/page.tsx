import { notFound } from "next/navigation";
import { getSession } from "@/lib/auth";
import { loadClinicHomeData } from "@/lib/clinic/home-data";
import { loadBrandData, loadEngineMetricData, type EngineMetricData } from "@/lib/report/data";
import { ENGINE_ORDER } from "@/lib/engines";
import type { EngineMetrics, EngineRadarEntry } from "@/components/diagnosis/EngineRadarChart";
import { loadHistory } from "@/lib/report/history";
import { buildPanelAdjustment } from "@/lib/report/panel";
import { isValidSlug } from "@/lib/paths";
import { ClinicHome } from "@/components/clinic/ClinicHome";
import { OverviewBody } from "@/components/overview/OverviewBody";

export const dynamic = "force-dynamic";

export default async function BrandPage({
  params,
  searchParams,
}: {
  params: { brand: string };
  searchParams?: { engine?: string; engines?: string; view?: string };
}) {
  if (!isValidSlug(params.brand)) notFound();
  const engine = searchParams?.engines || searchParams?.engine || null;

  // 고객 계정의 홈 = 병원 홈(월 요약·변화·할 일). admin은 운영 개요 유지, ?view=ceo 로 미리보기.
  const session = await getSession();
  const isAdmin = Boolean(session?.admin);
  if (!isAdmin || searchParams?.view === "ceo") {
    const clinicData = await loadClinicHomeData(params.brand);
    if (!clinicData) notFound();
    return <ClinicHome brand={params.brand} data={clinicData} />;
  }

  // 메인 데이터 + 엔진 비교용(정본 ENGINE_ORDER 전체)을 병렬로 로드.
  // 데이터가 없는 엔진은 레이더 축에서 뺀다 — 측정 안 한 엔진이 0점 축으로 보이지 않게.
  const [data, perEngine] = await Promise.all([
    loadBrandData(params.brand, null, engine),
    Promise.all(ENGINE_ORDER.map((code) => loadEngineMetricData(params.brand, code))),
  ]);

  if (!data) notFound();

  function extractMetrics(d: EngineMetricData): EngineMetrics {
    const findCard = (code: string) => d.categoryCards.find((c) => c.category_code === code);
    const neutral = findCard("NEUTRAL");
    const brandOnly = findCard("BRAND_ONLY");
    const compOnly = findCard("COMP_ONLY");
    const h2h = findCard("H2H");
    return {
      mention: neutral ? Number(neutral.primary_metric_value) || 0 : 0,
      positive: brandOnly ? Number(brandOnly.primary_metric_value) || 0 : 0,
      exposure: compOnly ? Number(compOnly.primary_metric_value) || 0 : 0,
      win: h2h ? Number(h2h.primary_metric_value) || 0 : 0,
    };
  }

  const engineMetrics: EngineRadarEntry[] = ENGINE_ORDER.flatMap((code, index) => {
    const d = perEngine[index];
    return d && d.categoryCards.length > 0 ? [{ engine: code, metrics: extractMetrics(d) }] : [];
  });

  // 정기 보고 — 직전 회차 스냅샷 (있으면) 을 함께 흘려보냄.
  // CoreCards/배너의 델타 계산용. 첫 회차면 null.
  // R3-A: 현재 audit과 동일 timestamp 인 self-snapshot 은 자동 제외.
  const history = await loadHistory(data.dir, {
    currentAuditEnd: data.auditMetadata?.audit_end ?? null,
  });
  const previousSnapshot = history.length > 0 ? history[history.length - 1] : null;

  // W2: 레퍼런스 패널 DiD — 직전 회차 비교에 엔진 드리프트 차감 델타를 병기.
  const panelAdjustment = await buildPanelAdjustment(data, previousSnapshot);

  return (
    <OverviewBody
      brand={params.brand}
      data={data}
      previous={previousSnapshot}
      history={history}
      panelAdjustment={panelAdjustment}
      currentEngine={engine}
      engineMetrics={engineMetrics}
    />
  );
}
