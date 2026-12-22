import { compactFromIso, compactToLabel, type PromptTrendPoint } from "./prompt";
import type { Snapshot } from "../report/history";

// 중립 카테고리 카드의 회차 추이 — 상세 프롬프트 추이와 동일한 컴포넌트(PromptMetricsTrend)를
// 재사용한다. 데이터 출처는 history/<ts>/snapshot.json 의 category_cards(NEUTRAL) + 라이브 현재 카드.
// 스냅샷에는 언급(primary)·추천(secondary) 값만 박제되므로 두 지표만 추이로 제공한다.
const NEUTRAL = "NEUTRAL";

export const NEUTRAL_TREND_METRICS = [
  { key: "mention", label: "언급" },
  { key: "recommendation", label: "추천" },
] as const;

export type NeutralTrendMetricKey = (typeof NEUTRAL_TREND_METRICS)[number]["key"];

// 카드(스냅샷 또는 라이브 CategoryCard)에서 한 지표의 {값, 성공수, 표본수}를 뽑는다.
// 보정 분모(effective_denom)가 있으면 유효 응답 기준, 없으면 원본 기준 — NeutralDetail 과 동일.
// 스냅샷에는 추천(secondary)의 count 가 없어 rate×denom 으로 복원한다(rate=count/denom 이라 정확).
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

export function neutralMetricPoint(
  card: CardLike,
  metric: NeutralTrendMetricKey,
): { value: number; successes: number; n: number } {
  const eff = (card.effective_denom ?? 0) > 0;
  const denom = eff
    ? card.effective_denom ?? 0
    : card.primary_metric_denom || card.total_rows || 0;

  if (metric === "mention") {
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

// 과거 박제(snapshot.json) + 라이브 현재 카드를 합쳐 지표별 시리즈를 만든다. 현재가 가장 오른쪽 점.
export function buildNeutralTrends(
  history: Snapshot[],
  current: CardLike | undefined,
  auditEnd: string | null | undefined,
): Record<string, PromptTrendPoint[]> {
  const liveTs = compactFromIso(auditEnd) ?? "current";
  const out: Record<string, PromptTrendPoint[]> = {};

  for (const { key } of NEUTRAL_TREND_METRICS) {
    const points: PromptTrendPoint[] = [];
    for (const snap of history) {
      if (snap.timestamp === liveTs) continue; // 같은 시점 박제는 라이브로 대체
      const card = snap.category_cards.find((c) => c.category_code === NEUTRAL);
      if (!card) continue;
      const m = neutralMetricPoint(card, key);
      points.push({
        timestamp: snap.timestamp,
        label: compactToLabel(snap.timestamp),
        value: m.value,
        successes: m.successes,
        n: m.n,
      });
    }
    if (current) {
      const m = neutralMetricPoint(current, key);
      points.push({
        timestamp: liveTs,
        label: compactToLabel(liveTs),
        value: m.value,
        successes: m.successes,
        n: m.n,
      });
    }
    points.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    out[key] = points;
  }
  return out;
}
