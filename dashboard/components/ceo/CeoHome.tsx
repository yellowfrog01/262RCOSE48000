import {
  FileText,
  Hammer,
  LineChart,
  Link2,
  Quote,
  Sparkles,
} from "lucide-react";
import Link from "next/link";
import { CeoStoryBoard } from "@/components/ceo/CeoStoryBoard";
import { AiTrafficSection } from "@/components/ceo/AiTrafficSection";
import { WORK_LOG_KINDS, type WorkLogEntry } from "@/lib/ops/work-logs";
import type { CeoHomeData } from "@/lib/ceo-home";
import { CEO_METRICS } from "@/lib/ceo-home/contracts";

/** 유형별 추적 질문 도넛 — 운영자 개요의 수집 현황 도넛과 동일 문법(색 = 타일 색). */
function PromptDonut({
  segments,
  total,
}: {
  segments: Array<{ code: string; count: number }>;
  total: number;
}) {
  const R = 38;
  const C = 2 * Math.PI * R;
  let offset = C / 4; // 12시 방향 시작
  const colorOf = (code: string) =>
    CEO_METRICS.find((metric) => metric.code === code)?.color ?? "#94a3b8";
  return (
    <div className="relative h-[72px] w-[72px] shrink-0">
      <svg className="h-full w-full" viewBox="0 0 100 100">
        <circle cx="50" cy="50" r={R} fill="transparent" strokeWidth="13" className="stroke-ink-100 dark:stroke-ink-800" />
        {segments.map((segment) => {
          if (segment.count <= 0 || total <= 0) return null;
          const length = (segment.count / total) * C;
          const el = (
            <circle
              key={segment.code}
              cx="50"
              cy="50"
              r={R}
              fill="transparent"
              strokeWidth="13"
              stroke={colorOf(segment.code)}
              strokeDasharray={`${length} ${C - length}`}
              strokeDashoffset={offset}
            />
          );
          offset -= length;
          return el;
        })}
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className="text-sm font-bold tabular-nums leading-none text-ink-900 dark:text-ink-50">
          {total}
        </span>
        <span className="mt-0.5 text-[8px] text-ink-400">질문</span>
      </div>
    </div>
  );
}

function kindLabel(kind: WorkLogEntry["kind"]): string {
  return WORK_LOG_KINDS.find((row) => row.value === kind)?.label ?? "기타";
}

function formatDay(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

export function CeoHome({ brand, data }: { brand: string; data: CeoHomeData }) {
  const hasWork = data.contents.length > 0 || data.workLogs.length > 0;
  return (
    <div className="space-y-8 pb-10">
      <header className="-mb-3 flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="mb-1.5 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-accent">
            <LineChart className="h-3.5 w-3.5" /> AI 검색 성과 보고
          </div>
          <h2 className="text-2xl font-semibold tracking-tight text-ink-900 dark:text-ink-50">
            {data.brandName}
          </h2>
          <p className="mt-1 text-sm text-ink-500">
            {data.auditLabel}
            {data.scaleLine ? ` · ${data.scaleLine}` : ""}
          </p>
        </div>
        <div className="grid w-full grid-cols-1 items-center gap-3 rounded-2xl border border-hairline bg-surface px-4 py-3 sm:grid-cols-[1fr_auto_1fr] sm:gap-4 lg:w-[calc(50%-6px)]">
          <div className="flex items-center gap-3">
            <PromptDonut
              segments={data.publishing.promptsByCategory}
              total={data.publishing.promptCount}
            />
            <div>
              <div className="text-[10px] text-ink-400">추적 질문</div>
              <div className="mt-1 grid grid-cols-2 gap-x-3 gap-y-1">
                {data.publishing.promptsByCategory.map((segment) => {
                  const metric = CEO_METRICS.find((m) => m.code === segment.code);
                  const SHORT: Record<string, string> = {
                    NEUTRAL: "추천",
                    BRAND_ONLY: "평판",
                    COMP_ONLY: "경쟁 방어",
                    H2H: "직접 비교",
                  };
                  return (
                    <span key={segment.code} className="flex items-center gap-1 text-[10px] text-ink-500">
                      <span className="h-1.5 w-1.5 rounded-full" style={{ background: metric?.color }} />
                      {SHORT[segment.code] ?? segment.code}
                      <span className="ml-auto font-semibold tabular-nums text-ink-700 dark:text-ink-200">
                        {segment.count}
                      </span>
                    </span>
                  );
                })}
              </div>
            </div>
          </div>
          <div className="h-px w-full bg-hairline sm:h-12 sm:w-px" />
          <div className="min-w-0">
            <div className="text-[10px] text-ink-400">콘텐츠 발행</div>
            {!data.publishing.hasPublications ? (
              <p className="mt-1.5 text-[11px] leading-relaxed text-ink-500">
                첫 발행 준비 중입니다 — 발행이 시작되면 월별 건수가 표시됩니다.
              </p>
            ) : (
            <div className="mt-1.5 grid grid-cols-6">
              {data.publishing.months.map((month) => {
                const isCurrent = month.label === `${new Date().getMonth() + 1}월`;
                return (
                  <div key={month.label} className="text-center">
                    <div
                      className={`text-lg font-bold tabular-nums leading-none ${
                        isCurrent
                          ? "text-accent"
                          : month.count > 0
                            ? "text-ink-700 dark:text-ink-200"
                            : "text-ink-300"
                      }`}
                    >
                      {month.count}
                    </div>
                    <div className="mt-1 text-[10px] text-ink-400">{month.label}</div>
                  </div>
                );
              })}
            </div>
            )}
          </div>
        </div>
      </header>

      <CeoStoryBoard tiles={data.tiles} points={data.points} panels={data.panels} />

      {/* 이번 회차의 작업과 효과 + 인용 자세히 — 당분간 비노출
      <section>
        <h3 className="mb-3 text-sm font-semibold text-ink-900 dark:text-ink-50">
          이번 회차의 작업과 효과
        </h3>
        {!hasWork ? (
          <div className="rounded-2xl border border-dashed border-ink-200 bg-ink-50/50 px-5 py-4 text-[12px] leading-relaxed text-ink-500 dark:border-ink-700 dark:bg-ink-900/40">
            {data.nextContentTitle
              ? `콘텐츠 준비 중 — 다음 발행 예정: 『${data.nextContentTitle}』. 발행되면 타겟 질문의 변화가 이 자리에 자동으로 기록됩니다.`
              : "진단 결과를 바탕으로 콘텐츠 계획을 준비하고 있습니다. 발행이 시작되면 작업 내역과 효과가 이 자리에 기록됩니다."}
          </div>
        ) : null}
        {hasWork ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            {data.contents.map((content) => (
              <div
                key={content.id}
                className="rounded-2xl border border-hairline bg-surface px-4 py-3.5"
              >
                <div className="flex items-start gap-2">
                  <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
                    <FileText className="h-3.5 w-3.5" />
                  </span>
                  <div className="min-w-0">
                    <div className="truncate text-[13px] font-semibold text-ink-800 dark:text-ink-100">
                      {content.title}
                    </div>
                    {content.targetQuestions.length > 0 ? (
                      <p className="mt-0.5 line-clamp-1 text-[11px] text-ink-500">
                        답하려는 질문: {content.targetQuestions.join(" · ")}
                      </p>
                    ) : null}
                  </div>
                </div>
                {content.badges.length > 0 ? (
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {content.badges.map((badge) => (
                      <span
                        key={badge}
                        className="inline-flex items-center gap-1 rounded-full bg-teal-50 px-2 py-0.5 text-[10px] font-semibold text-teal-700"
                      >
                        <Sparkles className="h-3 w-3" /> {badge}
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="mt-2.5 text-[10px] text-ink-400">
                    발행 후 다음 진단부터 효과를 추적합니다.
                  </p>
                )}
                {content.publishedUrl ? (
                  <a
                    href={content.publishedUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-2 inline-flex items-center gap-1 text-[11px] font-semibold text-accent hover:underline"
                  >
                    <Link2 className="h-3 w-3" /> 발행된 글 보기
                  </a>
                ) : null}
              </div>
            ))}
          </div>
          {data.workLogs.length > 0 ? (
            <ul className="mt-3 space-y-1.5">
              {data.workLogs.map((log) => (
                <li
                  key={log.id}
                  className="flex flex-wrap items-center gap-2 rounded-xl bg-ink-50/70 px-3.5 py-2.5 text-xs text-ink-700 dark:bg-ink-800/40 dark:text-ink-200"
                >
                  <Hammer className="h-3.5 w-3.5 text-ink-400" />
                  <span className="rounded-md bg-white px-1.5 py-0.5 text-[10px] font-semibold text-ink-600 dark:bg-ink-900">
                    {kindLabel(log.kind)}
                  </span>
                  <span className="font-medium">{log.title}</span>
                  {log.detail ? (
                    <span className="hidden text-ink-500 sm:inline">— {log.detail}</span>
                  ) : null}
                  {log.link_url ? (
                    <a
                      href={log.link_url}
                      target="_blank"
                      rel="noreferrer"
                      className="font-semibold text-accent hover:underline"
                    >
                      보기
                    </a>
                  ) : null}
                  <span className="ml-auto tabular-nums text-[10px] text-ink-400">
                    {formatDay(log.happened_on)}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </>
        ) : null}
        {data.citations ? (
          <Link
            href={`/${brand}/sources`}
            className="mt-3 flex items-center gap-2 rounded-xl bg-ink-50/70 px-3.5 py-2.5 text-[11px] text-ink-600 transition hover:bg-ink-100 dark:bg-ink-800/40 dark:text-ink-300"
          >
            <Quote className="h-3 w-3 shrink-0 text-ink-400" />
            <span className="min-w-0 flex-1 truncate">
              {data.citations.interpretation}
            </span>
            <span className="shrink-0 tabular-nums text-[10px] text-ink-400">
              인용 {data.citations.total.toLocaleString("ko-KR")}건 기준
            </span>
            <span className="shrink-0 font-semibold text-accent">자세히 →</span>
          </Link>
        ) : null}
      </section>
      */}

      <AiTrafficSection
        traffic={data.aiTraffic}
        publishedUrls={data.contents
          .map((content) => content.publishedUrl)
          .filter((url): url is string => Boolean(url))}
      />
    </div>
  );
}
