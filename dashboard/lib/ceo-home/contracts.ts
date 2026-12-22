// 사장님 홈의 클라이언트-서버 공유 타입·상수. 서버 전용 의존(fs 등) 금지 —
// CeoStoryBoard("use client")가 직접 임포트한다.

export type CeoMetricCode = "NEUTRAL" | "BRAND_ONLY" | "COMP_ONLY" | "H2H";

/** 사장님 홈 인용 출처 지형 — 성과 지표가 아니라 "AI가 참고하는 자료" 가이드. */
export interface CeoCitations {
  /** 표본 병기용 총 인용 건수 */
  total: number;
  /** 자사(공식 도메인) 인용 비중 % */
  ownedShare: number;
  /** 접힌 헤더에 보여줄 해석 한 문장 — 끝은 항상 작업 연결 */
  interpretation: string;
  channels: Array<{ label: string; count: number; pct: number }>;
  domains: Array<{ domain: string; count: number; isOurs: boolean }>;
}

export const CEO_METRICS: Array<{
  code: CeoMetricCode;
  label: string;
  question: string;
  color: string;
}> = [
  {
    code: "NEUTRAL",
    label: "추천받고 있는가",
    question: "브랜드 이름 없이 물었을 때 AI가 우리를 답에 올린 비율",
    color: "#3b82f6",
  },
  {
    code: "BRAND_ONLY",
    label: "평판은 좋은가",
    question: "우리를 콕 집어 물었을 때 긍정적으로 답한 비율",
    color: "#8b5cf6",
  },
  {
    code: "COMP_ONLY",
    label: "경쟁에 뺏기지 않는가",
    question: "경쟁사를 찾는 질문에 우리가 대안으로 등장한 비율",
    color: "#14b8a6",
  },
  {
    code: "H2H",
    label: "붙으면 이기는가",
    question: "경쟁사와 직접 비교했을 때 우리가 우세한 비율",
    color: "#ef4444",
  },
];

/**
 * 사장님용 가치 축 어필 한 줄 — 주력 지표(중립 추천률) 하나만 쓴다.
 * 관측이 기준 미달이면 rate=null 로 "측정 중" 처리(상시숫자=약속 원칙).
 */
export interface CeoAxisAppeal {
  label: string;
  kind: "universal" | "brand";
  rate: number | null;
  count: number;
  denom: number;
  weak: boolean;
}

export interface CeoTile {
  code: CeoMetricCode;
  value: number | null;
  delta: number | null;
  count: number;
  denom: number;
}

export interface CeoTrendPoint {
  label: string;
  publishedCount: number;
  publishedTitles: string[];
  NEUTRAL: number | null;
  BRAND_ONLY: number | null;
  COMP_ONLY: number | null;
  H2H: number | null;
}

export interface CeoRankingRow {
  rank: number;
  brand: string;
  share: number;
  isOurs: boolean;
}

/** 스파크라인 한 점 — 회차 시점의 값(%)과 표본수. */
export interface CeoSparkPoint {
  label: string;
  value: number;
  n: number;
}

/** 회차별 브랜드 점유 멀티라인 — 우리 선은 굵게, 경쟁 선은 얇게. */
export interface CeoShareTrend {
  labels: string[];
  series: Array<{ brand: string; isOurs: boolean; values: Array<number | null> }>;
}

export interface CeoDetailPanels {
  neutralRanking: {
    rows: CeoRankingRow[];
    ourRank: number | null;
    previousOurRank: number | null;
    shareTrend: CeoShareTrend;
  };
  brandOnly: {
    positive: number;
    neutral: number;
    negative: number;
    insufficient: number;
    total: number;
    /** 회차별 정보부족 비율 추이 — "콘텐츠가 공백을 메우고 있다" 서사용. */
    insufficientTrend: CeoSparkPoint[];
  };
  /** 대안 후보 순위(대안 질문판 브랜드 랭킹)에서 우리 위치 — 패널 상단 한 줄용. */
  compOnlyRank: {
    ourRank: number | null;
    previousOurRank: number | null;
  };
  compOnly: Array<{
    competitor: string;
    appearedRate: number;
    total: number;
    trend: CeoSparkPoint[];
  }>;
  h2h: Array<{
    competitor: string;
    wins: number;
    losses: number;
    draws: number;
    trend: CeoSparkPoint[];
  }>;
}
