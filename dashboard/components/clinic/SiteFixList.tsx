"use client";

import { useMemo, useState } from "react";
import { Check, ChevronLeft } from "lucide-react";
import { Pill } from "@/components/primitives/Pill";
import { openVerifiedCount, renderVendorBrief, type SiteFix } from "@/lib/clinic/site-fixes";
import { UNVERIFIED_LABEL } from "@/lib/clinic/site-fix-copy";

export interface SiteFixAuditView {
  state: "ok" | "unknown" | "needs_check";
  checkedAt: string | null;
}

const PRIORITY_LABEL: Record<SiteFix["priority"], string> = {
  P0: "먼저 해 주세요",
  P1: "권장",
  P2: "여유 있을 때",
};

function day(value: string | null): string {
  if (!value) return "";
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : "";
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(area);
      return ok;
    } catch {
      return false;
    }
  }
}

function CopyBriefButton({ getText, disabled }: { getText: () => string; disabled: boolean }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  return (
    <button
      type="button"
      data-copy=""
      disabled={disabled}
      onClick={async () => {
        const ok = await copyText(getText());
        setState(ok ? "done" : "failed");
        window.setTimeout(() => setState("idle"), 2000);
      }}
      className="min-h-[40px] whitespace-nowrap rounded-lg bg-ink-900 px-3.5 text-[13px] font-semibold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-ink-50 dark:text-ink-900"
    >
      {state === "done" ? "복사했습니다" : state === "failed" ? "복사하지 못했습니다" : "요청서 복사"}
    </button>
  );
}

type WhoFilter = "all" | "vendor" | "self";

const WHO_FILTERS: Array<{ value: WhoFilter; label: string }> = [
  { value: "all", label: "전체" },
  { value: "vendor", label: "웹 업체" },
  { value: "self", label: "직접" },
];
const PRIORITIES: SiteFix["priority"][] = ["P0", "P1", "P2"];

function matchesWho(fix: SiteFix, filter: WhoFilter): boolean {
  return filter === "all" || (filter === "vendor") === fix.forVendor;
}

function FixDetail({
  fix,
  disabled,
  busy,
  error,
  note,
  onToggle,
  onBack,
  className,
}: {
  fix: SiteFix;
  disabled: boolean;
  busy: boolean;
  error: string | null;
  note: string | null;
  onToggle: (fix: SiteFix) => void;
  onBack: () => void;
  className: string;
}) {
  const done = fix.status === "done";
  // 보안 항목의 예시는 주소가 아니라 설정 이름이다.
  const examplesArePages = fix.examples.every((example) => /^https?:/i.test(example));
  const moreCount = fix.affectedCount - fix.examples.length;
  return (
    <section aria-label={fix.title} className={`min-w-0 flex-col overflow-hidden rounded-2xl border border-hairline bg-surface ${className}`}>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-6 sm:px-8 sm:py-8">
        <button type="button" onClick={onBack} className="mb-3 flex min-h-[40px] items-center gap-1 text-sm font-medium text-ink-700 lg:hidden dark:text-ink-200">
          <ChevronLeft className="h-4 w-4" />목록
        </button>
        <div className="flex flex-wrap items-center gap-2">
          <Pill size="md" tone={fix.priority === "P0" ? "warn" : "neutral"}>{PRIORITY_LABEL[fix.priority]}</Pill>
          <Pill size="md" tone="muted">{fix.forVendor ? "웹 업체에 요청" : "병원에서 직접"}</Pill>
          {fix.unverified ? <Pill size="md" tone="warn">{UNVERIFIED_LABEL}</Pill> : null}
          {done ? <Pill size="md" tone="win">완료</Pill> : null}
        </div>
        <h2 className="mt-3.5 break-keep text-2xl font-bold leading-snug tracking-tight text-ink-900 dark:text-ink-50">{fix.title}</h2>

        <h3 className="mt-8 text-[15px] font-bold text-ink-900 dark:text-ink-50">왜 필요한가요</h3>
        <p className="mt-2 break-keep text-[16px] leading-7 text-ink-700 dark:text-ink-200">{fix.why}</p>

        <h3 className="mt-7 text-[15px] font-bold text-ink-900 dark:text-ink-50">무엇을 하면 되나요</h3>
        <p className="mt-2 break-keep text-[16px] leading-7 text-ink-900 dark:text-ink-50">{fix.how}</p>
        {fix.unverified ? (
          <p className="mt-2 break-keep text-[15px] leading-7 text-ink-700 dark:text-ink-200">현재 상태를 아직 확인하지 못했습니다. 직접 살펴보고 필요한 경우에만 고쳐 주세요.</p>
        ) : null}

        {fix.examples.length > 0 ? (
          <>
            <h3 className="mt-7 text-[15px] font-bold text-ink-900 dark:text-ink-50">{examplesArePages ? "해당 페이지" : "해당 항목"}</h3>
            <ul className="mt-2 space-y-1 text-[15px] leading-7 text-ink-700 dark:text-ink-200">
              {fix.examples.map((example) => <li key={example} className="break-all">{example}</li>)}
              {moreCount > 0 ? <li>외 {moreCount}{examplesArePages ? "곳" : "개"}</li> : null}
            </ul>
          </>
        ) : null}
      </div>

      <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-hairline px-5 py-3.5 sm:px-8">
        <div className="min-w-0 flex-[1_1_240px] break-keep text-[13px] leading-relaxed">
          {error ? <p role="alert" className="font-medium text-rose-700 dark:text-rose-300">{error}</p> : null}
          {note ? <p className="text-ink-600 dark:text-ink-300">{note}</p> : null}
          {!error && !note ? <p className="text-ink-600 dark:text-ink-300">고친다고 해서 AI 답변 결과가 달라진다고 단정할 수는 없습니다.</p> : null}
        </div>
        {fix.autoClosed ? (
          <p className="text-[14px] font-medium text-teal-700 dark:text-teal-400">이번 점검에서 보이지 않아 완료로 처리했습니다.</p>
        ) : (
          <button
            type="button"
            disabled={disabled || busy}
            onClick={() => onToggle(fix)}
            className={`min-h-[44px] whitespace-nowrap rounded-lg px-5 text-[15px] font-semibold transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 ${done ? "bg-ink-100 text-ink-800 dark:bg-ink-800 dark:text-ink-100" : "bg-teal-700 text-white"}`}
          >
            {done ? "완료 취소" : "완료했어요"}
          </button>
        )}
      </footer>
    </section>
  );
}

export function SiteFixList({
  brand,
  clinicName,
  siteUrl,
  initialFixes,
  audit,
  readOnly,
  persistenceAvailable,
  mapStatus = null,
}: {
  brand: string;
  clinicName: string;
  siteUrl: string;
  initialFixes: SiteFix[];
  audit: SiteFixAuditView;
  readOnly: boolean;
  persistenceAvailable: boolean;
  /** 지도 점검 상태 한 줄(확인한 플랫폼이 있을 때만 값이 있다) */
  mapStatus?: string | null;
}) {
  const [fixes, setFixes] = useState(initialFixes);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [filter, setFilter] = useState<WhoFilter>("all");
  const firstOpen = (list: SiteFix[]) =>
    PRIORITIES.flatMap((priority) => list.filter((f) => f.priority === priority)).find((f) => f.status === "open") ?? list[0] ?? null;
  const [selectedKey, setSelectedKey] = useState<string | null>(firstOpen(initialFixes)?.issueKey ?? null);
  // 휴대폰 폭에서는 목록과 상세를 한 번에 하나만 보여 준다.
  const [showDetail, setShowDetail] = useState(false);
  const checked = audit.state === "ok";
  const disabled = readOnly || !persistenceAvailable;

  async function toggle(fix: SiteFix) {
    const next = fix.status === "done" ? "open" : "done";
    setBusyKey(fix.issueKey);
    setErrors((prev) => ({ ...prev, [fix.issueKey]: "" }));
    try {
      const res = await fetch(`/api/brands/${encodeURIComponent(brand)}/site-fixes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ issueKey: fix.issueKey, status: next }),
      });
      if (res.ok) {
        setFixes((prev) => prev.map((f) => (f.issueKey === fix.issueKey ? { ...f, status: next } : f)));
      } else {
        setErrors((prev) => ({ ...prev, [fix.issueKey]: "저장하지 못했습니다. 잠시 뒤 다시 눌러 주세요." }));
      }
    } catch {
      setErrors((prev) => ({ ...prev, [fix.issueKey]: "저장하지 못했습니다. 연결을 확인해 주세요." }));
    } finally {
      setBusyKey(null);
    }
  }

  const open = fixes.filter((f) => f.status === "open");
  const vendorOpen = open.filter((f) => f.forVendor);
  // 홈과 같은 집계: 진단이 근거를 가진 열린 항목만 센다. "직접 확인 필요" 항목은 따로 알린다.
  const openCountForHeader = openVerifiedCount(fixes);
  const unverifiedOpen = open.length - openCountForHeader;
  const brief = useMemo(
    () => renderVendorBrief(fixes, clinicName, { siteUrl, checkedAt: audit.checkedAt }),
    [fixes, clinicName, siteUrl, audit.checkedAt],
  );
  const selected = fixes.find((f) => f.issueKey === selectedKey) ?? firstOpen(fixes);
  const visible = fixes.filter((f) => matchesWho(f, filter));
  const note = readOnly
    ? "운영자 미리보기에서는 완료 표시를 바꿀 수 없습니다."
    : !persistenceAvailable
      ? "지금은 완료 표시를 저장할 수 없습니다."
      : null;

  const auditWarning = checked ? null : (
    <div role="status" className="shrink-0 rounded-2xl border border-amber-200 bg-amber-50 px-5 py-3.5 text-[14px] text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
      <p className="break-keep">
        <b className="mr-2">확인 못 함</b>
        홈페이지를 이번에는 확인하지 못했습니다. 아래 목록은 이전 결과이거나 직접 확인이 필요한 항목이며, 이 목록이 전부라는 뜻은 아닙니다.
        {day(audit.checkedAt) ? ` (마지막 시도 ${day(audit.checkedAt)})` : ""}
      </p>
    </div>
  );

  const mapLine = mapStatus ? (
    <p data-map-status="" className="shrink-0 break-keep px-1 text-[13px] text-ink-600 dark:text-ink-300">{mapStatus}</p>
  ) : null;

  if (!selected) {
    return (
      <div className="space-y-3">
        {auditWarning}
        {mapLine}
        {checked ? <section className="rounded-2xl border border-hairline bg-surface p-5 text-[15px] text-ink-600 dark:text-ink-300">이번 점검에서 고칠 항목을 찾지 못했습니다.</section> : null}
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-3 pb-6 lg:-mb-12 lg:h-[calc(100vh-108px)] lg:min-h-[600px] lg:pb-0">
      {auditWarning}
      {mapLine}
      <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-[340px_minmax(0,1fr)]">
        <section aria-label="수정 항목" className={`min-w-0 flex-col overflow-hidden rounded-2xl border border-hairline bg-surface lg:flex ${showDetail ? "hidden" : "flex"}`}>
          <div className="shrink-0 border-b border-hairline p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-[17px] font-semibold text-ink-900 dark:text-ink-50">
                수정 항목 <span className="font-medium tabular-nums text-ink-600 dark:text-ink-300">{openCountForHeader}건</span>
                {unverifiedOpen > 0 ? <span className="ml-1.5 text-[13px] font-normal text-ink-500 dark:text-ink-400">+ 직접 확인 {unverifiedOpen}건</span> : null}
              </h2>
              <CopyBriefButton getText={() => brief} disabled={vendorOpen.length === 0} />
            </div>
            <div className="mt-3 flex gap-1.5">
              {WHO_FILTERS.map(({ value, label }) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={filter === value}
                  onClick={() => setFilter(value)}
                  className={`min-h-[36px] whitespace-nowrap rounded-lg px-2.5 text-[13px] font-medium transition-colors ${filter === value ? "bg-ink-900 text-white dark:bg-ink-50 dark:text-ink-900" : "bg-ink-100 text-ink-700 hover:bg-ink-200 dark:bg-ink-800 dark:text-ink-200"}`}
                >
                  {label} <span className="tabular-nums">{open.filter((f) => matchesWho(f, value)).length}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-2">
            {PRIORITIES.map((priority) => {
              const rows = visible.filter((f) => f.priority === priority);
              if (rows.length === 0) return null;
              return (
                <div key={priority}>
                  <h3 className="px-2.5 pb-1 pt-1.5 text-[13px] font-semibold text-ink-600 dark:text-ink-300">{PRIORITY_LABEL[priority]}</h3>
                  <ul className="space-y-0.5">
                    {rows.map((fix) => {
                      const active = fix.issueKey === selected.issueKey;
                      const done = fix.status === "done";
                      return (
                        <li key={fix.issueKey}>
                          <button
                            type="button"
                            aria-current={active}
                            onClick={() => { setSelectedKey(fix.issueKey); setShowDetail(true); }}
                            className={`flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2.5 text-left transition-colors ${active ? "bg-accent-soft/60 dark:bg-accent/15" : "hover:bg-ink-50 dark:hover:bg-ink-800"}`}
                          >
                            <span className={`mt-0.5 flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full ${done ? "bg-teal-500 text-white" : "border-2 border-ink-300 dark:border-ink-600"}`}>
                              {done ? <Check className="h-3 w-3" strokeWidth={3} /> : null}
                            </span>
                            <span className="min-w-0">
                              <span className={`break-keep text-[15px] font-medium leading-snug ${done ? "text-ink-500 line-through" : "text-ink-900 dark:text-ink-50"}`}>{fix.title}</span>
                              {fix.unverified ? <span className="mt-1 block"><Pill size="xs" tone="warn">{UNVERIFIED_LABEL}</Pill></span> : null}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}
          </div>
        </section>

        <FixDetail
          fix={selected}
          disabled={disabled}
          busy={busyKey === selected.issueKey}
          error={errors[selected.issueKey] || null}
          note={note}
          onToggle={toggle}
          onBack={() => setShowDetail(false)}
          className={`lg:flex ${showDetail ? "flex" : "hidden"}`}
        />
      </div>
    </div>
  );
}
