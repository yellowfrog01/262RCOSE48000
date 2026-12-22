import { loadBrandData } from "../report/data";
import { loadHistory, type Snapshot, type SnapshotCard } from "../report/history";
import {
  ContentStorageUnavailableError,
  listContentItems,
} from "../content";
import { isContentVisibleToCustomer } from "../content/contracts";
import { listContentTargetsByItem } from "../content/targets";
import {
  loadContentAttributions,
  type ContentItemAttribution,
} from "../content/attribution";
import { listWorkLogs, type WorkLogEntry } from "../ops/work-logs";
import { loadAiTraffic, type AiTraffic } from "../ai-traffic";
import { isDbBackend } from "../runs";
import type { ByPrompt, CategoryCard, H2HByCompetitor } from "@/types";

/**
 * 사장님(고객사) 홈의 데이터 조립 (서버 전용).
 *
 * 원칙(docs/ceo_dashboard_spec_2026-07-24.md):
 * - 상시 노출 숫자는 4유형 지표 + 랭킹만. 인용 집계·엔진 비교는 내보내지 않는다.
 * - 개별 인용 발생은 사건 뱃지로만(콘텐츠 카드).
 * - 모든 값에 표본수(n)를 함께 내려보낸다.
 *
 * 클라이언트와 공유하는 타입·상수는 ./contracts.ts 에 있다.
 */

import path from "node:path";
import Papa from "papaparse";
import { listArtifactDirNames, readArtifactText } from "../runs/artifacts";
import { parseDbRunPath, readRunArtifact, listPublishedRuns as listRunsForTrend } from "../runs";
import { loadCompCompetitorTrends } from "../trends/comp-competitor";
import { loadH2HCompetitorTrends } from "../trends/h2h-competitor";
import {
  CEO_METRICS,
  type CeoCitations,
  type CeoAxisAppeal,
  type CeoDetailPanels,
  type CeoMetricCode,
  type CeoShareTrend,
  type CeoSparkPoint,
  type CeoTile,
  type CeoTrendPoint,
} from "./contracts";
import type { CitationSummary } from "../citations";
import { AXIS_MIN_OBSERVATIONS, buildAxisScoreboard } from "../value-axes/report";
import { getValueAxes } from "../value-axes";
import { resolveValueAxes } from "../value-axes/contracts";

export type {
  CeoDetailPanels,
  CeoMetricCode,
  CeoTile,
  CeoTrendPoint,
} from "./contracts";

export interface CeoContentCard {
  id: string;
  title: string;
  publishedUrl: string | null;
  status: string;
  targetQuestions: string[];
  badges: string[];
}

export interface CeoHomeData {
  brandName: string;
  auditLabel: string;
  scaleLine: string;
  tiles: CeoTile[];
  points: CeoTrendPoint[];
  panels: CeoDetailPanels;
  contents: CeoContentCard[];
  workLogs: WorkLogEntry[];
  nextContentTitle: string | null;
  aiTraffic: AiTraffic | null;
  /** 인용 출처 지형(접힘 섹션) — 데이터 없으면 null(빈 상태 문구). */
  citations: CeoCitations | null;
  /** 헤더 우상단 발행 현황 — 유형별 추적 질문 + 월별 발행 건수(첫 발행 월부터). */
  publishing: {
    promptCount: number;
    promptsByCategory: Array<{ code: CeoMetricCode; count: number }>;
    months: Array<{ label: string; count: number }>;
    hasPublications: boolean;
  };
}

function cardValue(card: SnapshotCard | CategoryCard | undefined): number | null {
  if (!card) return null;
  const effective = card.effective_primary_value ?? 0;
  const denom = card.effective_denom ?? 0;
  if (denom > 0) return effective;
  return card.primary_metric_value ?? null;
}

function h2hWinMetric(
  rows: Array<Pick<H2HByCompetitor, "wins" | "total_rows">>,
): { value: number; count: number; denom: number } | null {
  const count = rows.reduce((sum, row) => sum + row.wins, 0);
  const denom = rows.reduce((sum, row) => sum + row.total_rows, 0);
  if (denom <= 0) return null;
  return { value: (count / denom) * 100, count, denom };
}

function compactDate(ts: string): string {
  if (ts.length < 8) return ts;
  return `${parseInt(ts.slice(4, 6), 10)}/${parseInt(ts.slice(6, 8), 10)}`;
}

function compactDateFromIso(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

/** 최신 회차 라벨 — audit_end가 없으면 산출물 파일 시각으로 폴백해 항상 날짜로 표기. */
function currentPointLabel(
  auditEnd: string | null | undefined,
  mtime: number,
): string {
  const fromEnd = compactDateFromIso(auditEnd);
  if (fromEnd) return fromEnd;
  const date = new Date(mtime);
  if (mtime && !Number.isNaN(date.getTime())) {
    return `${date.getMonth() + 1}/${date.getDate()}`;
  }
  return "최근";
}

function snapshotIso(timestamp: string): string | null {
  // "20260424-003520" → ISO. 실패 시 null.
  const match = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(timestamp);
  if (!match) return null;
  return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}`;
}

function attributionBadges(attribution: ContentItemAttribution | undefined): string[] {
  if (!attribution) return [];
  const badges: string[] = [];
  if (attribution.urlCitedRunIds.length > 0) {
    badges.push("발행한 글이 AI 인용 출처로 관측");
  }
  for (const prompt of attribution.prompts) {
    const latest = prompt.after[prompt.after.length - 1];
    if (!latest || !prompt.baseline) continue;
    if (latest.surfacingObserved > 0 && latest.surfaced > prompt.baseline.surfaced) {
      badges.push(`대안 등장 ${prompt.baseline.surfaced}→${latest.surfaced}회`);
    } else if (latest.n > 0 && latest.recommended > prompt.baseline.recommended) {
      badges.push(`AI 추천 ${prompt.baseline.recommended}→${latest.recommended}회`);
    } else if (latest.domainCited) {
      badges.push("동일 도메인 인용 관측");
    }
  }
  return Array.from(new Set(badges)).slice(0, 3);
}

/** BRAND_ONLY 응답 구성에서 정보부족 비율 한 점을 계산 (패널 구성 바와 동일 분모). */
function insufficientPointFromCsv(raw: string): { value: number; n: number } | null {
  const parsed = Papa.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw, {
    header: true,
    skipEmptyLines: true,
    transformHeader: (h: string) => h.trim(),
  });
  let insufficient = 0;
  let total = 0;
  for (const row of parsed.data as Array<Record<string, string>>) {
    if ((row.category_code || "").toUpperCase() !== "BRAND_ONLY") continue;
    const num = (key: string) => Number(row[key] || 0) || 0;
    insufficient += num("insufficient_info_count");
    total +=
      num("positive_count") + num("neutral_count") + num("negative_count") +
      num("insufficient_info_count");
  }
  if (total <= 0) return null;
  return { value: (insufficient / total) * 100, n: total };
}

/** 회차별 정보부족 비율 추이 — history/run 산출물의 by_prompt.csv에서 집계. */
async function loadInsufficientTrend(dashboardDir: string): Promise<CeoSparkPoint[]> {
  const out: CeoSparkPoint[] = [];
  try {
    const db = parseDbRunPath(dashboardDir);
    if (db) {
      const runs = await listRunsForTrend(db.brand);
      for (const run of [...runs].sort((a, b) => a.run_id.localeCompare(b.run_id))) {
        if (run.run_id === db.runId) continue;
        const raw =
          (await readRunArtifact(db.brand, run.run_id, `dashboard/${db.scope ?? "primary"}/by_prompt.csv`)) ??
          (await readRunArtifact(db.brand, run.run_id, "dashboard/all/by_prompt.csv"));
        if (!raw) continue;
        const point = insufficientPointFromCsv(raw);
        if (point) out.push({ label: compactDate(run.run_id), ...point });
      }
      return out;
    }
    const historyDir = path.join(dashboardDir, "..", "history");
    const entries = await listArtifactDirNames(historyDir);
    for (const ts of entries.sort()) {
      const raw = await readArtifactText(path.join(historyDir, ts, "dashboard", "by_prompt.csv"));
      if (!raw) continue;
      const point = insufficientPointFromCsv(raw);
      if (point) out.push({ label: compactDate(ts), ...point });
    }
  } catch (error) {
    console.error("[ceo-home] insufficient trend load failed", error);
  }
  return out;
}

export async function loadCeoHomeData(brand: string): Promise<CeoHomeData | null> {
  const data = await loadBrandData(brand, null, null, {
    includeCitationSummary: true,
    includeParsedEnrichment: false,
  });
  if (!data) return null;

  const history = await loadHistory(data.dir, {
    currentAuditEnd: data.auditMetadata?.audit_end ?? null,
  });
  const previous = history.length > 0 ? history[history.length - 1] : null;

  const currentByCode = new Map(
    (data.categoryCards ?? []).map((card) => [card.category_code, card]),
  );
  const previousByCode = new Map(
    (previous?.category_cards ?? []).map((card) => [card.category_code, card]),
  );
  const currentH2hWin = h2hWinMetric(data.h2hByCompetitor ?? []);
  const previousH2hWin = h2hWinMetric(previous?.summary?.h2h_by_competitor ?? []);

  const tiles: CeoTile[] = CEO_METRICS.map(({ code }) => {
    if (code === "H2H" && currentH2hWin) {
      return {
        code,
        value: currentH2hWin.value,
        delta: previousH2hWin
          ? currentH2hWin.value - previousH2hWin.value
          : null,
        count: currentH2hWin.count,
        denom: currentH2hWin.denom,
      };
    }
    const card = currentByCode.get(code);
    const value = cardValue(card);
    const previousValue = cardValue(previousByCode.get(code));
    const denom =
      card && card.effective_denom > 0
        ? card.effective_denom
        : card?.primary_metric_denom || card?.total_rows || 0;
    const count =
      card && card.effective_denom > 0
        ? card.effective_primary_count
        : card?.primary_metric_count || 0;
    return {
      code,
      value,
      delta: value !== null && previousValue !== null ? value - previousValue : null,
      count,
      denom,
    };
  });

  // 콘텐츠: 고객 노출 상태만. 발행물은 스토리·마커·뱃지, 진행물은 티저.
  let contents: CeoContentCard[] = [];
  let nextContentTitle: string | null = null;
  const publications: Array<{ title: string; publishedAt: string }> = [];
  try {
    const contentState = await listContentItems(brand);
    const visible = contentState.items.filter(isContentVisibleToCustomer);
    const published = visible.filter((item) => item.status === "published");
    const inProgress = visible.filter((item) => item.status !== "published");
    nextContentTitle = inProgress[0]?.title ?? null;

    const targetsByItem = await listContentTargetsByItem(
      brand,
      published.map((item) => item.id),
    );
    let attribution: Record<string, ContentItemAttribution> = {};
    if (isDbBackend() && targetsByItem.size > 0) {
      const promptMeta = new Map(
        data.byPrompt.map((row) => [
          row.prompt_id,
          { prompt_text: row.prompt_text, category_code: row.category_code },
        ]),
      );
      attribution = await loadContentAttributions({
        brand,
        items: published,
        targetsByItem,
        promptMeta,
      });
    }
    const promptTextById = new Map(
      data.byPrompt.map((row) => [row.prompt_id, row.prompt_text]),
    );
    contents = published.slice(0, 8).map((item) => ({
      id: item.id,
      title: item.title,
      publishedUrl: item.published_url,
      status: item.status,
      targetQuestions: (targetsByItem.get(item.id) ?? [])
        .map((target) => promptTextById.get(target.prompt_id) ?? "")
        .filter(Boolean)
        .slice(0, 2),
      badges: attributionBadges(attribution[item.id]),
    }));
    for (const item of published) {
      publications.push({ title: item.title, publishedAt: item.updated_at });
    }
  } catch (error) {
    if (!(error instanceof ContentStorageUnavailableError)) {
      console.error("[ceo-home] content load failed", error);
    }
  }

  // 추이 포인트 + 발행 마커: 각 회차 구간(직전 회차 이후 ~ 해당 회차)에 발행된 글 수.
  const snapshotTimes: Array<{ label: string; iso: string | null }> = [
    ...history.map((snapshot) => ({
      label: compactDate(snapshot.timestamp),
      iso: snapshotIso(snapshot.timestamp),
    })),
    {
      label: currentPointLabel(data.auditMetadata?.audit_end, data.mtime),
      iso: data.auditMetadata?.audit_end || null,
    },
  ];
  const currentLabel = snapshotTimes[snapshotTimes.length - 1].label;
  const pointCard = (snapshot: Snapshot | null, code: CeoMetricCode): number | null => {
    if (code === "H2H") {
      const metric = snapshot
        ? h2hWinMetric(snapshot.summary?.h2h_by_competitor ?? [])
        : currentH2hWin;
      if (metric) return metric.value;
    }
    if (!snapshot) return cardValue(currentByCode.get(code));
    return cardValue(
      (snapshot.category_cards ?? []).find((card) => card.category_code === code),
    );
  };
  const points: CeoTrendPoint[] = snapshotTimes.map((time, index) => {
    const snapshot = index < history.length ? history[index] : null;
    const prevIso = index > 0 ? snapshotTimes[index - 1].iso : null;
    const within = publications.filter((publication) => {
      if (!time.iso) return false;
      const after = !prevIso || publication.publishedAt > prevIso;
      return after && publication.publishedAt <= time.iso;
    });
    return {
      label: time.label,
      publishedCount: within.length,
      publishedTitles: within.map((publication) => publication.title).slice(0, 3),
      NEUTRAL: pointCard(snapshot, "NEUTRAL"),
      BRAND_ONLY: pointCard(snapshot, "BRAND_ONLY"),
      COMP_ONLY: pointCard(snapshot, "COMP_ONLY"),
      H2H: pointCard(snapshot, "H2H"),
    };
  });

  // 세부 패널
  const rankingRows = (data.neutralBrandRanking?.rows ?? []).slice(0, 5).map((row) => ({
    rank: row.rank,
    brand: row.brand,
    share: row.share,
    isOurs: row.is_ours,
  }));
  const previousOurRank =
    previous?.leaders?.find(
      (leader) => leader.category_code === "NEUTRAL" && leader.is_ours,
    )?.our_rank ?? null;

  // 회차별 브랜드 점유 멀티라인 — 스냅샷 leaders(상위 5 박제) + 현재 랭킹.
  // 브랜드 축은 "가장 최근에 데이터가 있는 시점"의 순위 기준 상위 4 + 우리.
  const shareBySnapshot: Array<Map<string, { share: number; isOurs: boolean }>> = [
    ...history.map((snapshot) => {
      const map = new Map<string, { share: number; isOurs: boolean }>();
      for (const leader of snapshot.leaders ?? []) {
        if (leader.category_code === "NEUTRAL") {
          map.set(leader.brand, { share: leader.share, isOurs: leader.is_ours });
        }
      }
      return map;
    }),
    new Map(
      rankingRows.map((row) => [row.brand, { share: row.share, isOurs: row.isOurs }]),
    ),
  ];
  const latestWithData = [...shareBySnapshot].reverse().find((map) => map.size > 0);
  const trendBrands: string[] = [];
  if (latestWithData) {
    const ours = Array.from(latestWithData.entries()).find(([, v]) => v.isOurs)?.[0];
    for (const [brand] of Array.from(latestWithData.entries()).sort(
      (a, b) => b[1].share - a[1].share,
    )) {
      if (trendBrands.length >= (ours && !trendBrands.includes(ours) ? 4 : 5)) break;
      trendBrands.push(brand);
    }
    if (ours && !trendBrands.includes(ours)) trendBrands.push(ours);
  }
  const shareTrend: CeoShareTrend = {
    labels: snapshotTimes.map((time) => time.label),
    series: trendBrands.map((brand) => ({
      brand,
      isOurs: Boolean(
        shareBySnapshot.find((map) => map.get(brand))?.get(brand)?.isOurs,
      ),
      values: shareBySnapshot.map((map) => map.get(brand)?.share ?? null),
    })),
  };

  // 경쟁사별 스파크라인 — 운영 진단과 동일한 회차 추이 로더 재사용.
  // 추이 로더의 라이브 시점 키("current")를 실제 날짜 라벨로 치환한다.
  const displayLabel = (label: string): string =>
    label === "current" || label === "현재" ? currentLabel : label;
  const sparkFrom = (
    points: Array<{ label: string; value: number; n: number }>,
  ): CeoSparkPoint[] =>
    points.map((p) => ({ label: displayLabel(p.label), value: p.value, n: p.n }));
  let compTrends: Record<string, Array<{ label: string; value: number; n: number }>> = {};
  let h2hTrendMap: Record<string, CeoSparkPoint[]> = {};
  try {
    compTrends = await loadCompCompetitorTrends(
      data.dir,
      data.compOnlyByCompetitor ?? [],
      data.auditMetadata?.audit_end,
    );
  } catch (error) {
    console.error("[ceo-home] comp trend load failed", error);
  }
  try {
    const h2hTrends = await loadH2HCompetitorTrends(
      data.dir,
      data.h2hByCompetitor ?? [],
      data.auditMetadata?.audit_end,
    );
    h2hTrendMap = Object.fromEntries(
      Object.entries(h2hTrends).map(([competitor, points]) => [
        competitor,
        points.map((p) => ({
          label: displayLabel(p.label),
          value: p.total > 0 ? (p.wins / p.total) * 100 : 0,
          n: p.total,
        })),
      ]),
    );
  } catch (error) {
    console.error("[ceo-home] h2h trend load failed", error);
  }

  const brandOnlyRows = data.byPrompt.filter(
    (row) => row.category_code.toUpperCase() === "BRAND_ONLY",
  );
  const insufficientHistory = await loadInsufficientTrend(data.dir);
  const brandOnlyAgg = brandOnlyRows.reduce(
    (acc, row) => ({
      positive: acc.positive + row.positive_count,
      neutral: acc.neutral + row.neutral_count,
      negative: acc.negative + row.negative_count,
      insufficient: acc.insufficient + row.insufficient_info_count,
      total:
        acc.total +
        row.positive_count +
        row.neutral_count +
        row.negative_count +
        row.insufficient_info_count,
    }),
    { positive: 0, neutral: 0, negative: 0, insufficient: 0, total: 0 },
  );

  const panels: CeoDetailPanels = {
    neutralRanking: {
      rows: rankingRows,
      ourRank: data.neutralBrandRanking?.our_brand_rank ?? null,
      previousOurRank,
      shareTrend,
    },
    brandOnly: {
      ...brandOnlyAgg,
      insufficientTrend: [
        ...insufficientHistory.filter((point) => point.label !== currentLabel),
        ...(brandOnlyAgg.total > 0
          ? [{
              label: currentLabel,
              value: (brandOnlyAgg.insufficient / brandOnlyAgg.total) * 100,
              n: brandOnlyAgg.total,
            }]
          : []),
      ],
    },
    compOnlyRank: {
      ourRank: data.compOnlyBrandRanking?.our_brand_rank ?? null,
      previousOurRank:
        previous?.leaders?.find(
          (leader) => leader.category_code === "COMP_ONLY" && leader.is_ours,
        )?.our_rank ?? null,
    },
    compOnly: (data.compOnlyByCompetitor ?? [])
      .map((row) => ({
        competitor: row.target_competitor,
        appearedRate: row.surfaced_rate + row.co_mentioned_rate,
        total: row.total_rows,
        trend: sparkFrom(compTrends[row.target_competitor] ?? []),
      }))
      .sort((a, b) => b.total - a.total)
      .slice(0, 6),
    h2h: (data.h2hByCompetitor ?? [])
      .map((row) => ({
        competitor: row.target_competitor,
        wins: row.wins,
        losses: row.losses,
        draws: row.draws,
        trend: h2hTrendMap[row.target_competitor] ?? [],
      }))
      .sort((a, b) => b.wins + b.losses + b.draws - (a.wins + a.losses + a.draws))
      .slice(0, 6),
  };

  const metadata = data.auditMetadata;
  const totalCalls =
    metadata?.total_calls ||
    (metadata ? metadata.total_prompts * metadata.repeat_count : 0);
  const scaleLine =
    metadata && totalCalls > 0
      ? `이번 회차 AI에 ${totalCalls.toLocaleString("ko-KR")}회 질문 · ${(metadata.total_responses || totalCalls).toLocaleString("ko-KR")}개 응답 분석`
      : "";

  const workLogs = await listWorkLogs(brand, 10).catch(() => []);
  const aiTraffic = await loadAiTraffic(data.dir);

  // 월별 발행 건수 — 첫 발행 월부터 이번 달까지(최대 8칸). 발행 전 브랜드는 최근 3개월.
  const now = new Date();
  const publicationDates = publications
    .map((publication) => new Date(publication.publishedAt))
    .filter((date) => !Number.isNaN(date.getTime()));
  // 시작 월(첫 발행 월, 없으면 이번 달)부터 고정 6칸 — 아직 오지 않은 달은 0으로 표시.
  const earliest = publicationDates.length
    ? new Date(Math.min(...publicationDates.map((date) => date.getTime())))
    : now;
  const months: Array<{ label: string; count: number; key: string }> = [];
  for (let step = 0; step < 6; step++) {
    const date = new Date(earliest.getFullYear(), earliest.getMonth() + step, 1);
    months.push({
      label: `${date.getMonth() + 1}월`,
      key: `${date.getFullYear()}-${date.getMonth()}`,
      count: 0,
    });
  }
  for (const date of publicationDates) {
    const key = `${date.getFullYear()}-${date.getMonth()}`;
    const slot = months.find((month) => month.key === key);
    if (slot) slot.count += 1;
  }
  const publishing = {
    hasPublications: publicationDates.length > 0,
    promptCount: data.byPrompt.length,
    promptsByCategory: CEO_METRICS.map(({ code }) => ({
      code,
      count: data.byPrompt.filter(
        (row) => row.category_code.toUpperCase() === code,
      ).length,
    })),
    months: months.map(({ label, count }) => ({ label, count })),
  };

  return {
    brandName: data.summary?.brand_name || brand,
    auditLabel: `${currentLabel} 감사 기준 · ${points.length}회차 누적`,
    scaleLine,
    tiles,
    points,
    panels,
    contents,
    workLogs,
    nextContentTitle,
    aiTraffic,
    citations: buildCeoCitations(data.citationSummary),
    publishing,
  };
}

/**
 * 가치 축 어필 현황 — v8 질문셋(축 태그)부터, 이전 산출물이면 null.
 * 관측 미달 축은 "측정 중"으로 강등. 앞으로 할 일(plan) 화면의 "왜" 섹션이 소비한다.
 */
export async function buildCeoValueAxes(
  brand: string,
  byPrompt: ByPrompt[],
): Promise<CeoAxisAppeal[] | null> {
  try {
    const scoreboard = buildAxisScoreboard(
      byPrompt,
      resolveValueAxes(await getValueAxes(brand)),
    );
    if (scoreboard.rows.length === 0) return null;
    return scoreboard.rows
      .map((row) => ({
        label: row.label,
        kind: row.kind === "brand" ? ("brand" as const) : ("universal" as const),
        rate:
          row.neutralRecommend.denom >= AXIS_MIN_OBSERVATIONS
            ? Math.round(row.neutralRecommend.ci.point * 1000) / 10
            : null,
        count: row.neutralRecommend.count,
        denom: row.neutralRecommend.denom,
        weak: row.weak,
      }))
      .sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1));
  } catch (error) {
    console.error("[ceo-plan] value axis appeal unavailable", error);
    return null;
  }
}

/**
 * 인용 출처 지형 압축 — 전체 /sources 요약을 사장님용으로 상위 5개씩만.
 * 자사 도메인은 순위 밖이어도 반드시 포함하고, 해석 문장은 작업 연결로 끝낸다.
 */
export function buildCeoCitations(summary: CitationSummary | null): CeoCitations | null {
  if (!summary || summary.totalCitations <= 0) return null;

  const channels = summary.buckets
    .filter((bucket) => bucket.count > 0)
    .slice(0, 5)
    .map((bucket) => ({
      label: bucket.label,
      count: bucket.count,
      pct: bucket.pct,
    }));

  const domains = summary.topDomains.slice(0, 5).map((row) => ({
    domain: row.domain,
    count: row.count,
    isOurs: row.affiliation === "owned",
  }));
  if (!domains.some((row) => row.isOurs)) {
    const ownRow = summary.topDomains.find(
      (row) => row.affiliation === "owned",
    );
    if (ownRow) {
      domains.push({ domain: ownRow.domain, count: ownRow.count, isOurs: true });
    }
  }

  const ownedShare = Math.round(summary.ownedShare * 10) / 10;
  const topChannels = channels.slice(0, 2).map((channel) => channel.label);
  const interpretation =
    topChannels.length > 0
      ? `AI는 ${topChannels.join("·")} 자료를 주로 참고했고, 자사 공식 자료의 비중은 ${ownedShare}%입니다. 저희 콘텐츠 발행이 이 비중을 늘리는 작업입니다.`
      : `자사 공식 자료의 인용 비중은 ${ownedShare}%입니다. 저희 콘텐츠 발행이 이 비중을 늘리는 작업입니다.`;

  return {
    total: summary.totalCitations,
    ownedShare,
    interpretation,
    channels,
    domains,
  };
}
