// 프롬프트 행의 "핵심 지표"와 "심각도" — 테이블/상세가 공유하는 단일 출처.
// 유형마다 성공의 정의가 다르므로(중립=추천, 경쟁대안=소환, 직접비교=승, 브랜드=긍정),
// 핵심 지표도 유형별로 다르고 심각도 임계값도 유형별로 다르다.
import type { ByPrompt } from "@/types";

export type CoreMetric = {
  label: string;
  value: number; // 퍼센트 (0~100)
  successes: number;
  n: number;
  tone: "default" | "win";
};

export function coreMetric(r: ByPrompt): CoreMetric {
  switch (r.category_code) {
    case "BRAND_ONLY": // 브랜드 긍정 → 우리를 지목한 질문에서 우호적으로 답하느냐
      return {
        label: "긍정률",
        value: r.runs > 0 ? (r.positive_count / r.runs) * 100 : 0,
        successes: r.positive_count,
        n: r.runs,
        tone: "default",
      };
    case "COMP_ONLY": // 경쟁사 대안 → 경쟁사 지목 시 우리가 대안으로 소환되느냐
      return {
        label: "소환률",
        value: r.runs > 0 ? (r.surfaced_count / r.runs) * 100 : 0,
        successes: r.surfaced_count,
        n: r.runs,
        tone: "default",
      };
    case "H2H": { // 직접 비교 → 정면 비교 전적
      const decided = r.wins + r.losses + r.draws;
      return {
        label: "승률",
        value: decided > 0 ? (r.wins / decided) * 100 : 0,
        successes: r.wins,
        n: decided,
        tone: "win",
      };
    }
    case "NEUTRAL": // 중립 → 무프롬프트 추천 (GEO 본질)
    default:
      return {
        label: "추천률",
        value: r.recommendation_rate,
        successes: r.recommendation_count,
        n: r.runs,
        tone: "default",
      };
  }
}

// ── 지표 레지스트리 ────────────────────────────────────────────────
// 미니지표(클릭 가능) + 지표별 추이가 공유하는 단일 출처.
// 각 지표는 ByPrompt(현재 또는 과거 스냅샷 행) 하나로 {value%, successes, n} 을 계산.
export type MetricComputor = (r: ByPrompt) => { value: number; successes: number; n: number };

export const METRIC_COMPUTORS: Record<string, { label: string; compute: MetricComputor }> = {
  mention: {
    label: "언급률",
    compute: (r) => ({ value: r.mention_rate, successes: r.mention_count, n: r.runs }),
  },
  recommendation: {
    label: "추천률",
    compute: (r) => ({ value: r.recommendation_rate, successes: r.recommendation_count, n: r.runs }),
  },
  top3: {
    label: "Top-3 비율",
    compute: (r) => ({ value: r.top3_rate, successes: r.top3_count, n: r.runs }),
  },
  top1: {
    label: "Top-1 비율",
    compute: (r) => ({ value: r.top1_rate, successes: r.top1_count, n: r.runs }),
  },
  surfaced: {
    label: "소환률",
    compute: (r) => ({
      value: r.runs > 0 ? (r.surfaced_count / r.runs) * 100 : 0,
      successes: r.surfaced_count,
      n: r.runs,
    }),
  },
  winrate: {
    label: "승률",
    compute: (r) => {
      const decided = r.wins + r.losses + r.draws;
      return { value: decided > 0 ? (r.wins / decided) * 100 : 0, successes: r.wins, n: decided };
    },
  },
  positive: {
    label: "긍정률",
    compute: (r) => ({
      value: r.runs > 0 ? (r.positive_count / r.runs) * 100 : 0,
      successes: r.positive_count,
      n: r.runs,
    }),
  },
  // 역방향 지표(낮을수록 좋음): AI가 "정보가 부족하다"며 답을 못 한 비율.
  // 높을수록 AI에 우리 브랜드 정보 footprint 가 부족하다는 GEO 공백 신호.
  insufficient_info: {
    label: "정보 부족률",
    compute: (r) => ({
      value: r.runs > 0 ? ((r.insufficient_info_count ?? 0) / r.runs) * 100 : 0,
      successes: r.insufficient_info_count ?? 0,
      n: r.runs,
    }),
  },
};

// 유형별로 노출할 지표 순서. NEUTRAL 은 사용자 요청 순서(언급→추천→Top-3→Top-1).
export function promptMetricKeys(categoryCode: string): string[] {
  switch (categoryCode) {
    // 브랜드 지목 질문은 언급률이 항상 ~100%(천장효과)라 클릭형 추이에서 제외하고
    // 가드레일(mentionGuardrail)로만 노출. 주력은 긍정률, 보조로 정보 부족률.
    case "BRAND_ONLY":
      return ["positive", "recommendation", "insufficient_info"];
    case "COMP_ONLY":
      return ["mention", "surfaced", "insufficient_info"];
    case "H2H":
      return ["mention", "winrate", "insufficient_info"];
    case "NEUTRAL":
    default:
      return ["mention", "recommendation", "top3", "top1", "insufficient_info"];
  }
}

// 추이 그래프 기본 선택 지표 = 유형별 핵심 지표.
export function defaultMetricKey(categoryCode: string): string {
  switch (categoryCode) {
    case "BRAND_ONLY":
      return "positive";
    case "COMP_ONLY":
      return "surfaced";
    case "H2H":
      return "winrate";
    case "NEUTRAL":
    default:
      return "recommendation";
  }
}

// 언급률 가드레일 — 브랜드 지목(BRAND_ONLY) 질문 전용.
// 우리를 직접 물은 질문이라 언급은 당연(≈100%)하므로 KPI가 아니라 "이탈 알람"으로 쓴다.
// broken = 100% 미만 → AI가 우리를 못 알아봤거나 다른 것과 혼동했다는 신호.
export type MentionGuardrail = { rate: number; count: number; n: number; broken: boolean };

export function mentionGuardrail(r: ByPrompt): MentionGuardrail {
  const n = r.runs;
  const count = r.mention_count ?? 0;
  return { rate: r.mention_rate, count, n, broken: n > 0 && count < n };
}

export type SeverityLevel = "critical" | "warn" | "good" | "unknown";

// 유형별 심각도 임계값 (핵심 지표 % 기준). [critical 상한, good 하한)
// 비즈니스 판단 — 여기 숫자만 바꾸면 색 경계가 전부 따라온다.
//   값 < crit  → 🔴 치명
//   crit ≤ 값 < good → 🟠 주의
//   값 ≥ good  → 🟢 양호
export const SEVERITY_THRESHOLDS: Record<string, { crit: number; good: number }> = {
  NEUTRAL: { crit: 10, good: 40 }, // 추천률: 자유경쟁에서 우리가 추천되는 비율
  COMP_ONLY: { crit: 15, good: 40 }, // 소환률: 경쟁사 물었을 때 대안으로 끼는 비율
  H2H: { crit: 40, good: 60 }, // 승률: 1:1 정면 비교 전적
  BRAND_ONLY: { crit: 50, good: 75 }, // 긍정률: 우리 지목 질문에서 우호적 응답 비율
};

// 표본이 이보다 작으면 점추정치를 단정하지 않는다(신뢰구간이 넓음).
export const LOW_SAMPLE_N = 10;

export function severityOf(r: ByPrompt): SeverityLevel {
  const m = coreMetric(r);
  if (m.n <= 0) return "unknown";
  const t = SEVERITY_THRESHOLDS[r.category_code] ?? SEVERITY_THRESHOLDS.NEUTRAL;
  if (m.value < t.crit) return "critical";
  if (m.value < t.good) return "warn";
  return "good";
}

// 숫자에 의미를 부여하는 한 줄 평가문 — 고객이 직접 해석하지 않아도 되게.
export function verdictText(r: ByPrompt): string {
  const level = severityOf(r);
  const VERDICTS: Record<string, Record<SeverityLevel, string>> = {
    NEUTRAL: {
      critical: "AI가 이 질문에서 우리를 거의 추천하지 않습니다",
      warn: "추천은 되지만 비중이 낮습니다",
      good: "이 질문에서 안정적으로 추천됩니다",
      unknown: "데이터가 부족해 판단할 수 없습니다",
    },
    COMP_ONLY: {
      critical: "경쟁사를 물으면 우리는 대안으로 거의 등장하지 않습니다",
      warn: "일부 응답에서만 대안으로 소환됩니다",
      good: "경쟁사 대안 탐색에서 우리가 잘 소환됩니다",
      unknown: "데이터가 부족해 판단할 수 없습니다",
    },
    H2H: {
      critical: "직접 비교에서 이 경쟁사에 밀립니다",
      warn: "직접 비교 전적이 팽팽합니다",
      good: "직접 비교에서 이 경쟁사를 앞섭니다",
      unknown: "승패가 가려진 응답이 없습니다",
    },
    BRAND_ONLY: {
      critical: "우리를 지목한 질문에서 우호적이지 않은 응답이 많습니다",
      warn: "우호적이지만 확신을 주지는 못합니다",
      good: "우리를 지목하면 우호적으로 설명합니다",
      unknown: "데이터가 부족해 판단할 수 없습니다",
    },
  };
  return (VERDICTS[r.category_code] ?? VERDICTS.NEUTRAL)[level];
}

export const SEVERITY_DOT: Record<SeverityLevel, string> = {
  critical: "bg-rose-500",
  warn: "bg-amber-500",
  good: "bg-teal-500",
  unknown: "bg-ink-300 dark:bg-ink-600",
};

export const SEVERITY_RANK: Record<SeverityLevel, number> = {
  critical: 0,
  warn: 1,
  good: 2,
  unknown: 3,
};
