import type { ByPrompt } from "@/types";
import { wilsonCI95, type WilsonCI } from "../stats";
import type { ResolvedValueAxis } from "./contracts";

/**
 * 가치 축별 성적표 — by_prompt(v8, value_axis 태그) 를 축 단위로 집계한다.
 *
 * 원칙(4유형 구조 합의): 유형이 다른 지표를 하나로 합산하지 않는다.
 * 축 행 안에서도 NEUTRAL 추천률 / BRAND_ONLY 긍정률 / H2H 승패 /
 * COMP_ONLY 대안 등장률을 분리해 두고, 각 지표에 관측수 n 을 병기한다.
 * 대표 지표(주력)는 NEUTRAL 추천률 하나만 쓴다 — 사장님 화면의 한 컷도 이것.
 */

export interface AxisMetric {
  count: number;
  denom: number;
  ci: WilsonCI;
}

export interface AxisScoreboardRow {
  axisId: string;
  label: string;
  kind: "universal" | "brand" | "unknown";
  promptCount: number;
  /** 축 전체 관측(runs) 합 — 유형 불문 표본 크기 감각용 */
  totalRuns: number;
  /** 주력: NEUTRAL 질문에서 AI가 우리를 추천한 비율 */
  neutralRecommend: AxisMetric;
  /** BRAND_ONLY 긍정 답변률 */
  brandPositive: AxisMetric;
  /** H2H 승-무-패 */
  h2h: { wins: number; draws: number; losses: number; observed: number };
  /** COMP_ONLY 에서 대안으로 등장(surfaced+co_mentioned)한 비율 */
  compSurface: AxisMetric;
  /** 축 성적이 열세인지 — 약한 축 우선 정렬의 기준 */
  weak: boolean;
}

export interface AxisScoreboard {
  rows: AxisScoreboardRow[];
  /** value_axis 태그가 없는(구버전) 프롬프트 수 — 0이 아니면 화면에 명시 */
  untaggedPrompts: number;
}

/** 사장님 화면 등에서 "측정 중" 처리 기준 — 주력 지표 관측 최소치. */
export const AXIS_MIN_OBSERVATIONS = 12;

function metric(count: number, denom: number): AxisMetric {
  return { count, denom, ci: wilsonCI95(count, denom) };
}

export function buildAxisScoreboard(
  byPrompt: ByPrompt[],
  axes: ResolvedValueAxis[],
): AxisScoreboard {
  const byAxis = new Map<string, ByPrompt[]>();
  let untagged = 0;
  for (const row of byPrompt) {
    const axisId = (row.value_axis ?? "").trim();
    if (!axisId) {
      untagged += 1;
      continue;
    }
    const group = byAxis.get(axisId) ?? [];
    group.push(row);
    byAxis.set(axisId, group);
  }

  const known = new Map(axes.map((axis) => [axis.id, axis]));
  const rows: AxisScoreboardRow[] = [];
  for (const [axisId, group] of byAxis) {
    const axis = known.get(axisId);
    const of = (code: string) =>
      group.filter((row) => row.category_code.toUpperCase() === code);

    const neutral = of("NEUTRAL");
    const neutralRuns = neutral.reduce((sum, row) => sum + row.runs, 0);
    const neutralReco = neutral.reduce(
      (sum, row) => sum + row.recommendation_count,
      0,
    );

    const brandOnly = of("BRAND_ONLY");
    const brandRuns = brandOnly.reduce((sum, row) => sum + row.runs, 0);
    const brandPositive = brandOnly.reduce(
      (sum, row) => sum + row.positive_count,
      0,
    );

    const h2h = of("H2H");
    const wins = h2h.reduce((sum, row) => sum + row.wins, 0);
    const draws = h2h.reduce((sum, row) => sum + row.draws, 0);
    const losses = h2h.reduce((sum, row) => sum + row.losses, 0);

    const compOnly = of("COMP_ONLY");
    const compRuns = compOnly.reduce((sum, row) => sum + row.runs, 0);
    const compSurfaced = compOnly.reduce(
      (sum, row) => sum + row.surfaced_count + row.co_mentioned_count,
      0,
    );

    const neutralMetric = metric(neutralReco, neutralRuns);
    const h2hObserved = wins + draws + losses;
    rows.push({
      axisId,
      label: axis?.label ?? axisId,
      kind: axis?.kind ?? "unknown",
      promptCount: group.length,
      totalRuns: group.reduce((sum, row) => sum + row.runs, 0),
      neutralRecommend: neutralMetric,
      brandPositive: metric(brandPositive, brandRuns),
      h2h: { wins, draws, losses, observed: h2hObserved },
      compSurface: metric(compSurfaced, compRuns),
      // 열세 판정: 주력(NEUTRAL 추천) 부진 또는 H2H 전패 — 표본이 있어야만 판정
      weak:
        (neutralMetric.denom > 0 && neutralMetric.ci.point < 0.1) ||
        (h2hObserved > 0 && wins === 0),
    });
  }

  // 약한 축 우선: weak → 주력 추천률 오름차순 → 관측 많은 순
  rows.sort((a, b) => {
    if (a.weak !== b.weak) return a.weak ? -1 : 1;
    const aPoint = a.neutralRecommend.denom > 0 ? a.neutralRecommend.ci.point : 1;
    const bPoint = b.neutralRecommend.denom > 0 ? b.neutralRecommend.ci.point : 1;
    if (aPoint !== bPoint) return aPoint - bPoint;
    return b.totalRuns - a.totalRuns;
  });
  return { rows, untaggedPrompts: untagged };
}
