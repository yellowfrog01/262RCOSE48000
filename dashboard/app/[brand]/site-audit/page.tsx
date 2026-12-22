import { notFound } from "next/navigation";
import { SiteAuditView } from "@/components/site-audit/SiteAuditView";
import { SiteFixList } from "@/components/clinic/SiteFixList";
import { getSession } from "@/lib/auth";
import { loadSiteFixView } from "@/lib/clinic/site-fixes-store";
import { isValidSlug } from "@/lib/paths";
import { loadBlogAuditReport, loadTechAuditReport } from "@/lib/site-audit";

export const dynamic = "force-dynamic";

export default async function SiteAuditPage({
  params,
  searchParams,
}: {
  params: { brand: string };
  searchParams?: { view?: string };
}) {
  if (!isValidSlug(params.brand)) notFound();

  // 병원 화면: 쉬운 말 수정 목록. 운영자는 같은 화면을 읽기 전용으로 위에 보고, 아래에 기존 상세 진단을 본다.
  // 운영자가 ?view=ceo 를 붙이면 병원 화면만 미리 본다.
  const viewer = await getSession();
  const admin = Boolean(viewer?.admin);
  const view = await loadSiteFixView(params.brand);
  const clinicView = (
    <SiteFixList
      brand={params.brand}
      clinicName={view.clinicName}
      siteUrl={view.siteUrl}
      initialFixes={view.fixes}
      audit={view.audit}
      mapStatus={view.mapStatus}
      readOnly={admin}
      persistenceAvailable={view.persistenceAvailable}
    />
  );
  if (!admin || searchParams?.view === "ceo") return clinicView;

  const [tech, blog] = await Promise.all([
    loadTechAuditReport(params.brand),
    loadBlogAuditReport(params.brand),
  ]);

  return (
    <div className="space-y-10">
      {clinicView}
      <section aria-label="운영자용 상세 진단" className="space-y-4">
        <h2 className="text-base font-semibold text-ink-900 dark:text-ink-50">운영자용 상세 진단</h2>
        <SiteAuditView tech={tech} blog={blog} />
      </section>
    </div>
  );
}
