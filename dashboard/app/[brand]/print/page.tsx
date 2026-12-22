import Link from "next/link";
import { notFound } from "next/navigation";
import { loadBrandData } from "@/lib/report/data";
import { loadHistory } from "@/lib/report/history";
import { isValidSlug, isValidTimestamp } from "@/lib/paths";
import { BrandReportBody } from "@/components/report/BrandReportBody";
import { PrintMeta, PrintButton } from "@/components/print/PrintMeta";
import { AutoPrint } from "@/components/print/AutoPrint";

export const dynamic = "force-dynamic";

export default async function PrintPage({
  params,
  searchParams,
}: {
  params: { brand: string };
  searchParams: { snapshot?: string };
}) {
  if (!isValidSlug(params.brand)) notFound();

  // ?snapshot=YYYYMMDD-HHMMSS 면 해당 시점 리포트를 PDF로 — 없으면 최신.
  const snapshot =
    searchParams.snapshot && isValidTimestamp(searchParams.snapshot)
      ? searchParams.snapshot
      : null;

  const data = await loadBrandData(params.brand, snapshot);
  if (!data) notFound();

  const history = await loadHistory(data.dir, {
    currentAuditEnd: data.auditMetadata?.audit_end ?? null,
  });
  const previous = history.length > 0 ? history[history.length - 1] : null;
  const brandName = data.summary?.brand_name ?? params.brand;
  const totalRows = data.auditMetadata?.total_responses ?? 0;

  return (
    <div className="min-h-screen bg-white">
      {/* 화면 전용 툴바 — 인쇄 시 숨김 */}
      <div className="no-print sticky top-0 z-30 flex items-center justify-between gap-3 border-b border-hairline bg-white/90 px-6 py-3 backdrop-blur-md">
        <Link
          href={`/${params.brand}`}
          className="text-[13px] font-medium text-ink-500 transition hover:text-accent"
        >
          ← 대시보드로 돌아가기
        </Link>
        <div className="flex items-center gap-2 text-[12px] text-ink-500">
          <span className="hidden sm:inline">PDF 저장 대화창이 자동으로 열립니다.</span>
          <PrintButton brand={params.brand} brandName={brandName} />
        </div>
      </div>

      <div className="mx-auto max-w-5xl px-6 py-8 print:max-w-none print:px-0 print:py-0">
        <PrintMeta
          brand={params.brand}
          brandName={brandName}
          auditMtime={data.mtime}
          totalRows={totalRows}
          position="top"
        />
        <div className="space-y-12 print:space-y-8">
          <BrandReportBody
            brand={params.brand}
            data={data}
            previous={previous}
            history={history}
          />
        </div>
        <PrintMeta
          brand={params.brand}
          brandName={brandName}
          auditMtime={data.mtime}
          totalRows={totalRows}
          position="bottom"
        />
      </div>

      <AutoPrint brand={params.brand} brandName={brandName} />
    </div>
  );
}
