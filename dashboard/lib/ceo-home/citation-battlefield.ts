import type { ByPrompt } from "@/types";
import type { CitationAxisStat } from "../citations";
import { AXIS_MIN_OBSERVATIONS, buildAxisScoreboard } from "../value-axes/report";
import { getValueAxes } from "../value-axes";
import { resolveValueAxes, type ResolvedValueAxis } from "../value-axes/contracts";

/**
 * 축별 인용 전장 — "각 가치 축의 근거 자료 지면을 누가 깔았나" (앞으로 할 일 화면).
 *
 * 합의 규칙(2026-07-29 시안 확정):
 * - 카운트 = 최종 인용 발생 횟수 (URL 고유 수 아님 — 반복 인용의 지배력을 희석하지 않는다).
 * - 주체 분류 불가 인용은 비율에서 제외하고 excludedUnclassified 로 투명하게 표기.
 * - 정렬 = 경쟁 점유 내림차순(급한 전장부터), 관측 부족(n<10) 축은 강등해 뒤로.
 * - '공략 우선' 배지 = 경쟁 점유 최고 축(≥50%). 단 축 성적이 실측으로 확실히 강하면 제외.
 * - 결론 문장 = 자사 점유 최고 축과 경쟁 점유 최고 축을 잇는 강점-공백 서사 하나.
 */

/** 축 비율을 상시 표기하는 최소 인용 발생 횟수 — 미만이면 "관측 부족" 강등. */
export const BATTLEFIELD_MIN_CITATIONS = 10;

export interface CeoAxisBattleForm {
  label: string;
  count: number;
  pct: number;
}

export interface CeoAxisBattleRow {
  axisId: string;
  label: string;
  kind: "universal" | "brand" | "unknown";
  /** 주체 분류된 최종 인용 발생 횟수 (비율 분모) */
  n: number;
  ours: number;
  competitor: number;
  neutral: number;
  oursPct: number;
  compPct: number;
  neutralPct: number;
  insufficient: boolean;
  /** 경쟁 점령 + 성적 열세가 겹치는 공략 지점 */
  priority: boolean;
  /** 이 축 인용의 콘텐츠 형태 상위 (축 클릭 → 형태 필터) */
  forms: CeoAxisBattleForm[];
}

export interface CeoCitationBattlefield {
  rows: CeoAxisBattleRow[];
  /** 전 축 합산 형태 분포 — 기본(축 미선택) 표시 */
  totalForms: CeoAxisBattleForm[];
  story: {
    strongLabel: string;
    strongOursPct: number;
    weakLabel: string;
    weakCompPct: number;
  } | null;
  excludedUnclassified: number;
}

export async function buildCeoCitationBattlefield(
  brand: string,
  byPrompt: ByPrompt[],
  axisStats: CitationAxisStat[] | null | undefined,
): Promise<CeoCitationBattlefield | null> {
  if (!axisStats || axisStats.length === 0) return null;

  let resolved: ResolvedValueAxis[] = [];
  try {
    resolved = resolveValueAxes(await getValueAxes(brand));
  } catch (error) {
    console.error("[citation-battlefield] value axes unavailable", error);
  }
  const known = new Map(resolved.map((axis) => [axis.id, axis]));
  const scoreByAxis = new Map(
    buildAxisScoreboard(byPrompt, resolved).rows.map((row) => [row.axisId, row]),
  );

  const rows: CeoAxisBattleRow[] = axisStats.map((stat) => {
    const axis = known.get(stat.axisId);
    const pct = (value: number) => (stat.n > 0 ? (value / stat.n) * 100 : 0);
    return {
      axisId: stat.axisId,
      label: axis?.label ?? stat.axisId,
      kind: axis ? axis.kind : "unknown",
      n: stat.n,
      ours: stat.ours,
      competitor: stat.competitor,
      neutral: stat.neutral,
      oursPct: pct(stat.ours),
      compPct: pct(stat.competitor),
      neutralPct: pct(stat.neutral),
      insufficient: stat.n < BATTLEFIELD_MIN_CITATIONS,
      priority: false,
      forms: stat.forms
        .map((form) => ({ label: form.label, count: form.count, pct: pct(form.count) }))
        .slice(0, 4),
    };
  });

  rows.sort((a, b) => {
    if (a.insufficient !== b.insufficient) return a.insufficient ? 1 : -1;
    return b.compPct - a.compPct || b.n - a.n;
  });

  // '공략 우선' — 경쟁 점유 최고 축(정렬상 첫 충분 행). 축 성적(NEUTRAL 추천률)이
  // 실측 표본을 채우고도 강하면 이미 이기고 있는 전장이므로 배지를 붙이지 않는다.
  const top = rows.find((row) => !row.insufficient);
  if (top && top.compPct >= 50) {
    const score = scoreByAxis.get(top.axisId);
    const measuredStrong = Boolean(
      score &&
        score.neutralRecommend.denom >= AXIS_MIN_OBSERVATIONS &&
        !score.weak &&
        score.neutralRecommend.ci.point >= 0.5,
    );
    if (!measuredStrong) top.priority = true;
  }

  const sufficient = rows.filter((row) => !row.insufficient);
  let story: CeoCitationBattlefield["story"] = null;
  if (sufficient.length >= 2) {
    const strong = [...sufficient].sort((a, b) => b.oursPct - a.oursPct)[0];
    const weak = sufficient[0]; // 정렬상 경쟁 점유 최고
    if (strong.axisId !== weak.axisId) {
      story = {
        strongLabel: strong.label,
        strongOursPct: strong.oursPct,
        weakLabel: weak.label,
        weakCompPct: weak.compPct,
      };
    }
  }

  // 전 축 합산 형태 분포 — 축별 상위 형태의 합산이라 근사치지만, 가이드 용도로 충분.
  const formTotals = new Map<string, { label: string; count: number }>();
  let totalN = 0;
  for (const stat of axisStats) {
    totalN += stat.n;
    for (const form of stat.forms) {
      const current = formTotals.get(form.key) ?? { label: form.label, count: 0 };
      current.count += form.count;
      formTotals.set(form.key, current);
    }
  }
  const totalForms = Array.from(formTotals.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 4)
    .map((form) => ({
      label: form.label,
      count: form.count,
      pct: totalN > 0 ? (form.count / totalN) * 100 : 0,
    }));

  return {
    rows,
    totalForms,
    story,
    excludedUnclassified: axisStats.reduce((sum, stat) => sum + stat.unclassified, 0),
  };
}
