import Link from "next/link";
import { ArrowUpRight, Database, FileSearch, Lightbulb } from "lucide-react";
import { Card } from "@/components/primitives/Card";
import type {
  ContentCoverageRow,
  ContentOpportunityData,
  EmptyFanoutKeyword,
} from "@/lib/content/opportunities";

const CATEGORY_LABELS: Record<string, string> = {
  NEUTRAL: "중립",
  BRAND_ONLY: "브랜드 지명",
  COMP_ONLY: "경쟁사 대안",
  H2H: "직접 비교",
};

function traceHref(brand: string, callKey: string): string {
  return `/${brand}/trace?call=${encodeURIComponent(callKey)}`;
}

function TraceLinks({ brand, callKeys }: { brand: string; callKeys: string[] }) {
  if (callKeys.length === 0) return <span className="text-[11px] text-ink-400">근거 call 없음</span>;
  return (
    <span className="inline-flex flex-wrap gap-1.5">
      {callKeys.slice(0, 3).map((callKey, index) => (
        <Link
          key={callKey}
          href={traceHref(brand, callKey)}
          className="inline-flex items-center gap-1 rounded-md bg-ink-100 px-2 py-1 text-[10px] font-medium text-ink-700 hover:bg-ink-200 dark:bg-ink-800 dark:text-ink-200"
          title={callKey}
        >
          call {index + 1}
          <ArrowUpRight className="h-3 w-3" />
        </Link>
      ))}
      {callKeys.length > 3 ? (
        <span className="px-1 py-1 text-[10px] text-ink-500">+{callKeys.length - 3}</span>
      ) : null}
    </span>
  );
}

function Badge({ children, tone = "default" }: { children: React.ReactNode; tone?: "default" | "warn" | "good" }) {
  const cls =
    tone === "warn"
      ? "bg-amber-50 text-amber-800 dark:bg-amber-900/20 dark:text-amber-200"
      : tone === "good"
        ? "bg-teal-50 text-teal-800 dark:bg-teal-900/20 dark:text-teal-200"
        : "bg-ink-100 text-ink-700 dark:bg-ink-800 dark:text-ink-200";
  return <span className={`rounded-full px-2 py-1 text-[10px] font-medium ${cls}`}>{children}</span>;
}

function actionForSourceType(sourceTypeKey: string): string {
  if (sourceTypeKey === "news") return "중립 비교 아티클의 근거를 만들고 전문 매체·언론에 제3자 편집형 취재/기고를 제안합니다.";
  if (sourceTypeKey === "review") return "등록 리뷰 플랫폼에서 검증 가능한 제품 정보와 실제 사용 근거를 확보합니다.";
  if (sourceTypeKey === "community") return "반복 질문을 FAQ와 실사용 맥락 콘텐츠로 흡수하고 커뮤니티에서 검증 가능한 답변 자산을 만듭니다.";
  if (sourceTypeKey === "official") return "경쟁사 공식 페이지와 같은 질문에 답하는 자사 비교표·FAQ·근거 문장을 보강합니다.";
  return "해당 출처 유형에서 반복 인용되는 제목·근거 구조를 검토해 자사 콘텐츠와 제3자 근거 확보안을 함께 설계합니다.";
}

function OpportunityFourPartCard({ row }: { row: ContentCoverageRow }) {
  const owned = row.cells.find((cell) => cell.entityKind === "owned");
  const competitor = row.cells
    .filter((cell) => cell.entityKind === "competitor")
    .sort((a, b) => b.numerator - a.numerator)[0];
  return (
    <Card className="border border-ink-200 dark:border-ink-700" padding="md">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap gap-2">
            <Badge>{CATEGORY_LABELS[row.categoryCode] ?? row.categoryCode} · {row.subcategory}</Badge>
            <Badge tone={row.sampleLabel === "표본 부족" ? "warn" : "good"}>{row.sampleLabel}</Badge>
          </div>
          <h3 className="mt-2 text-sm font-semibold text-ink-900 dark:text-ink-50">
            {row.sourceTypeLabel} 출처 기회
          </h3>
          <p className="mt-1 font-mono text-[10px] text-ink-500 dark:text-ink-400">{row.analysisIntentId}</p>
        </div>
      </div>
      <dl className="mt-4 grid gap-3 sm:grid-cols-2">
        <div className="rounded-xl bg-ink-50/80 px-3.5 py-3 dark:bg-ink-900/60">
          <dt className="text-[10px] font-medium uppercase tracking-wider text-ink-500">확인된 사실</dt>
          <dd className="mt-1 text-xs leading-relaxed text-ink-800 dark:text-ink-100">
            {competitor?.numerator
              ? `${competitor.entityLabel} ${competitor.numerator}/${competitor.denominator} call 대비 자사 ${owned?.numerator ?? 0}/${owned?.denominator ?? row.observedCalls} call에서 최종 citation이 관측됐습니다.`
              : `자사 ${owned?.numerator ?? 0}/${owned?.denominator ?? row.observedCalls} call에서 ${row.sourceTypeLabel} 최종 citation이 관측됐습니다.`}
          </dd>
        </div>
        <div className="rounded-xl bg-amber-50/70 px-3.5 py-3 dark:bg-amber-900/15">
          <dt className="text-[10px] font-medium uppercase tracking-wider text-amber-700">판정 한계</dt>
          <dd className="mt-1 text-xs leading-relaxed text-amber-900 dark:text-amber-200">
            citation 관측 가능 {row.observedCalls} call만 분모에 포함했고 {row.excludedCalls} call은 제외했습니다.
            {row.legacyUnknownRows ? ` legacy_unknown ${row.legacyUnknownRows}행은 유형으로 추정하지 않았습니다.` : ""}
          </dd>
        </div>
        <div className="rounded-xl bg-sky-50/70 px-3.5 py-3 dark:bg-sky-900/15">
          <dt className="text-[10px] font-medium uppercase tracking-wider text-sky-700">원인 가설</dt>
          <dd className="mt-1 text-xs leading-relaxed text-sky-900 dark:text-sky-200">
            이 질문 의도에서 자사 근거보다 경쟁사 또는 제3자 출처의 편집·검증 형식이 더 쉽게 선택되는 상태일 수 있습니다.
          </dd>
        </div>
        <div className="rounded-xl bg-teal-50/70 px-3.5 py-3 dark:bg-teal-900/15">
          <dt className="text-[10px] font-medium uppercase tracking-wider text-teal-700">권장 조치</dt>
          <dd className="mt-1 text-xs leading-relaxed text-teal-900 dark:text-teal-200">{actionForSourceType(row.sourceTypeKey)}</dd>
        </div>
      </dl>
    </Card>
  );
}

function KeywordFourPartCard({ keyword }: { keyword: EmptyFanoutKeyword }) {
  return (
    <Card className="border border-ink-200 dark:border-ink-700" padding="md">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap gap-2">
            <Badge>빈 팬아웃 키워드</Badge>
            <Badge tone={keyword.sampleLabel === "표본 부족" ? "warn" : "good"}>{keyword.sampleLabel}</Badge>
          </div>
          <h3 className="mt-2 text-sm font-semibold text-ink-900 dark:text-ink-50">{keyword.displayQuery}</h3>
        </div>
      </div>
      <dl className="mt-4 grid gap-3 sm:grid-cols-2">
        <div className="rounded-xl bg-ink-50/80 px-3.5 py-3 dark:bg-ink-900/60">
          <dt className="text-[10px] font-medium uppercase tracking-wider text-ink-500">확인된 사실</dt>
          <dd className="mt-1 text-xs leading-relaxed text-ink-800 dark:text-ink-100">
            관측 팬아웃 {keyword.occurrenceCalls} call 중 citation 관측 가능 {keyword.citationObservableCalls} call에서 자사 최종 citation은 0/{keyword.citationObservableCalls}입니다.
          </dd>
        </div>
        <div className="rounded-xl bg-amber-50/70 px-3.5 py-3 dark:bg-amber-900/15">
          <dt className="text-[10px] font-medium uppercase tracking-wider text-amber-700">판정 한계</dt>
          <dd className="mt-1 text-xs leading-relaxed text-amber-900 dark:text-amber-200">
            소문자·공백 정규화만 적용했고 의미 클러스터링은 하지 않았습니다. citation 비공개 {keyword.excludedCitationCalls} call은 0 판정에서 제외했습니다.
          </dd>
        </div>
        <div className="rounded-xl bg-sky-50/70 px-3.5 py-3 dark:bg-sky-900/15">
          <dt className="text-[10px] font-medium uppercase tracking-wider text-sky-700">원인 가설</dt>
          <dd className="mt-1 text-xs leading-relaxed text-sky-900 dark:text-sky-200">
            모델이 실제로 확장한 세부 질문에 답하는 자사 페이지가 없거나, 페이지의 답변 문장과 근거가 최종 citation 후보로 선택되지 않았을 수 있습니다.
          </dd>
        </div>
        <div className="rounded-xl bg-teal-50/70 px-3.5 py-3 dark:bg-teal-900/15">
          <dt className="text-[10px] font-medium uppercase tracking-wider text-teal-700">권장 조치</dt>
          <dd className="mt-1 text-xs leading-relaxed text-teal-900 dark:text-teal-200">
            이 문자열을 실제 검색·질문 표현으로 보존한 채 답변형 섹션, 비교표, 검증 근거를 갖춘 공략 콘텐츠 후보로 검토합니다.
          </dd>
        </div>
      </dl>
    </Card>
  );
}

function CoverageTable({ brand, rows }: { brand: string; rows: ContentCoverageRow[] }) {
  const entities = rows[0]?.cells.map((cell) => ({ key: cell.entityKey, label: cell.entityLabel })) ?? [];
  if (rows.length === 0) {
    return <Card><p className="text-sm text-ink-500">관측 가능한 final citation과 기존 출처 분류가 연결된 coverage 행이 없습니다.</p></Card>;
  }
  return (
    <Card padding="none" className="overflow-hidden border border-ink-200 dark:border-ink-700">
      <div className="overflow-x-auto">
        <table className="min-w-full text-left text-xs">
          <thead className="bg-ink-50 text-[10px] uppercase tracking-wider text-ink-500 dark:bg-ink-900/70">
            <tr>
              <th className="px-4 py-3">intent / subcategory</th>
              <th className="px-4 py-3">출처 유형</th>
              {entities.map((entity) => <th key={entity.key} className="px-4 py-3 text-right">{entity.label}</th>)}
              <th className="px-4 py-3">coverage 상태</th>
              <th className="px-4 py-3">근거</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-ink-100 dark:divide-ink-700">
            {rows.map((row) => (
              <tr key={row.id} className="align-top">
                <td className="px-4 py-3">
                  <div className="font-medium text-ink-900 dark:text-ink-50">{CATEGORY_LABELS[row.categoryCode] ?? row.categoryCode} · {row.subcategory}</div>
                  <div className="mt-1 font-mono text-[10px] text-ink-500">{row.analysisIntentId}</div>
                  {row.mentionedCompetitors.length ? <div className="mt-1 text-[10px] text-ink-500">응답 언급: {row.mentionedCompetitors.join(", ")}</div> : null}
                </td>
                <td className="px-4 py-3 font-medium text-ink-800 dark:text-ink-100">{row.sourceTypeLabel}</td>
                {entities.map((entity) => {
                  const cell = row.cells.find((item) => item.entityKey === entity.key);
                  return <td key={entity.key} className="px-4 py-3 text-right font-semibold tabular-nums">{cell ? `${cell.numerator}/${cell.denominator}` : `0/${row.observedCalls}`}</td>;
                })}
                <td className="px-4 py-3">
                  <div className="flex flex-wrap gap-1"><Badge tone={row.sampleLabel === "표본 부족" ? "warn" : "good"}>{row.sampleLabel}</Badge></div>
                  <div className="mt-1.5 text-[10px] text-ink-500">관측 {row.observedCalls} · 제외 {row.excludedCalls}</div>
                  {row.legacyUnknownRows ? <div className="mt-1 text-[10px] text-amber-700">legacy {row.legacyUnknownRows}행 비추정</div> : null}
                </td>
                <td className="px-4 py-3"><TraceLinks brand={brand} callKeys={row.evidenceCallKeys} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function EmptyKeywordTable({ brand, rows }: { brand: string; rows: EmptyFanoutKeyword[] }) {
  if (rows.length === 0) return <Card><p className="text-sm text-ink-500">현재 관측 범위에서 판정 가능한 빈 팬아웃 키워드가 없습니다.</p></Card>;
  return (
    <Card padding="none" className="overflow-hidden border border-ink-200 dark:border-ink-700">
      <div className="overflow-x-auto">
        <table className="min-w-full text-left text-xs">
          <thead className="bg-ink-50 text-[10px] uppercase tracking-wider text-ink-500 dark:bg-ink-900/70">
            <tr><th className="px-4 py-3">팬아웃 쿼리</th><th className="px-4 py-3">call</th><th className="px-4 py-3">엔진</th><th className="px-4 py-3">연결 intent</th><th className="px-4 py-3">판정</th><th className="px-4 py-3">근거</th></tr>
          </thead>
          <tbody className="divide-y divide-ink-100 dark:divide-ink-700">
            {rows.map((row) => (
              <tr key={row.id} className="align-top">
                <td className="px-4 py-3"><div className="font-medium text-ink-900 dark:text-ink-50">{row.displayQuery}</div><div className="mt-1 text-[10px] text-ink-400">정규화: {row.normalizedQuery}</div></td>
                <td className="px-4 py-3 tabular-nums"><div>등장 {row.occurrenceCalls}</div><div className="mt-1 text-[10px] text-ink-500">citation 관측 {row.citationObservableCalls} · 제외 {row.excludedCitationCalls}</div></td>
                <td className="px-4 py-3">{row.engineCoverage.map((engine) => `${engine.engine} ${engine.citationObservableCalls}/${engine.occurrenceCalls}`).join(", ")}</td>
                <td className="px-4 py-3 font-mono text-[10px]">{row.analysisIntentIds.join(", ")}</td>
                <td className="px-4 py-3"><Badge tone="warn">자사 0/{row.citationObservableCalls}</Badge><div className="mt-1"><Badge tone={row.sampleLabel === "표본 부족" ? "warn" : "good"}>{row.sampleLabel}</Badge></div></td>
                <td className="px-4 py-3"><TraceLinks brand={brand} callKeys={row.callKeys} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function ExistingArtifacts({ data }: { data: ContentOpportunityData }) {
  return (
    <div className="grid gap-3 md:grid-cols-3">
      <Card className="border border-ink-200 dark:border-ink-700" padding="sm">
        <div className="flex items-center gap-2 text-xs font-semibold"><Lightbulb className="h-4 w-4 text-accent" />성과 gap 정본</div>
        <div className="mt-2 text-2xl font-semibold tabular-nums">{data.opportunityArtifacts.length}</div>
        <p className="mt-1 text-[11px] leading-relaxed text-ink-500">opportunity.csv 행 · business weight가 없으면 시장 우선순위는 미확정 유지</p>
      </Card>
      <Card className="border border-ink-200 dark:border-ink-700" padding="sm">
        <div className="flex items-center gap-2 text-xs font-semibold"><FileSearch className="h-4 w-4 text-accent" />자사 페이지 gap 정본</div>
        <div className="mt-2 text-2xl font-semibold tabular-nums">{data.ownedCitationGapArtifacts.filter((row) => row.status === "uncited").length}</div>
        <p className="mt-1 text-[11px] leading-relaxed text-ink-500">owned_citation_gap.csv의 미인용 sitemap 페이지</p>
      </Card>
      <Card className="border border-ink-200 dark:border-ink-700" padding="sm">
        <div className="flex items-center gap-2 text-xs font-semibold"><Database className="h-4 w-4 text-accent" />관측 계약</div>
        <div className="mt-2 text-sm font-semibold">{data.coverageObservedCalls} observed / {data.coverageExcludedCalls} 제외</div>
        <p className="mt-1 text-[11px] leading-relaxed text-ink-500">original_query {data.originalQueryRowsExcluded}행 제외 · 특정 불가 경쟁사 citation {data.unassignedCompetitorCitations}건 미배정</p>
      </Card>
    </div>
  );
}

export function ContentOpportunityView({ brand, data }: { brand: string; data: ContentOpportunityData }) {
  const strongestGaps = data.coverage
    .filter((row) => {
      const owned = row.cells.find((cell) => cell.entityKind === "owned")?.numerator ?? 0;
      const competitor = row.cells.some((cell) => cell.entityKind === "competitor" && cell.numerator > 0);
      return owned === 0 && competitor;
    })
    .slice(0, 3);
  const featuredKeyword = data.emptyKeywords[0];

  return (
    <div className="space-y-10">
      <ExistingArtifacts data={data} />
      {!data.citationPagesAvailable ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-3 text-xs leading-relaxed text-amber-900 dark:border-amber-900/40 dark:bg-amber-900/10 dark:text-amber-200">
          이 run에는 `citation_pages.json`이 없습니다. 등록된 자사·경쟁사 도메인과 기존 제목 기반 분류만 사용할 수 있으므로, 제3자 페이지의 주체 coverage는 제한적입니다. 새 분류 호출은 실행하지 않았습니다.
        </div>
      ) : null}

      {(strongestGaps.length > 0 || featuredKeyword) ? (
        <section>
          <div className="mb-4"><h2 className="text-base font-semibold">우선 검토 기회</h2><p className="mt-1 text-xs text-ink-500">기존 M2 병목 카드와 같은 네 요소로 사실과 가설을 분리했습니다.</p></div>
          <div className="grid gap-4 xl:grid-cols-2">
            {strongestGaps.map((row) => <OpportunityFourPartCard key={row.id} row={row} />)}
            {featuredKeyword ? <KeywordFourPartCard keyword={featuredKeyword} /> : null}
          </div>
        </section>
      ) : null}

      <section>
        <div className="mb-4"><h2 className="text-base font-semibold">intent × 출처 유형 × 등록 경쟁사 coverage</h2><p className="mt-1 text-xs leading-relaxed text-ink-500">분모는 final citation 관측 가능 call만 사용합니다. 검색결과와 legacy_unknown은 final citation이나 콘텐츠 유형으로 승격하지 않습니다.</p></div>
        <CoverageTable brand={brand} rows={data.coverage} />
      </section>

      <section>
        <div className="mb-4"><h2 className="text-base font-semibold">빈 팬아웃 키워드</h2><p className="mt-1 text-xs leading-relaxed text-ink-500">fanout observed call의 actual_subquery/site_operator만 사용하며, 소문자·공백 외 의미 병합은 하지 않습니다.</p></div>
        <EmptyKeywordTable brand={brand} rows={data.emptyKeywords} />
      </section>
    </div>
  );
}
