import { getPromptTimeline, type PromptTimelineRow } from "../prompts/timeline";
import { listPublishedRuns, readRunArtifact } from "../runs";
import { hostMatchesDomains, anyUrlMatches } from "../url-match";
import type { ContentTargetView } from "./contracts";

/**
 * 발행 콘텐츠 단위 귀속.
 *
 * audit 파이프라인은 그대로 두고, 이미 발행된 run 결과를 "이 글의 타겟
 * 프롬프트가 발행 전/후로 어떻게 움직였나"로 한 번 더 썰어 준다.
 * 인과 주장이 아니라 시간적 전후 관측이므로, 소비하는 UI는 반드시
 * 건수(n)를 병기하고 "발행 후 변화"라는 표현을 쓴다.
 *
 * 발행 시점 프록시: published 상태의 updated_at. published 전이 후에는
 * 본문·URL 수정이 잠기므로(assertContentMutationAllowed) 이 값은 발행
 * 시점과 사실상 일치한다.
 */

export interface AttributionRunPoint {
  run_id: string;
  published_at: string | null;
  /** 이 run에서 해당 프롬프트의 관측 응답 수 (엔진×반복) */
  n: number;
  recommended: number;
  surfaced: number;
  surfacingObserved: number;
  wins: number;
  losses: number;
  draws: number;
  h2hObserved: number;
  /** 이 run에서 해당 프롬프트의 인용 도메인에 발행 URL 도메인이 포함 */
  domainCited: boolean;
}

export interface PromptAttribution {
  prompt_id: string;
  intent_id: string;
  source: "auto" | "manual";
  prompt_text: string;
  category_code: string;
  /** 발행 직전 마지막 run — 전후 비교의 기준선 */
  baseline: AttributionRunPoint | null;
  /** 발행 이후 run들 (오래된 순) */
  after: AttributionRunPoint[];
}

export interface ContentItemAttribution {
  itemId: string;
  publishedAt: string | null;
  /** 발행 URL 자체가 인용 출처로 관측된 발행 후 run (URL 수준 매칭) */
  urlCitedRunIds: string[];
  prompts: PromptAttribution[];
}

export interface PromptMetaEntry {
  prompt_text: string;
  category_code: string;
}

interface AttributionItemInput {
  id: string;
  status: string;
  published_url: string | null;
  updated_at: string;
}

function aggregateRun(
  runId: string,
  publishedAt: string | null,
  rows: PromptTimelineRow[],
  publishedUrl: string | null,
): AttributionRunPoint {
  let recommended = 0;
  let surfaced = 0;
  let surfacingObserved = 0;
  let wins = 0;
  let losses = 0;
  let draws = 0;
  let h2hObserved = 0;
  const domains = new Set<string>();
  for (const row of rows) {
    if (row.our_brand_recommended === true) recommended += 1;
    if (row.surfacing_outcome) {
      surfacingObserved += 1;
      if (["surfaced", "co_mentioned"].includes(row.surfacing_outcome)) {
        surfaced += 1;
      }
    }
    const verdict = row.h2h_verdict || row.win_loss_draw || "";
    if (verdict) {
      h2hObserved += 1;
      if (/win/i.test(verdict)) wins += 1;
      else if (/los/i.test(verdict)) losses += 1;
      else if (/draw|tie/i.test(verdict)) draws += 1;
      else h2hObserved -= 1;
    }
    for (const domain of row.cited_domains) domains.add(domain);
  }
  return {
    run_id: runId,
    published_at: publishedAt,
    n: rows.length,
    recommended,
    surfaced,
    surfacingObserved,
    wins,
    losses,
    draws,
    h2hObserved,
    domainCited: publishedUrl
      ? hostMatchesDomains(publishedUrl, domains)
      : false,
  };
}

function groupByRun(
  timeline: PromptTimelineRow[],
): Array<{ runId: string; publishedAt: string | null; rows: PromptTimelineRow[] }> {
  const byRun = new Map<string, { publishedAt: string | null; rows: PromptTimelineRow[] }>();
  for (const row of timeline) {
    const group = byRun.get(row.run_id) ?? { publishedAt: row.published_at, rows: [] };
    group.rows.push(row);
    byRun.set(row.run_id, group);
  }
  return Array.from(byRun.entries())
    .map(([runId, group]) => ({ runId, publishedAt: group.publishedAt, rows: group.rows }))
    .sort((a, b) =>
      (a.publishedAt ?? a.runId).localeCompare(b.publishedAt ?? b.runId),
    );
}

function isAfter(runPublishedAt: string | null, pivot: string): boolean {
  if (!runPublishedAt) return false;
  return runPublishedAt.localeCompare(pivot) > 0;
}

function parseCitationUrls(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as { pages?: Record<string, unknown> };
    return Object.keys(value.pages ?? {});
  } catch {
    return [];
  }
}

/**
 * 여러 콘텐츠의 귀속을 한 번에 계산한다 (페이지 렌더당 1회 호출).
 * DB 백엔드 전제 — 호출자가 isDbBackend()로 게이트한다.
 */
export async function loadContentAttributions(args: {
  brand: string;
  items: readonly AttributionItemInput[];
  targetsByItem: ReadonlyMap<string, ContentTargetView[]>;
  promptMeta: ReadonlyMap<string, PromptMetaEntry>;
}): Promise<Record<string, ContentItemAttribution>> {
  const publishedItems = args.items.filter(
    (item) =>
      item.status === "published" &&
      (args.targetsByItem.get(item.id)?.length ?? 0) > 0,
  );
  if (publishedItems.length === 0) return {};

  const promptIds = Array.from(
    new Set(
      publishedItems.flatMap((item) =>
        (args.targetsByItem.get(item.id) ?? []).map((target) => target.prompt_id),
      ),
    ),
  );

  const timelines = new Map<
    string,
    Array<{ runId: string; publishedAt: string | null; rows: PromptTimelineRow[] }>
  >();
  await Promise.all(
    promptIds.map(async (promptId) => {
      try {
        timelines.set(
          promptId,
          groupByRun(await getPromptTimeline(args.brand, promptId)),
        );
      } catch (error) {
        console.error("[content-attribution] timeline load failed", {
          brand: args.brand,
          promptId,
          error,
        });
        timelines.set(promptId, []);
      }
    }),
  );

  // URL 수준 인용은 run 산출물(citation_pages.json)에서만 알 수 있다.
  // run 수가 작으므로(감사 회차 수) 필요한 run만 lazy 로드해 키만 남긴다.
  const runCitationUrls = new Map<string, Promise<string[]>>();
  function citationUrlsFor(runId: string): Promise<string[]> {
    const cached = runCitationUrls.get(runId);
    if (cached) return cached;
    const loading = readRunArtifact(args.brand, runId, "citation_pages.json")
      .then(parseCitationUrls)
      .catch(() => []);
    runCitationUrls.set(runId, loading);
    return loading;
  }

  let runs: Array<{ run_id: string; published_at: string | null }> = [];
  try {
    runs = await listPublishedRuns(args.brand);
  } catch (error) {
    console.error("[content-attribution] run list load failed", error);
  }

  const result: Record<string, ContentItemAttribution> = {};
  for (const item of publishedItems) {
    const pivot = item.updated_at;
    const targets = args.targetsByItem.get(item.id) ?? [];

    const prompts: PromptAttribution[] = targets.map((target) => {
      const runGroups = timelines.get(target.prompt_id) ?? [];
      const points = runGroups.map((group) =>
        aggregateRun(group.runId, group.publishedAt, group.rows, item.published_url),
      );
      const before = points.filter((point) => !isAfter(point.published_at, pivot));
      const after = points.filter((point) => isAfter(point.published_at, pivot));
      const meta = args.promptMeta.get(target.prompt_id);
      return {
        prompt_id: target.prompt_id,
        intent_id: target.intent_id,
        source: target.source,
        prompt_text: meta?.prompt_text ?? "",
        category_code: meta?.category_code ?? "",
        baseline: before[before.length - 1] ?? null,
        after,
      };
    });

    const afterRunIds = runs
      .filter((run) => isAfter(run.published_at, pivot))
      .map((run) => run.run_id);
    const urlCitedRunIds: string[] = [];
    if (item.published_url) {
      for (const runId of afterRunIds) {
        const urls = await citationUrlsFor(runId);
        if (anyUrlMatches(item.published_url, urls)) urlCitedRunIds.push(runId);
      }
    }

    result[item.id] = {
      itemId: item.id,
      publishedAt: pivot,
      urlCitedRunIds,
      prompts,
    };
  }
  return result;
}
