import { notFound } from "next/navigation";
import { loadBrandData } from "@/lib/report/data";
import { loadHistory } from "@/lib/report/history";
import { buildPanelAdjustment } from "@/lib/report/panel";
import { isValidSlug, isValidTimestamp } from "@/lib/paths";
import { OverviewBody } from "@/components/overview/OverviewBody";

export const dynamic = "force-dynamic";

export default async function BrandSnapshotPage({
  params,
}: {
  params: { brand: string; timestamp: string };
}) {
  if (!isValidSlug(params.brand) || !isValidTimestamp(params.timestamp)) notFound();
  const data = await loadBrandData(params.brand, params.timestamp);
  if (!data) notFound();

  // 이 스냅샷 시점의 추이/델타 — self-snapshot 은 loadHistory 가 제외.
  const history = await loadHistory(data.dir, {
    currentAuditEnd: data.auditMetadata?.audit_end ?? null,
  });
  // 직전 회차 = 보고 있는 시점보다 이전 스냅샷 중 가장 최신.
  const earlier = history.filter((s) => s.timestamp < params.timestamp);
  const previous = earlier.length > 0 ? earlier[earlier.length - 1] : null;

  // W2: 이 스냅샷 시점의 전후 비교에도 패널 보정(또는 미보정 정직 표기)을 병기.
  const panelAdjustment = await buildPanelAdjustment(data, previous);

  return (
    <OverviewBody
      brand={params.brand}
      data={data}
      previous={previous}
      history={history}
      panelAdjustment={panelAdjustment}
    />
  );
}
