import { compactFromIso, compactToLabel, type PromptTrendPoint } from "./prompt";
import type { Snapshot } from "../report/history";

// 4유형 카테고리 카드의 핵심 지표 회차 추이 — NeutralDetail 의 buildNeutralTrends 를
// 임의 category_code 로 일반화한 버전. 데이터 출처는 history/<ts>/snapshot.json 의
// category_cards + 라이브 현재 카드(가장 오른쪽 점).
//
// 유형별 primary 지표(05_aggregate_dashboard.py 기준):
//   BRAND_ONLY = 긍정 비율, COMP_ONLY = 노출률(단독+공동), H2H = 승률, NEUTRAL = 언급률
type CardLike = {
  primary_metric_value?: number;
  primary_metric_count?: number;
  // 스냅샷(W2 분산 전파 필드 추가 이후)은 null 일 수 있음 — `||` 폴백으로 흡수.
  primary_metric_denom?: number | null;
  total_rows?: number;
  secondary_metric_value?: number;
  secondary_metric_count?: number;
  secondary_metric_denom?: number;
  effective_denom?: number;
  effective_primary_value?: number;
  effective_primary_count?: number;
  effective_secondary_value?: number;
  effective_secondary_count?: number;
};

// 보정 분모(effective_denom)가 있으면 유효 응답 기준, 없으면 원본 기준.
// 스냅샷에는 secondary count 가 없어 rate×denom 으로 복원한다(rate=count/denom 이라 정확).
function metricPoint(
  card: CardLike,
  which: "primary" | "secondary",
): { value: number; successes: number; n: number } {
  const eff = (card.effective_denom ?? 0) > 0;
  const denom = eff
    ? card.effective_denom ?? 0
    : card.primary_metric_denom || card.total_rows || 0;

  if (which === "primary") {
    const value = eff ? card.effective_primary_value ?? 0 : card.primary_metric_value ?? 0;
    const successes = eff ? card.effective_primary_count ?? 0 : card.primary_metric_count ?? 0;
    return { value, successes, n: denom };
  }

  const value = eff ? card.effective_secondary_value ?? 0 : card.secondary_metric_value ?? 0;
  const directCount = eff ? card.effective_secondary_count : card.secondary_metric_count;
  const successes =
    directCount !== undefined && directCount > 0
      ? directCount
      : Math.round((value / 100) * denom);
  return { value, successes, n: denom };
}

export function buildCategoryMetricTrend(
  history: Snapshot[],
  current: CardLike | undefined,
  auditEnd: string | null | undefined,
  categoryCode: string,
  which: "primary" | "secondary" = "primary",
): PromptTrendPoint[] {
  const liveTs = compactFromIso(auditEnd) ?? "current";
  const points: PromptTrendPoint[] = [];

  for (const snap of history) {
    if (snap.timestamp === liveTs) continue; // 같은 시점 박제는 라이브로 대체
    const card = snap.category_cards.find((c) => c.category_code === categoryCode);
    if (!card) continue;
    const m = metricPoint(card, which);
    points.push({
      timestamp: snap.timestamp,
      label: compactToLabel(snap.timestamp),
      value: m.value,
      successes: m.successes,
      n: m.n,
    });
  }

  if (current) {
    const m = metricPoint(current, which);
    points.push({
      timestamp: liveTs,
      label: compactToLabel(liveTs),
      value: m.value,
      successes: m.successes,
      n: m.n,
    });
  }

  points.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return points;
}
