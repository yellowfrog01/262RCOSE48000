"use client";

import Link from "next/link";
import Image from "next/image";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState, useRef, useEffect } from "react";
import { customerNav, type NavIconKey } from "@/lib/clinic/menu";
import {
  LayoutDashboard,
  Activity,
  ListChecks,
  Quote,
  Building2,
  Compass,
  Eye,
  FileText,
  MonitorCheck,
  ClipboardCheck,
  Lightbulb,
  BookOpenCheck,
  ShieldCheck,
  ShieldAlert,
  LogOut,
  PanelLeft,
  Bell,
  type LucideIcon,
} from "lucide-react";

interface SidebarProps {
  brand: string;
  brandName: string;
  /** 현재 보고 있는 스냅샷 timestamp (Raw 다운로드 링크에 반영) */
  currentSnapshot?: string | null;
  /** 로그인 계정 이메일 — 하단 브랜드 블록 메뉴에 표시 + 로그아웃 */
  accountEmail?: string;
  /** 분석가 전용 운영 화면은 admin만 네비게이션에 노출 */
  isAdmin?: boolean;
  /**
   * 온보딩 중 여부 — true 면 "온보딩" 그룹(정보 확인·질문 검수)을 맨 위에
   * 노출하고, 나머지 탭은 온보딩 완료 전까지 비활성(클릭 불가)으로 그린다.
   * admin 은 운영자 확정과 브랜드·팩트북 설정만 예외로 활성 유지.
   */
  onboarding?: boolean;
}

const CUSTOMER_ICONS: Record<NavIconKey, LucideIcon> = {
  home: LayoutDashboard,
  diagnosis: Activity,
  content: FileText,
  site: MonitorCheck,
  clinic: Building2,
};

interface NavItem {
  label: string;
  href: string;
  icon: LucideIcon;
  /** 활성 판정 방식 — exact: 정확히 일치(개요), prefix: 하위 경로 포함 */
  match: "exact" | "prefix";
}

export function Sidebar({ brand, brandName, currentSnapshot = null, accountEmail, isAdmin = false, onboarding = false }: SidebarProps) {
  const pathname = usePathname() || "";
  const base = `/${brand}`;
  // admin 의 고객 화면 미리보기(?view=ceo) — 고객 메뉴를 보여주고, 이동해도 미리보기를 유지한다.
  const viewParam = useSearchParams()?.get("view");
  const preview = isAdmin && !onboarding && viewParam === "ceo";
  const showAdminNav = isAdmin && !preview;

  // 좌측 패널 최소화 — localStorage에 상태 보존(네비게이션·새로고침 유지).
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    try {
      if (localStorage.getItem("sidebar-collapsed") === "1") setCollapsed(true);
    } catch {}
  }, []);
  const setCollapse = (next: boolean) => {
    setCollapsed(next);
    try {
      localStorage.setItem("sidebar-collapsed", next ? "1" : "0");
    } catch {}
  };

  // 역할별 IA (docs/ceo_dashboard_spec_2026-07-24.md)
  // - 고객(사장님): 보고서(홈·콘텐츠) + 근거 자료. 앞으로 할 일은 운영자 전용(2026-07-29 합의).
  // - admin(운영자): 기존 운영 화면 유지 + 고객 화면 미리보기 진입점.
  const navGroups: { label: string; items: NavItem[] }[] = showAdminNav
    ? [
        {
          label: "진단",
          items: [
            { label: "개요", href: base, icon: LayoutDashboard, match: "exact" },
            { label: "고객 화면 보기", href: `${base}?view=ceo`, icon: Eye, match: "exact" },
            { label: "진단", href: `${base}/diagnosis`, icon: Activity, match: "prefix" },
            { label: "사이트 진단", href: `${base}/site-audit`, icon: MonitorCheck, match: "prefix" },
            { label: "프롬프트", href: `${base}/prompts`, icon: ListChecks, match: "prefix" },
            { label: "인용 출처", href: `${base}/sources`, icon: Quote, match: "prefix" },
            { label: "AI 오답 감시", href: `${base}/fact-watch`, icon: ShieldAlert, match: "prefix" },
          ] as NavItem[],
        },
        {
          label: "개선",
          items: [
            { label: "콘텐츠", href: `${base}/content`, icon: FileText, match: "prefix" },
            { label: "앞으로 할 일", href: `${base}/plan`, icon: Compass, match: "prefix" },
            { label: "콘텐츠 기회", href: `${base}/content-opportunities`, icon: Lightbulb, match: "prefix" },
          ] as NavItem[],
        },
        {
          label: "설정",
          items: [
            { label: "브랜드", href: `${base}/brands`, icon: Building2, match: "prefix" },
            { label: "팩트북", href: `${base}/factbook`, icon: BookOpenCheck, match: "prefix" },
            { label: "응답 검토", href: `${base}/review`, icon: ClipboardCheck, match: "prefix" },
          ] as NavItem[],
        },
      ]
    : [
        ...customerNav(base).map((group) => ({
          label: group.label,
          items: group.items.map((item) => ({
            label: item.label,
            href: preview ? (item.href.includes("?") ? item.href : `${item.href}?view=ceo`) : item.href,
            icon: CUSTOMER_ICONS[item.icon],
            match: item.match,
          })),
        })),
        ...(preview
          ? [
              {
                label: "미리보기",
                items: [{ label: "운영 화면으로", href: base, icon: Eye, match: "prefix" } as NavItem],
              },
            ]
          : []),
      ];

  // 온보딩 중: 온보딩 그룹을 맨 위에 두고, 나머지 탭은 완료 전까지 잠근다.
  const onboardingGroup = onboarding
    ? {
        label: "온보딩",
        items: [
          { label: "1. 정보 확인", href: `${base}/onboarding`, icon: ClipboardCheck, match: "exact" },
          { label: "2. 질문 검수", href: `${base}/prompts`, icon: ListChecks, match: "prefix" },
          ...(isAdmin
            ? [{ label: "운영자 확정", href: `${base}/onboarding/confirm`, icon: ShieldCheck, match: "prefix" }]
            : []),
        ] as NavItem[],
      }
    : null;
  const regularEnabledDuringOnboarding = (href: string): boolean => {
    if (!onboarding) return true;
    // 일반 그룹은 온보딩 완료 전 잠금 — /prompts 도 온보딩 그룹(질문 검수)으로만 진입.
    return isAdmin && (href.startsWith(`${base}/brands`) || href.startsWith(`${base}/factbook`));
  };
  const allGroups = onboardingGroup ? [onboardingGroup, ...navGroups] : navGroups;

  const rawHref = currentSnapshot ? `${base}/raw?snapshot=${currentSnapshot}` : `${base}/raw`;

  const isActive = (item: NavItem) => {
    const href = preview ? item.href.split("?")[0] : item.href;
    if (item.label === "운영 화면으로") return false;
    if (item.match === "exact") {
      return pathname === href || pathname.startsWith(`${base}/history/`);
    }
    return pathname === href || pathname.startsWith(`${href}/`);
  };
  const mobileItems = onboardingGroup
    ? onboardingGroup.items
    : navGroups
        .flatMap((group) => group.items)
        .filter((item) =>
          showAdminNav
            ? ["개요", "진단", "콘텐츠", "브랜드"].includes(item.label)
            : item.label !== "운영 화면으로",
        );

  return (
    <>
      <aside
        className={`no-print hidden h-screen shrink-0 flex-col bg-sidebar transition-[width] duration-200 ease-in-out md:flex ${
          collapsed ? "w-[72px]" : "w-[248px]"
        }`}
      >
        {/* 로고 + 토글 (구분선 없음) */}
        <div className={`flex h-[60px] items-center ${collapsed ? "justify-center px-2" : "gap-2 px-5"}`}>
          {!collapsed ? (
            <>
              <Image src="/clinic-auto.svg" alt="클리닉 오토" width={164} height={36} className="h-8 w-auto object-contain" priority />
            </>
          ) : null}
          <button
            type="button"
            onClick={() => setCollapse(!collapsed)}
            aria-label={collapsed ? "좌측 패널 펼치기" : "좌측 패널 최소화"}
            title={collapsed ? "좌측 패널 펼치기" : "좌측 패널 최소화"}
            className={`flex h-8 w-8 items-center justify-center rounded-md text-ink-400 transition hover:bg-ink-100 hover:text-ink-700 ${
              collapsed ? "" : "ml-auto"
            }`}
          >
            <PanelLeft className="h-4 w-4" strokeWidth={2} />
          </button>
        </div>

        <div className={`flex-1 overflow-y-auto py-4 ${collapsed ? "px-2" : "px-3"}`}>
          <div className={collapsed ? "space-y-4" : "space-y-5"}>
            {allGroups.map((group) => {
              const isOnboardingGroup = group.label === "온보딩";
              return (
              <section key={group.label}>
                {!collapsed ? (
                  <div className="px-2 pb-1.5 text-[11px] font-medium uppercase tracking-wider text-ink-400">
                    {group.label}
                  </div>
                ) : null}
                <nav className={`flex flex-col ${collapsed ? "gap-2" : "gap-0.5"}`} aria-label={group.label}>
                  {group.items.map((item) => (
                    <NavLink
                      key={item.href}
                      href={item.href}
                      icon={item.icon}
                      label={item.label}
                      active={isActive(item)}
                      collapsed={collapsed}
                      disabled={!isOnboardingGroup && !regularEnabledDuringOnboarding(item.href)}
                      accent
                    />
                  ))}
                </nav>
              </section>
              );
            })}
          </div>
        </div>

        {/* 하단 브랜드 블록 — 클릭 시 계정/로그아웃 메뉴 */}
        <AccountBlock brand={brand} brandName={brandName} accountEmail={accountEmail} collapsed={collapsed} />
      </aside>
      <nav
        aria-label="모바일 메뉴"
        className="no-print fixed inset-x-0 bottom-0 z-50 grid h-16 border-t border-hairline bg-surface px-2 pb-[env(safe-area-inset-bottom)] md:hidden"
        style={{ gridTemplateColumns: `repeat(${mobileItems.length}, minmax(0, 1fr))` }}
      >
        {mobileItems.map((item) => {
          const Icon = item.icon;
          const active = isActive(item);
          return (
            <Link
              key={item.href}
              href={item.href}
              className={`flex min-w-0 flex-col items-center justify-center gap-1 text-[10px] font-medium ${
                active ? "text-accent" : "text-ink-500"
              }`}
            >
              <Icon className="h-5 w-5" strokeWidth={active ? 2.4 : 2} />
              <span className="max-w-full truncate">{item.label}</span>
            </Link>
          );
        })}
      </nav>
    </>
  );
}

function NavLink({
  href,
  icon: Icon,
  label,
  active,
  collapsed,
  accent = false,
  disabled = false,
}: {
  href: string;
  icon: LucideIcon;
  label: string;
  active: boolean;
  collapsed: boolean;
  accent?: boolean;
  /** 온보딩 완료 전 잠긴 탭 — 클릭 불가, 흐리게 */
  disabled?: boolean;
}) {
  if (disabled) {
    if (collapsed) {
      return (
        <span aria-disabled className="flex cursor-not-allowed flex-col items-center py-1 text-center opacity-40">
          <div className="flex h-12 w-12 items-center justify-center rounded-[14px] text-ink-400">
            <Icon className="h-[21px] w-[21px] shrink-0" strokeWidth={1.9} />
          </div>
          <span className="mt-1.5 text-[9.5px] font-medium tracking-tight text-ink-400">{label}</span>
        </span>
      );
    }
    return (
      <span
        aria-disabled
        title="온보딩이 끝나면 열립니다"
        className="flex cursor-not-allowed items-center gap-2.5 rounded-lg px-3 py-2 text-[13px] text-ink-300"
      >
        <Icon className="h-4 w-4 shrink-0" strokeWidth={2} />
        {label}
      </span>
    );
  }

  if (collapsed) {
    return (
      <Link
        href={href}
        className="flex flex-col items-center text-center py-1 transition group"
      >
        <div
          className={`w-12 h-12 flex items-center justify-center rounded-[14px] transition-all ${
            active
              ? "bg-[#e2e2e6] text-ink-900 dark:bg-zinc-800 dark:text-ink-50 shadow-[inset_0_1px_1px_rgba(0,0,0,0.02)]"
              : "text-ink-500 group-hover:bg-[#e8e8ec]/60 group-hover:text-ink-800 dark:text-ink-400 dark:group-hover:bg-zinc-800/40"
          }`}
        >
          <Icon className="h-[21px] w-[21px] shrink-0" strokeWidth={active ? 2.3 : 1.9} />
        </div>
        <span
          className={`text-[9.5px] mt-1.5 tracking-tight transition ${
            active
              ? "font-bold text-ink-900 dark:text-ink-50"
              : "font-medium text-ink-400 group-hover:text-ink-700 dark:text-ink-500"
          }`}
        >
          {label}
        </span>
      </Link>
    );
  }

  const activeCls = accent
    ? "bg-accent/15 font-semibold text-accent"
    : "bg-ink-100 font-medium text-ink-900";
  return (
    <Link
      href={href}
      className={`flex items-center rounded-lg text-[13px] transition gap-2.5 px-3 py-2 ${
        active ? activeCls : "text-ink-600 hover:bg-ink-100"
      }`}
    >
      <Icon className="h-4 w-4 shrink-0" strokeWidth={active ? 2.4 : 2} />
      {label}
    </Link>
  );
}

function AccountBlock({
  brand,
  brandName,
  accountEmail,
  collapsed,
}: {
  brand: string;
  brandName: string;
  accountEmail?: string;
  collapsed: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  async function logout() {
    setBusy(true);
    await fetch("/api/auth/logout", { method: "POST" });
    router.replace("/login");
    router.refresh();
  }

  return (
    <div className={`relative py-3 flex flex-col items-center gap-3 ${collapsed ? "px-2" : "px-3"}`} ref={ref}>
      {/* 알림 종 아이콘 (Toss 스타일 데코레이션) */}
      {collapsed && (
        <button
          type="button"
          aria-label="알림"
          className="flex h-9 w-9 items-center justify-center rounded-full text-ink-500 hover:bg-[#e8e8ec] hover:text-ink-800 transition dark:text-ink-400 dark:hover:bg-zinc-800"
        >
          <Bell className="h-5 w-5" strokeWidth={2} />
        </button>
      )}

      {open ? (
        <div
          className={`absolute bottom-full z-40 mb-1 w-48 rounded-xl border border-hairline bg-surface p-1.5 shadow-xl ${
            collapsed ? "left-2" : "left-3 right-3"
          }`}
        >
          {accountEmail ? (
            <div className="truncate px-2.5 py-2 text-[12px] text-ink-500">{accountEmail}</div>
          ) : null}
          <button
            type="button"
            disabled={busy}
            onClick={logout}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-ink-700 transition hover:bg-ink-100 disabled:opacity-50"
          >
            <LogOut className="h-4 w-4" strokeWidth={2} />
            {busy ? "로그아웃 중…" : "로그아웃"}
          </button>
        </div>
      ) : null}
      
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`flex w-full items-center rounded-lg text-left transition ${
          collapsed ? "justify-center px-0 py-2 hover:bg-transparent" : "gap-2.5 px-2 py-2 hover:bg-ink-100"
        } ${open && !collapsed ? "bg-ink-100" : ""}`}
        title={accountEmail || "계정"}
      >
        <div className={`shrink-0 items-center justify-center rounded-full bg-accent font-bold text-white flex transition-all ${
          collapsed ? "h-9 w-9 text-[13px] shadow-sm hover:scale-105" : "h-6 w-6 text-[11px]"
        }`}>
          {(brandName || brand).slice(0, 1)}
        </div>
        {!collapsed ? (
          <div className="min-w-0 leading-tight">
            <div className="truncate text-[13px] font-semibold text-ink-900">{brandName || brand}</div>
            <div className="truncate font-mono text-[11px] text-ink-400">{accountEmail || brand}</div>
          </div>
        ) : null}
      </button>
    </div>
  );
}
