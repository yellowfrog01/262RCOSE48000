"use client";

import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown, MonitorCheck, Rss, Sparkles, type LucideIcon } from "lucide-react";
import { Card } from "@/components/primitives/Card";
import { Donut } from "@/components/primitives/Donut";
import { Pill } from "@/components/primitives/Pill";
import { Section } from "@/components/primitives/Section";
import { DataSlotPlaceholder } from "@/components/primitives/DataSlotPlaceholder";
import {
  LEVEL_LABELS,
  type AuditExecutionMetadata,
  type AuditFinding,
  type AuditIssue,
  type BlogAuditReport,
  type CategoryScore,
  type GeoVisibilityScore,
  type LevelCounts,
  type Priority,
  type TechAuditReport,
  type VerdictLevel,
} from "@/lib/site-audit/contracts";

interface SiteAuditViewProps {
  tech: TechAuditReport | null;
  blog: BlogAuditReport | null;
}

const TABS: Array<{ key: "tech" | "blog"; label: string; icon: LucideIcon }> = [
  { key: "tech", label: "페이지 진단", icon: MonitorCheck },
  { key: "blog", label: "블로그 진단", icon: Rss },
];

export function SiteAuditView({ tech, blog }: SiteAuditViewProps) {
  const [active, setActive] = useState<"tech" | "blog">("tech");

  useEffect(() => {
    const tab = new URLSearchParams(window.location.search).get("tab");
    if (tab === "tech" || tab === "blog") setActive(tab);
  }, []);

  const handleTabChange = (key: "tech" | "blog") => {
    setActive(key);
    const params = new URLSearchParams(window.location.search);
    params.set("tab", key);
    window.history.replaceState(null, "", `${window.location.pathname}?${params.toString()}`);
  };

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center gap-1.5">
        {TABS.map((tab) => {
          const on = tab.key === active;
          const Icon = tab.icon;
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => handleTabChange(tab.key)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-4 py-1.5 text-[13px] font-medium transition ${
                on
                  ? "border-accent/30 bg-accent/15 text-accent"
                  : "border-transparent text-ink-600 hover:bg-ink-100"
              }`}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
              {tab.label}
            </button>
          );
        })}
      </div>
      {active === "tech" ? <TechPanel report={tech} /> : <BlogPanel report={blog} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 공통 표시 유틸

const LEVEL_TONES: Record<VerdictLevel, "win" | "warn" | "danger" | "muted"> = {
  ok: "win",
  warning: "warn",
  problem: "danger",
  error: "muted",
  na: "muted",
};

function LevelPill({ level }: { level: VerdictLevel }) {
  return (
    <Pill tone={LEVEL_TONES[level]} size="xs">
      {LEVEL_LABELS[level]}
    </Pill>
  );
}

function scoreColor(score: number | null): string {
  if (score === null) return "#a1a1aa";
  if (score >= 80) return "#14b8a6";
  if (score >= 50) return "#f59e0b";
  return "#f43f5e";
}

function scoreText(score: number | null): string {
  return score === null ? "—" : String(score);
}

function CountPills({ counts }: { counts: LevelCounts }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Pill tone="win" size="xs">OK {counts.ok}</Pill>
      <Pill tone="warn" size="xs">경고 {counts.warning}</Pill>
      <Pill tone="danger" size="xs">문제 {counts.problem}</Pill>
      {counts.error > 0 ? <Pill tone="muted" size="xs">측정실패 {counts.error}</Pill> : null}
      {counts.na > 0 ? <Pill tone="muted" size="xs">해당없음 {counts.na}</Pill> : null}
    </div>
  );
}

function ScoreHeader({
  score,
  counts,
  title,
  metaRows,
}: {
  score: number | null;
  counts: LevelCounts;
  title: string;
  metaRows: Array<[string, ReactNode]>;
}) {
  return (
    <Card padding="lg" className="flex flex-wrap items-center gap-8">
      <div className="relative flex items-center justify-center">
        <Donut value={score ?? 0} size={112} stroke={9} color={scoreColor(score)} />
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <span className="text-stat font-bold tabular-nums text-ink-900 dark:text-ink-50">
            {scoreText(score)}
          </span>
          <span className="text-[10px] font-medium text-ink-400">/ 100</span>
        </div>
      </div>
      <div className="min-w-0 flex-1">
        <h3 className="text-base font-semibold text-ink-900 dark:text-ink-50">{title}</h3>
        <div className="mt-2.5">
          <CountPills counts={counts} />
        </div>
        <dl className="mt-3 grid gap-x-6 gap-y-1 text-[12px] sm:grid-cols-2">
          {metaRows.map(([label, value]) => (
            <div key={label} className="flex min-w-0 gap-2">
              <dt className="shrink-0 text-ink-400">{label}</dt>
              <dd className="truncate text-ink-700 dark:text-ink-300">{value}</dd>
            </div>
          ))}
        </dl>
      </div>
    </Card>
  );
}

const CATEGORY_BLURBS: Record<string, string> = {
  security: "브라우저·검색엔진에 대한 일반 웹 보안 위생 — AI 인용 여부와는 별개입니다",
  crawlability: "검색엔진·AI 크롤러가 사이트를 발견하고 접근하는 능력",
  page: "각 페이지를 AI·검색엔진이 정확히 해석할 수 있는지",
  other: "그 외 항목",
};

function CategoryCards({ categories }: { categories: CategoryScore[] }) {
  if (!categories.length) return null;
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {categories.map((cat) => (
        <Card key={cat.key} padding="md">
          <div className="flex items-center justify-between gap-3">
            <h4 className="text-sm font-semibold text-ink-900 dark:text-ink-50">{cat.label}</h4>
            <span
              className="text-lg font-bold tabular-nums"
              style={{ color: scoreColor(cat.score) }}
            >
              {scoreText(cat.score)}
              <span className="ml-0.5 text-[11px] font-medium text-ink-400">점</span>
            </span>
          </div>
          {CATEGORY_BLURBS[cat.key] ? (
            <p className="mt-0.5 text-[11px] leading-relaxed text-ink-400">
              {CATEGORY_BLURBS[cat.key]}
            </p>
          ) : null}
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800">
            <div
              className="h-full rounded-full"
              style={{
                width: `${cat.score ?? 0}%`,
                backgroundColor: scoreColor(cat.score),
              }}
            />
          </div>
          <div className="mt-3">
            <CountPills counts={cat.counts} />
          </div>
        </Card>
      ))}
    </div>
  );
}

function GeoHeroCard({ geo, headline }: { geo: GeoVisibilityScore; headline: string }) {
  return (
    <Card padding="lg" className="border border-accent/20 bg-accent/[0.04]">
      <div className="flex flex-wrap items-center gap-8">
        <div className="relative flex items-center justify-center">
          <Donut value={geo.score ?? 0} size={112} stroke={9} color={scoreColor(geo.score)} />
          <div className="absolute inset-0 flex flex-col items-center justify-center">
            <span className="text-stat font-bold tabular-nums text-ink-900 dark:text-ink-50">
              {scoreText(geo.score)}
            </span>
            <span className="text-[10px] font-medium text-ink-400">/ 100</span>
          </div>
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-accent">
            <Sparkles className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
            <span className="text-[11px] font-semibold uppercase tracking-wide">
              AI 검색 가시성 (GEO)
            </span>
          </div>
          <p className="mt-1.5 text-[15px] font-semibold leading-snug text-ink-900 dark:text-ink-50">
            {headline}
          </p>
          <p className="mt-1 text-[12px] leading-relaxed text-ink-500 dark:text-ink-400">
            ChatGPT·Perplexity 같은 AI 검색엔진이 이 사이트를 발견하고, 내용을 정확히 이해해서
            답변에 인용할 수 있는지만 따로 계산한 점수입니다. 보안 헤더 같은 일반 웹 점검 항목은
            포함하지 않습니다.
          </p>
          <div className="mt-2.5">
            <CountPills counts={geo.counts} />
          </div>
        </div>
      </div>
    </Card>
  );
}

const PRIORITY_META: Record<Priority, { label: string; caption: string; badge: string }> = {
  P0: {
    label: "P0 · 즉시 조치",
    caption: "AI·검색엔진 수집을 직접 막는 항목",
    badge: "bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300",
  },
  P1: {
    label: "P1 · 중요",
    caption: "AI 검색 노출·신뢰에 영향이 큰 문제",
    badge: "bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300",
  },
  P2: {
    label: "P2 · 개선 권장",
    caption: "완성도를 높이는 개선 항목",
    badge: "bg-sky-100 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300",
  },
};

function IssueList({ issues }: { issues: AuditIssue[] }) {
  if (!issues.length) {
    return (
      <Card className="text-sm text-ink-500 dark:text-ink-400">
        개선이 필요한 항목이 없습니다. 모든 점검 항목이 정상입니다.
      </Card>
    );
  }
  const priorities: Priority[] = ["P0", "P1", "P2"];
  return (
    <div className="space-y-6">
      {priorities.map((priority) => {
        const selected = issues.filter((issue) => issue.priority === priority);
        if (!selected.length) return null;
        const meta = PRIORITY_META[priority];
        return (
          <div key={priority}>
            <div className="mb-2.5 flex items-baseline gap-2.5">
              <span
                className={`rounded-full px-2.5 py-1 text-[10px] font-semibold ${meta.badge}`}
              >
                {meta.label}
              </span>
              <span className="text-[12px] text-ink-400">{meta.caption}</span>
            </div>
            <div className="grid gap-3 lg:grid-cols-2">
              {selected.map((issue) => (
                <Card key={`${issue.id}:${issue.level}`} padding="md">
                  <div className="flex items-start justify-between gap-3">
                    <h4 className="text-sm font-semibold text-ink-900 dark:text-ink-50">
                      {issue.title}
                    </h4>
                    <LevelPill level={issue.level} />
                  </div>
                  {issue.geoImpact ? (
                    <span className="mt-1.5 inline-flex items-center gap-1 rounded-full bg-accent/10 px-2 py-0.5 text-[10px] font-medium text-accent">
                      <Sparkles className="h-2.5 w-2.5 shrink-0" strokeWidth={2.5} />
                      AI 검색 영향
                    </span>
                  ) : null}
                  <p className="mt-1.5 text-[12px] text-ink-500 dark:text-ink-400">
                    근거: {issue.evidence}
                  </p>
                  <div className="mt-3 rounded-xl bg-ink-50/80 px-3.5 py-2.5 text-[12px] leading-relaxed text-ink-700 dark:bg-ink-900/30 dark:text-ink-300">
                    <span className="font-semibold text-ink-900 dark:text-ink-100">권장 조치</span>{" "}
                    {issue.action}
                  </div>
                  {issue.targets.length ? (
                    <p className="mt-2 truncate text-[11px] text-ink-400" title={issue.targets.join(", ")}>
                      대상 {issue.targets.length}개 페이지 · {issue.targets.join(", ")}
                    </p>
                  ) : null}
                </Card>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function MeasurementFailures({ failures }: { failures: AuditFinding[] }) {
  if (!failures.length) return null;
  return (
    <Card padding="md" className="border border-dashed border-hairline">
      <h4 className="text-sm font-semibold text-ink-900 dark:text-ink-50">측정 실패 항목</h4>
      <p className="mt-1 text-[12px] text-ink-500 dark:text-ink-400">
        수집 단계 오류로 판정하지 못한 항목입니다. 사이트 문제와는 구분되며, 다음 진단에서 재측정됩니다.
      </p>
      <ul className="mt-3 space-y-1.5 text-[12px] text-ink-600 dark:text-ink-300">
        {failures.map((row) => (
          <li key={`${row.id}:${row.evidence}`} className="flex min-w-0 items-baseline gap-2">
            <span className="shrink-0 font-medium">{row.title}</span>
            <span className="truncate text-ink-400">{row.evidence}</span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function FindingRow({ finding }: { finding: AuditFinding }) {
  return (
    <li className="flex min-w-0 items-baseline gap-2.5 py-1.5">
      <span className="w-14 shrink-0">
        <LevelPill level={finding.level} />
      </span>
      <span className="shrink-0 text-[12px] font-medium text-ink-800 dark:text-ink-200">
        {finding.title}
      </span>
      <span className="truncate text-[12px] text-ink-400" title={finding.evidence}>
        {finding.evidence}
      </span>
    </li>
  );
}

function Disclosure({ summary, children }: { summary: ReactNode; children: ReactNode }) {
  return (
    <details className="group rounded-2xl bg-white p-0 dark:bg-zinc-800">
      <summary className="flex cursor-pointer list-none items-center gap-3 rounded-2xl px-5 py-4 [&::-webkit-details-marker]:hidden">
        {summary}
        <ChevronDown className="ml-auto h-4 w-4 shrink-0 text-ink-400 transition group-open:rotate-180" strokeWidth={2} />
      </summary>
      <div className="border-t border-hairline px-5 py-3">{children}</div>
    </details>
  );
}

function ExecutionStrip({
  execution,
  includeExtractor = false,
}: {
  execution: AuditExecutionMetadata;
  includeExtractor?: boolean;
}) {
  const runtime = execution.javascriptRendering
    ? "브라우저 렌더링 포함"
    : "정적 수집 · JS 렌더링 미포함";
  return (
    <Card padding="sm" className="border border-hairline">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[11px] text-ink-500 dark:text-ink-400">
        <span title={execution.runId ?? undefined}>
          <span className="font-medium text-ink-700 dark:text-ink-300">실행 ID</span>{" "}
          {execution.runId ?? "미기록(구형 진단)"}
        </span>
        {execution.asOf ? (
          <span title={execution.asOf}>
            <span className="font-medium text-ink-700 dark:text-ink-300">기준 시각</span>{" "}
            {execution.asOf}
          </span>
        ) : null}
        <span>
          <span className="font-medium text-ink-700 dark:text-ink-300">수집 계약</span>{" "}
          {execution.protocolVersion}
        </span>
        {execution.collectionMode ? (
          <span>
            <span className="font-medium text-ink-700 dark:text-ink-300">수집 모드</span>{" "}
            {execution.collectionMode}
          </span>
        ) : null}
        {execution.collectorVersion ? (
          <span>
            <span className="font-medium text-ink-700 dark:text-ink-300">수집기</span>{" "}
            {execution.collectorVersion}
          </span>
        ) : null}
        {includeExtractor && (execution.extractorVersion || execution.extractorStrategy) ? (
          <span>
            <span className="font-medium text-ink-700 dark:text-ink-300">본문 추출</span>{" "}
            {execution.extractorVersion ?? execution.extractorStrategy}
          </span>
        ) : null}
        <span>{runtime}</span>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// 페이지(기술) 진단 패널

const PAGE_TYPE_LABELS: Record<string, string> = {
  main: "메인",
  pdp: "제품 상세",
  category: "카테고리",
  board: "게시판",
  content: "콘텐츠",
  policy: "정책",
  other: "기타",
};

function displayCount(value: number | null): string {
  return value === null ? "—" : value.toLocaleString("ko-KR");
}

function TechCoverageCard({ report }: { report: TechAuditReport }) {
  const coverage = report.coverage;
  const discoveryCaveat = coverage.sitemapDiscoveryTruncated
    ? ` 사이트맵 발견 단계가 ${
        coverage.sitemapDiscoveryMaxUrls !== null
          ? `${coverage.sitemapDiscoveryMaxUrls.toLocaleString("ko-KR")}개`
          : "설정"
      } 상한에서 중단되어, 발견 URL 목록 자체도 사이트 전체가 아닐 수 있습니다.`
    : "";
  const mode =
    coverage.mode === "representative"
      ? {
          label: "대표 표본 진단",
          tone: "accent" as const,
          description:
            "발견 URL을 분류한 뒤 페이지 유형별 대표 표본만 상세 점검했습니다. 사이트의 모든 하위 페이지를 상세 검사한 결과는 아닙니다.",
        }
      : coverage.mode === "capped_full"
        ? {
            label: "상한 기반 전체 진단",
            tone: "win" as const,
            description: coverage.truncated
              ? "점검 적격 URL을 설정 상한까지 상세 검사했습니다. 상한을 넘은 URL은 이번 회차 상세 점검에서 제외됐습니다."
              : "발견된 점검 적격 URL을 설정 상한 안에서 모두 상세 검사했습니다.",
          }
        : {
            label: "진단 범위 미기록",
            tone: "muted" as const,
            description:
              "구형 진단에는 표본·전체 모드가 기록되지 않았습니다. 표시된 상세 점검 페이지 수를 기준으로 보수적으로 해석하세요.",
          };
  const typeRows = Object.entries(coverage.countsByType).filter(
    ([, counts]) => counts.sampled > 0 || (counts.discovered ?? 0) > 0,
  );

  return (
    <Card padding="md" className="border border-hairline">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-sm font-semibold text-ink-900 dark:text-ink-50">진단 범위</h4>
            <Pill tone={mode.tone} size="xs">{mode.label}</Pill>
            {coverage.mode === "capped_full" && coverage.truncated ? (
              <Pill tone="warn" size="xs">상세 점검 상한 적용</Pill>
            ) : null}
            {coverage.sitemapDiscoveryTruncated ? (
              <Pill tone="warn" size="xs">URL 발견 상한 적용</Pill>
            ) : null}
          </div>
          <p className="mt-1.5 max-w-3xl text-[12px] leading-relaxed text-ink-500 dark:text-ink-400">
            {mode.description}{discoveryCaveat}
          </p>
        </div>
      </div>

      <dl className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {[
          ["발견 URL", displayCount(coverage.discoveredUrlCount)],
          ["점검 적격", displayCount(coverage.eligibleUrlCount)],
          ["상세 점검", displayCount(coverage.sampledPageCount)],
          ["robots 제외", displayCount(coverage.excludedByRobotsCount)],
        ].map(([label, value]) => (
          <div key={label} className="rounded-xl bg-ink-50/80 px-3 py-2.5 dark:bg-ink-900/30">
            <dt className="text-[10px] text-ink-400">{label}</dt>
            <dd className="mt-0.5 text-sm font-semibold tabular-nums text-ink-800 dark:text-ink-200">
              {value}
            </dd>
          </div>
        ))}
      </dl>

      {typeRows.length ? (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {typeRows.map(([type, counts]) => (
            <Pill key={type} tone="neutral" size="xs">
              {PAGE_TYPE_LABELS[type] ?? type} 상세 {counts.sampled}
              {counts.eligible !== null ? ` / 적격 ${counts.eligible}` : ""}
            </Pill>
          ))}
        </div>
      ) : null}
    </Card>
  );
}

function TechPanel({ report }: { report: TechAuditReport | null }) {
  if (!report) {
    return (
      <DataSlotPlaceholder
        title="페이지 진단"
        message="아직 페이지 진단이 실행되지 않았습니다. 진단이 완료되면 사이트의 보안·수집성·페이지 품질 점수와 개선 항목이 여기에 표시됩니다."
      />
    );
  }
  return (
    <div className="space-y-10">
      <Section id="tech-geo" title="AI 검색 가시성" caption="한눈에 보기 — 아래 상세 점수보다 이것부터 보세요">
        <GeoHeroCard geo={report.geo} headline={report.headline} />
      </Section>

      <Section
        id="tech-score"
        title="전체 기술 점수"
        caption="보안·크롤링·페이지 품질을 모두 합친 점수 — 위 GEO 점수보다 범위가 넓습니다 (OK 1점 · 경고 0.5점 · 문제 0점 환산)"
      >
        <div className="space-y-4">
          <TechCoverageCard report={report} />
          <ScoreHeader
            score={report.score}
            counts={report.counts}
            title="웹사이트 기술 인프라"
            metaRows={[
              ["대상", report.siteUrl || "—"],
              ["플랫폼", report.platform],
              ["진단일", report.generatedAt.slice(0, 10) || "—"],
              ["상세 점검", `${report.coverage.sampledPageCount}개 페이지`],
            ]}
          />
          <CategoryCards categories={report.categories} />
          <Disclosure
            summary={
              <span className="text-[12px] font-medium text-ink-400">진단 실행 정보 (참고용)</span>
            }
          >
            <ExecutionStrip execution={report.execution} />
            <p className="mt-2 text-[11px] text-ink-400">판정 계약 {report.schemaVersion} · {report.verdictVersion}</p>
          </Disclosure>
        </div>
      </Section>

      <Section
        id="tech-issues"
        title="개선 항목"
        caption="우선순위가 높은 항목부터 처리하세요 — 같은 항목은 페이지를 묶어 표시합니다"
      >
        <div className="space-y-4">
          <IssueList issues={report.issues} />
          <MeasurementFailures failures={report.measurementFailures} />
        </div>
      </Section>

      <Section
        id="tech-detail"
        title="항목별 상세"
        caption="사이트 공통 점검과 페이지별 점검 결과 전체"
      >
        <div className="space-y-3">
          <Disclosure
            summary={
              <>
                <span className="text-sm font-semibold text-ink-900 dark:text-ink-50">
                  사이트 공통 점검
                </span>
                <span className="text-[12px] text-ink-400">
                  보안 헤더 · robots · sitemap 등 {report.hostFindings.length}개 항목
                </span>
              </>
            }
          >
            <ul className="divide-y divide-hairline">
              {report.hostFindings.map((finding) => (
                <FindingRow key={finding.id} finding={finding} />
              ))}
            </ul>
          </Disclosure>

          {report.pages.map((page) => (
            <Disclosure
              key={page.url}
              summary={
                <>
                  <Pill tone="neutral" size="xs">
                    {PAGE_TYPE_LABELS[page.pageType] ?? page.pageType ?? "페이지"}
                  </Pill>
                  <span className="min-w-0 truncate text-[13px] font-medium text-ink-800 dark:text-ink-200">
                    {page.url}
                  </span>
                  <span className="hidden shrink-0 sm:block">
                    <CountPills counts={page.counts} />
                  </span>
                </>
              }
            >
              <ul className="divide-y divide-hairline">
                {page.findings.map((finding) => (
                  <FindingRow key={finding.id} finding={finding} />
                ))}
              </ul>
            </Disclosure>
          ))}
        </div>
      </Section>

      <p className="text-[11px] leading-relaxed text-ink-400">
        정적 수집 결과만 사용했으며 JS 렌더링과 Core Web Vitals는 포함하지 않습니다.
        {report.blogDetected ? ` 감지된 블로그: ${report.blogDetected} → 블로그 진단 대상.` : ""}
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 블로그 진단 패널

function BlogPanel({ report }: { report: BlogAuditReport | null }) {
  if (!report) {
    return (
      <DataSlotPlaceholder
        title="블로그 진단"
        message="아직 블로그 진단이 실행되지 않았습니다. 진단이 완료되면 발행 빈도·본문 품질·키워드 커버리지 점수와 개선 항목이 여기에 표시됩니다."
      />
    );
  }
  return (
    <div className="space-y-10">
      <Section
        id="blog-score"
        title="종합 점수"
        caption="발행 활동·콘텐츠 품질·구조 점검 기준 — OK 1점 · 경고 0.5점 · 문제 0점 환산"
      >
        <div className="space-y-4">
          <ScoreHeader
            score={report.score}
            counts={report.counts}
            title="블로그 콘텐츠 상태"
            metaRows={[
              ["블로그", report.blogUrl || "—"],
              ["플랫폼", report.platform],
              ["진단일", report.generatedAt.slice(0, 10) || "—"],
              ["수집한 글", `${report.postsCrawled}개`],
              ["판정 계약", `${report.schemaVersion} · ${report.verdictVersion}`],
            ]}
          />
          <ExecutionStrip execution={report.execution} includeExtractor />
          <CategoryCards categories={report.categories} />
        </div>
      </Section>

      <Section
        id="blog-issues"
        title="개선 항목"
        caption="우선순위가 높은 항목부터 처리하세요"
      >
        <div className="space-y-4">
          <IssueList issues={report.issues} />
          <MeasurementFailures failures={report.measurementFailures} />
        </div>
      </Section>

      <Section id="blog-detail" title="항목별 상세" caption="측정한 모든 지표와 판정 결과">
        <Card padding="md">
          <ul className="divide-y divide-hairline">
            {report.metrics.map((metric) => (
              <FindingRow key={metric.id} finding={metric} />
            ))}
          </ul>
        </Card>
      </Section>

      {report.limitations.length ? (
        <ul className="space-y-1 text-[11px] leading-relaxed text-ink-400">
          {report.limitations.map((line) => (
            <li key={line}>· {line}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
