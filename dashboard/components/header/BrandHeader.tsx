import Link from "next/link";
import { Pill } from "@/components/primitives/Pill";
import { absoluteDate, absoluteTime, num, relativeTime } from "@/lib/format";
import { listBrands } from "@/lib/brands";
import { PrintButton, TodayLabel } from "@/components/print/PrintMeta";
import { SnapshotPicker } from "@/components/header/SnapshotPicker";
import { PlatformDropdown } from "@/components/header/PlatformDropdown";
import type { Snapshot } from "@/lib/report/history";
import type { AuditMetadata } from "@/types";

interface BrandHeaderProps {
  brand: string;
  brandName: string;
  totalRows: number;
  mtime: number;
  history?: Snapshot[];
  currentSnapshot?: string | null;
  auditMetadata?: AuditMetadata | null;
}

export async function BrandHeader({
  brand,
  brandName,
  totalRows,
  mtime,
  history = [],
  currentSnapshot = null,
  auditMetadata = null,
}: BrandHeaderProps) {
  const brands = await listBrands();
  const rawHref = currentSnapshot
    ? `/${brand}/raw?snapshot=${currentSnapshot}`
    : `/${brand}/raw`;

  // 정기 보고 컨텍스트 — 60개 시나리오 × 4회 같이 풀어 쓰기 위한 분해값
  const repeatCount =
    auditMetadata?.repeat_count ||
    (auditMetadata?.total_prompts && totalRows > 0
      ? Math.max(1, Math.round(totalRows / auditMetadata.total_prompts))
      : 1);
  const promptCount =
    auditMetadata?.total_prompts ||
    (totalRows > 0 ? Math.round(totalRows / repeatCount) : 0);

  // 회차 = history 길이 + 1 (현재 회차 포함). history 없으면 1회차.
  const runNumber = history.length + 1;
  // 직전 회차 — 현재 스냅샷 직전의 timestamp.
  const previousSnapshot = (() => {
    if (history.length === 0) return null;
    // currentSnapshot 이 있으면 그 직전, 없으면 가장 최신 직전(= history 마지막)
    if (currentSnapshot) {
      const idx = history.findIndex((s) => s.timestamp === currentSnapshot);
      return idx > 0 ? history[idx - 1] : null;
    }
    return history[history.length - 1] ?? null;
  })();

  return (
    <header className="border-b border-ink-200 bg-accent/15 backdrop-blur-md dark:border-ink-800 dark:bg-accent/15">
      <div className="mx-auto max-w-6xl px-6 py-6">
        <div className="flex items-center gap-3">
          <SnapshotPicker brand={brand} history={history} current={currentSnapshot} />
          <Pill tone="accent" size="xs">GEO 진단 리포트</Pill>
        </div>
        <div className="mt-2 flex items-center justify-between gap-4">
          <h1 className="text-3xl font-semibold tracking-tight text-ink-900 dark:text-ink-50">
            {brandName || brand}
          </h1>
          <div className="flex items-center gap-3">
            {brands.length > 1 ? (
              <nav className="no-print flex items-center gap-1.5 text-sm">
                {brands.map((b) => (
                  <Link
                    key={b}
                    href={`/${b}`}
                    className={`rounded-md px-2.5 py-1 transition ${b === brand
                        ? "bg-ink-900 text-white dark:bg-ink-100 dark:text-ink-900"
                        : "text-ink-600 hover:bg-ink-100 dark:text-ink-400 dark:hover:bg-ink-800"
                      }`}
                  >
                    {b}
                  </Link>
                ))}
              </nav>
            ) : null}
            <PrintButton brand={brand} brandName={brandName || brand} />
          </div>
        </div>
        <p className="mt-1 max-w-3xl text-sm leading-relaxed text-ink-700 dark:text-ink-200">
          구매 전 &quot;추천해줘&quot; 질문이 검색 엔진에서 ChatGPT · Perplexity · Claude로 옮겨가고 있습니다. 이 정기 리포트는 그 새 진열대에서 우리 브랜드가 어떻게 보이는지를 회차마다 추적합니다.
        </p>
        <div>
          <p className="mt-2 text-sm text-ink-500 dark:text-ink-400">
            잠재 고객이 AI에 묻는 시나리오{" "}
            <span className="tabular-nums font-medium text-ink-700 dark:text-ink-200">{num(promptCount)}</span>개를{" "}
            <span className="tabular-nums font-medium text-ink-700 dark:text-ink-200">{num(repeatCount)}</span>회씩 반복 ={" "}
            <span className="tabular-nums font-medium text-ink-700 dark:text-ink-200">{num(totalRows)}</span>회 AI 응답을 수집·검증한 결과입니다.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs">
            <DateBadge
              label={`${runNumber}회차 보고`}
              value={absoluteDate(mtime)}
              hint={mtime ? `${absoluteTime(mtime).split(" ")[1]} · ${relativeTime(mtime)}` : ""}
              tone="accent"
            />
            {previousSnapshot ? (
              <span className="inline-flex items-center gap-1.5">
                <span className="text-ink-500 dark:text-ink-400">직전 보고</span>
                <span className="font-medium tabular-nums text-ink-700 dark:text-ink-200">
                  {snapshotDate(previousSnapshot.timestamp)}
                </span>
              </span>
            ) : (
              <span className="text-ink-400 dark:text-ink-500">
                첫 회차 — 다음 회차부터 회차별 변화가 함께 표시됩니다
              </span>
            )}
            <TodayLabel />
          </div>
          <div className="no-print mt-3 flex flex-wrap items-center gap-2 text-[11px]">
            <Link
              href={`/${brand}/review`}
              className="inline-flex items-center gap-1 rounded-md border border-ink-200 px-2 py-0.5 font-medium text-ink-600 transition hover:bg-ink-100 dark:border-ink-700 dark:text-ink-300 dark:hover:bg-ink-800"
              title="모든 프롬프트와 응답을 사이드바로 빠르게 훑으며 분류 검증"
            >
              응답 검토
            </Link>
            <Link
              href={`/${brand}/method`}
              className="inline-flex items-center gap-1 rounded-md border border-ink-200 px-2 py-0.5 font-medium text-ink-600 transition hover:bg-ink-100 dark:border-ink-700 dark:text-ink-300 dark:hover:bg-ink-800"
              title="사용 중인 분류기 모델·시스템 프롬프트·알려진 편향 공개"
            >
              분석 방법
            </Link>
            <Link
              href={`/${brand}/run`}
              className="inline-flex items-center gap-1 rounded-md border border-ink-200 px-2 py-0.5 font-medium text-ink-600 transition hover:bg-ink-100 dark:border-ink-700 dark:text-ink-300 dark:hover:bg-ink-800"
              title="N건 제한으로 감사를 재실행 — 비용 cap 자동 적용 (운영 도구)"
            >
              감사 재실행
            </Link>
            <a
              href={rawHref}
              className="inline-flex items-center gap-1 rounded-md border border-ink-200 px-2 py-0.5 font-medium text-ink-600 transition hover:bg-ink-100 dark:border-ink-700 dark:text-ink-300 dark:hover:bg-ink-800"
              title="raw_responses.jsonl 다운로드 (외부 검증·재분析용)"
            >
              Raw JSONL ↓
            </a>
          </div>
        </div>
      </div>
    </header>
  );
}

// "YYYYMMDD-HHMMSS" → "YYYY.MM.DD"
function snapshotDate(ts: string): string {
  if (ts.length < 8) return ts;
  return `${ts.slice(0, 4)}.${ts.slice(4, 6)}.${ts.slice(6, 8)}`;
}

function DateBadge({
  label,
  value,
  hint,
  tone = "muted",
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: "muted" | "accent";
}) {
  const dot =
    tone === "accent" ? "bg-accent" : "bg-ink-400 dark:bg-ink-500";
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={`h-1.5 w-1.5 rounded-full ${dot}`} aria-hidden />
      <span className="text-ink-500 dark:text-ink-400">{label}</span>
      <span className="font-medium tabular-nums text-ink-900 dark:text-ink-50">
        {value}
      </span>
      {hint ? (
        <span className="text-ink-400 dark:text-ink-500 tabular-nums">· {hint}</span>
      ) : null}
    </span>
  );
}
