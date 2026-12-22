import { ReactNode } from "react";
import { notFound, redirect } from "next/navigation";
import Link from "next/link";
import { headers } from "next/headers";
import { loadBrandShellData } from "@/lib/report/data";
import { loadHistory } from "@/lib/report/history";
import { listBrands } from "@/lib/brands";
import { getSession } from "@/lib/auth";
import { brandRestriction, canAccessBrand, fallbackBrand } from "@/lib/access";
import { isValidSlug, isValidTimestamp } from "@/lib/paths";
import { DemoProgress } from "@/components/onboarding/DemoProgress";
import { Sidebar } from "@/components/shell/Sidebar";
import { Topbar } from "@/components/shell/Topbar";
import { getOnboardingState } from "@/lib/onboarding";
import {
  onboardingHomePath,
  onboardingPathAllowed,
} from "@/components/onboarding/OnboardingShell";

export const dynamic = "force-dynamic";

export default async function BrandLayout({
  children,
  modal,
  params,
}: {
  children: ReactNode;
  modal: ReactNode;
  params: { brand: string };
}) {
  if (!isValidSlug(params.brand)) notFound();

  // 인가 — 미들웨어에서도 막지만 server 단 방어(고객은 본인 브랜드만).
  const session = await getSession();
  if (!session) redirect("/login");
  if (!canAccessBrand(session, params.brand)) {
    const fallback = fallbackBrand(session);
    redirect(fallback ? `/${fallback}` : "/login");
  }

  // URL 에서 history snapshot 감지 → /<brand>/history/<timestamp>
  // middleware.ts 가 x-pathname 헤더로 주입.
  const pathname = headers().get("x-pathname") || "";
  const snapMatch = pathname.match(/\/history\/(\d{8}-\d{6})/);
  const currentSnapshot = snapMatch && isValidTimestamp(snapMatch[1]) ? snapMatch[1] : null;

  // print 경로는 셸(사이드바/상단바) 없이 렌더 → 기존 인쇄 CSS·리포트 레이아웃 그대로 동작(PDF 보존).
  const isPrintPage = pathname.includes(`/${params.brand}/print`);

  const data = await loadBrandShellData(params.brand, currentSnapshot);
  if (!data) {
    // 감사 산출물이 아직 없는 브랜드 — 온보딩 진행 중이면 온보딩 셸로 받는다.
    // 온보딩 행이 없으면(기존 브랜드/오타 slug) 기존대로 404. live 브랜드는
    // 항상 셸 데이터가 있으므로 이 분기에 들어오지 않는다.
    const onboarding = await getOnboardingState(params.brand);
    if (onboarding && onboarding.status !== "live") {
      if (!onboardingPathAllowed(pathname, params.brand, onboarding.status, session.admin)) {
        redirect(onboardingHomePath(params.brand, onboarding.status));
      }
      // 일반 셸 그대로 렌더 — 사이드바는 온보딩 모드(나머지 탭 잠금),
      // 감사 데이터가 없으므로 히스토리·엔진은 빈 값으로 degrade.
      const stage = onboarding.status;
      const demoProgress = process.env.NODE_ENV === "development" && process.env.CLINIC_DEMO_PRESENT === "1"
        && (stage === "created" || stage === "generating" || stage === "audit_ready")
        ? <DemoProgress key={stage} brand={params.brand} stage={stage} delay={Number(process.env.CLINIC_DEMO_DELAY)} />
        : null;
      const restriction = brandRestriction(session);
      const brands = restriction ?? await listBrands();
      return (
        <div className="flex h-screen overflow-hidden bg-bg">
          <Sidebar
            brand={params.brand}
            brandName={onboarding.display_name}
            currentSnapshot={null}
            accountEmail={session.email}
            isAdmin={session.admin}
            onboarding
          />
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <Topbar
              brand={params.brand}
              brandName={onboarding.display_name}
              brands={brands}
              history={[]}
              currentSnapshot={null}
              availableEngines={[]}
              isAdmin={session.admin}
              onboarding
            />
            <main className="flex-1 overflow-y-auto bg-[#f7f7f8] px-4 pb-16 pt-5 dark:bg-zinc-900 sm:px-6 sm:pt-7 lg:px-8">
              <div className="mx-auto max-w-4xl">{demoProgress ?? children}</div>
            </main>
          </div>
          {modal}
        </div>
      );
    }
    notFound();
  }

  const history = await loadHistory(data.dir, {
    currentAuditEnd: data.auditMetadata?.audit_end ?? null,
  });
  // 브랜드 전환기 목록 — admin 은 전체, restricted 계정은 허용 브랜드만.
  const restriction = brandRestriction(session);
  const brands = restriction ?? await listBrands();
  const brandName = data.summary?.brand_name ?? params.brand;

  // print: 셸 없이 children + modal 만 (PDF 전용 라우트)
  if (isPrintPage) {
    return (
      <>
        {children}
        {modal}
      </>
    );
  }

  return (
    <div className="flex h-screen overflow-hidden bg-bg">
      <Sidebar
        brand={params.brand}
        brandName={brandName}
        currentSnapshot={currentSnapshot}
        accountEmail={session.email}
        isAdmin={session.admin}
      />
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <Topbar
          brand={params.brand}
          brandName={brandName}
          brands={brands}
          history={history}
          currentSnapshot={currentSnapshot}
          availableEngines={data.availableEngines}
          isAdmin={session.admin}
        />
        {currentSnapshot ? (
          <SnapshotBanner brand={params.brand} timestamp={currentSnapshot} />
        ) : null}
        <main className="flex-1 overflow-y-auto bg-[#f7f7f8] px-4 pb-16 pt-5 dark:bg-zinc-900 sm:px-6 sm:pt-7 lg:px-8">
          <div className="mx-auto max-w-[1500px]">{children}</div>
        </main>
      </div>
      {modal}
    </div>
  );
}

function SnapshotBanner({ brand, timestamp }: { brand: string; timestamp: string }) {
  // timestamp = "YYYYMMDD-HHMMSS"
  const y = timestamp.slice(0, 4);
  const m = timestamp.slice(4, 6);
  const d = timestamp.slice(6, 8);
  const date = `${y}.${m}.${d}`;
  return (
    <div className="no-print shrink-0 border-b border-amber-300 bg-amber-50 px-6 py-2.5 text-sm text-amber-900">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden>
            <circle cx="7" cy="7" r="6" stroke="currentColor" strokeWidth="1.5" />
            <path d="M7 4v3l2 1.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          <span>
            <strong className="font-semibold">{date}</strong> 시점 스냅샷을 보고 있습니다 — 이때의 데이터로 진단 리포트가 재현됩니다.
          </span>
        </div>
        <Link
          href={`/${brand}`}
          className="inline-flex items-center gap-1 rounded-md border border-amber-400 bg-white/60 px-2.5 py-1 text-xs font-medium hover:bg-white"
        >
          최신 데이터로 돌아가기 →
        </Link>
      </div>
    </div>
  );
}
