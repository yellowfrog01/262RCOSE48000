import { statusMetaFor } from "@/components/content/workspace/helpers";
import type { ContentStatus } from "@/lib/content/contracts";
import { LatestRunNotice } from "@/components/clinic/LatestRunNotice";
import Link from "next/link";
import { notFound } from "next/navigation";
import path from "node:path";
import { loadBrandData, loadPromptRuns, loadReviewFlags } from "@/lib/report/data";
import { loadCallTrace } from "@/lib/runs/call-trace";
import { loadAffiliationProfile, loadPageSubjects } from "@/lib/citations";
import { getCompetitors } from "@/lib/brands/competitors";
import { parseDbRunPath } from "@/lib/runs";
import { listContentItemsTargetingPrompt } from "@/lib/content/targets";
import { getSession } from "@/lib/auth";
import { isValidSlug } from "@/lib/paths";
import { loadPromptMetricTrends } from "@/lib/trends/prompt";
import { getPromptTimeline, latestPromptTextChangeRun } from "@/lib/prompts/timeline";
import { isDbBackend } from "@/lib/runs";
import {
  METRIC_COMPUTORS,
  promptMetricKeys,
  defaultMetricKey,
} from "@/lib/prompts/metrics";
import { pct } from "@/lib/format";
import { PromptDetail } from "@/components/prompts/PromptDetail";
import { ResponseReviewer } from "@/components/prompts/ResponseReviewer";
import type { NeutralBrandRow } from "@/types";

export const dynamic = "force-dynamic";

export default async function PromptPage({
  params,
  searchParams,
}: {
  params: { brand: string; promptId: string };
  searchParams?: { engine?: string; engines?: string };
}) {
  if (!isValidSlug(params.brand)) notFound();
  const engine = searchParams?.engines || searchParams?.engine || null;
  const data = await loadBrandData(params.brand, null, engine, {
    includeCitationSummary: false,
    includeParsedEnrichment: false,
  });
  if (!data || !data.byPrompt) notFound();
  const prompt = data.byPrompt.find((p) => p.prompt_id === params.promptId);
  if (!prompt) notFound();

  const runs = await loadPromptRuns(params.brand, params.promptId, null, engine);
  const brandName = data.summary?.brand_name ?? params.brand;

  // 출처 주체 판정 — /sources 탭과 동일한 정본 프로필(도메인 + 호스트 키워드).
  // 파일 백엔드의 프로필 로더는 results 디렉토리 기준이라 dashboard 상위로 올린다.
  const liveCompetitors = await getCompetitors(params.brand).catch(() => []);
  const affiliationDir = parseDbRunPath(data.dir) ? data.dir : path.join(data.dir, "..");
  const affiliationProfile = await loadAffiliationProfile(affiliationDir, liveCompetitors);
  // 제3자 URL 의 콘텐츠 분류(scrape-citations 캐시) — 블로그·기사도 자사/경쟁사 태그.
  const pageSubjects = await loadPageSubjects(affiliationDir);
  const competitorDomains = liveCompetitors
    .map((c) => ({ name: c.name, domains: c.domains ?? [] }))
    .filter((c) => c.domains.length > 0);

  // 팬아웃(AI 검색어) 데이터 — 이 프롬프트의 call 만 추려 회차 선택기와 연동한다.
  const trace = await loadCallTrace(
    data.dir,
    // call trace 매칭은 audit 에 들어간 원어 기준(비-ko 질문은 prompt_text 가 한국어 뜻).
    new Map([[params.promptId, prompt.prompt_text_original || prompt.prompt_text || ""]]),
  ).catch((error) => {
    console.error("[prompt-page] call trace unavailable", error);
    return null;
  });
  const traceCalls = trace
    ? trace.calls.filter((c) => c.promptId === params.promptId)
    : [];

  // 유형별 미니지표 + 지표별 회차 추이. 미니지표를 누르면 그래프가 해당 지표로 바뀐다.
  const metricKeys = promptMetricKeys(prompt.category_code);
  const defaultKey = defaultMetricKey(prompt.category_code);
  const metrics = metricKeys.map((key) => ({
    key,
    label: METRIC_COMPUTORS[key].label,
    value: pct(METRIC_COMPUTORS[key].compute(prompt).value),
  }));
  const trends = await loadPromptMetricTrends(
    data.dir,
    params.promptId,
    metricKeys,
    prompt,
    data.auditMetadata?.audit_end,
  );
  const promptTimeline = isDbBackend() ? await getPromptTimeline(params.brand, params.promptId) : [];
  const promptTextChangeRunId = latestPromptTextChangeRun(promptTimeline);

  // 이 프롬프트를 공략하려고 만든 콘텐츠 — 발행물 귀속의 역방향 뷰.
  const allTargetingContent = await listContentItemsTargetingPrompt(
    params.brand,
    params.promptId,
  ).catch((error) => {
    console.error("[prompt-page] targeting content unavailable", error);
    return [];
  });

  // 분석가용 검수 컨트롤(FlagControl)은 admin 에게만. 고객(브랜드 계정)은 읽기 전용.
  const session = await getSession();
  const isAdmin = !!session?.admin;
  // 고객 화면에 보이지 않는 글(공개 전, 판정이 어긋난 월간 글 포함)은 제목도 보이지 않는다.
  const targetingContent = allTargetingContent.filter(
    (content) => isAdmin || !content.hidden_batch,
  );
  const flagsForPrompt = isAdmin
    ? (await loadReviewFlags(params.brand)).filter((f) => f.prompt_id === params.promptId)
    : [];
  // 경쟁사 이름은 h2h + comp_only 양쪽에서 모음 (중복 제거)
  const competitorNames = Array.from(
    new Set([
      ...data.h2hByCompetitor.map((c) => c.target_competitor),
      ...data.compOnlyByCompetitor.map((c) => c.target_competitor),
    ]),
  ).filter(Boolean);

  // 그래프 아래 집계 — 언급 브랜드(기존 brand_ranking alias 사전으로 탐지) + 인용 사이트.
  const rankingRows: NeutralBrandRow[] =
    data.neutralBrandRanking?.rows && data.neutralBrandRanking.rows.length > 0
      ? data.neutralBrandRanking.rows
      : data.compOnlyBrandRanking?.rows ?? [];
  // alias 사전이 없으면 우리/등록 경쟁사 이름만으로 최소 탐지.
  const brandRows: NeutralBrandRow[] =
    rankingRows.length > 0
      ? rankingRows
      : [
          { rank: 0, brand: brandName, hit_count: 0, share: 0, is_ours: true, is_known_competitor: false, aliases: [brandName] },
          ...competitorNames.map((c) => ({
            rank: 0, brand: c, hit_count: 0, share: 0, is_ours: false, is_known_competitor: true, aliases: [c],
          })),
        ];
  return (
    <div className="mx-auto max-w-6xl pb-10 pt-4">
      <Link
        href={`/${params.brand}/prompts${engine ? `?engines=${encodeURIComponent(engine)}` : ""}`}
        className="mb-4 inline-flex items-center gap-1 text-xs font-medium text-ink-500 hover:text-accent dark:text-ink-400"
      >
        ← 프롬프트 목록으로 돌아가기
      </Link>
      {!isAdmin ? <LatestRunNotice /> : null}
      <div className="space-y-8">
        <ResponseReviewer
          brand={params.brand}
          runs={runs ?? []}
          brandName={brandName}
          competitorNames={competitorNames}
          flags={flagsForPrompt}
          readOnly={!isAdmin}
          brandRows={brandRows}
          promptText={prompt.prompt_text || ""}
          modelName={data.auditMetadata?.model || "Google AI Mode"}
          traceCalls={traceCalls}
          affiliationProfile={affiliationProfile}
          competitorDomains={competitorDomains}
          pageSubjects={pageSubjects}
        />
        {targetingContent.length > 0 ? (
          <div className="pt-6">
            <h3 className="text-sm font-bold text-ink-500 uppercase tracking-wider mb-3">
              이 프롬프트를 공략하는 콘텐츠
            </h3>
            <ul className="space-y-2">
              {targetingContent.map((content) => (
                <li
                  key={content.id}
                  className="flex flex-wrap items-center gap-2 rounded-xl bg-white px-4 py-3 text-sm ring-1 ring-ink-100"
                >
                  <span className="font-semibold text-ink-800">{content.title}</span>
                  <span className="rounded-full bg-ink-100 px-2 py-0.5 text-[11px] font-medium text-ink-600">
                    {statusMetaFor(content.status as ContentStatus, isAdmin).label}
                  </span>
                  {isAdmin && content.source === "auto" ? (
                    <span className="rounded-full bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700">
                      추천 연동
                    </span>
                  ) : null}
                  {content.published_url ? (
                    <a
                      href={content.published_url}
                      target="_blank"
                      rel="noreferrer"
                      className="ml-auto text-xs font-semibold text-accent hover:underline"
                    >
                      발행 페이지 열기
                    </a>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <div className="pt-8">
          <h3 className="text-sm font-bold text-ink-500 uppercase tracking-wider mb-4">지표 및 진단 데이터</h3>
          <PromptDetail
            prompt={prompt}
            metrics={metrics}
            trends={trends}
            defaultKey={defaultKey}
            promptTextChangeRunId={promptTextChangeRunId}
          />
        </div>
      </div>
    </div>
  );
}
