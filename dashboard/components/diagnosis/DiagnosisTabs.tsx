"use client";

import { useState, useEffect, type ReactNode } from "react";
import { Compass, BadgeCheck, Users, Swords, type LucideIcon } from "lucide-react";

export interface DiagnosisTab {
  key: string;
  label: string;
  /** 0건(⚠ 심각) 등 주의 표시 */
  alert?: boolean;
  content: ReactNode;
}

// 유형별 어울리는 아이콘 — 프롬프트 페이지와 동일.
const TAB_ICONS: Record<string, LucideIcon> = {
  NEUTRAL: Compass, // 브랜드 모르고 탐색
  BRAND_ONLY: BadgeCheck, // 브랜드 직접 지목
  COMP_ONLY: Users, // 경쟁사 대안
  H2H: Swords, // 정면 비교
};

export function DiagnosisTabs({ tabs }: { tabs: DiagnosisTab[] }) {
  const [active, setActive] = useState(tabs[0]?.key ?? "");

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const tabParam = params.get("tab");
    if (tabParam && tabs.some((t) => t.key === tabParam)) {
      setActive(tabParam);
    }
  }, [tabs]);

  const handleTabChange = (key: string) => {
    setActive(key);
    const params = new URLSearchParams(window.location.search);
    params.set("tab", key);
    window.history.replaceState(null, "", `${window.location.pathname}?${params.toString()}`);
  };

  const current = tabs.find((t) => t.key === active) ?? tabs[0];

  return (
    <div>
      {/* 유형 구분 버튼 — 프롬프트 페이지의 알약(pill) 버튼과 동일 스타일 */}
      <div className="mb-6 flex flex-wrap items-center gap-1.5">
        {tabs.map((t) => {
          const on = t.key === active;
          const Icon = TAB_ICONS[t.key];
          return (
            <button
              key={t.key}
              type="button"
              onClick={() => handleTabChange(t.key)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-4 py-1.5 text-[13px] font-medium transition ${
                on
                  ? "border-accent/30 bg-accent/15 text-accent"
                  : "border-transparent text-ink-600 hover:bg-ink-100"
              }`}
            >
              {Icon ? <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={2} /> : null}
              {t.label}
              {t.alert ? (
                <span className="rounded-md bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700">
                  ⚠
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      <div>{current?.content}</div>
    </div>
  );
}
