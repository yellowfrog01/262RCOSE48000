/**
 * 병원 고객 화면 카피(순수). 규칙: 비율은 반드시 표본 수와 함께, 전문용어 금지, 개선을 약속하지 않는다.
 */
import type { CompareStatus, MonthlySummary, RateWithCi } from "./monthly-metrics";

export const CLINIC_ENGINE_LABEL: Record<string, string> = {
  openai: "ChatGPT",
  gemini: "Gemini",
  searchapi: "구글 AI 답변",
};

export const COMPARE_LABEL: Record<CompareStatus, string> = {
  first: "첫 측정",
  no_change: "변화 없음",
  up: "늘었음",
  down: "줄었음",
  unavailable: "비교할 수 없음",
};

/** 비율과 표본 수를 나눠 준다. 화면은 percent 를 크게 쓰고 count 를 바로 옆에 붙인다. 측정이 없으면 null. */
export function rateParts(r: RateWithCi): { percent: string; count: string } | null {
  if (!r.hasData) return null;
  return {
    percent: `${(r.point * 100).toFixed(1)}%`,
    count: `${r.n.toLocaleString("ko-KR")}번 중 ${r.successes.toLocaleString("ko-KR")}번`,
  };
}

export function mentionMeaning(questionCount: number): string {
  const asked = questionCount > 0 ? `${questionCount}개 질문을` : "질문을";
  return `AI에게 ${asked} 여러 번 물었을 때 답변에 병원 이름이 나온 비율입니다.`;
}

export const RECOMMEND_MEANING = "AI가 답변에서 가볼 만한 곳으로 꼽은 비율입니다.";

/** 진단 화면의 네 질문. 값이 무엇을 재는지 카드에 그대로 적는다. */
export const DIAGNOSIS_QUESTION = {
  mention: { label: "AI 답변에 나오는가", meaning: "병원 이름 없이 물었을 때 답변에 병원 이름이 나온 비율" },
  reputation: { label: "평판은 좋은가", meaning: "우리 병원 이름으로 물었을 때 병원을 좋게 말한 비율" },
  alternative: { label: "다른 병원을 찾을 때도 나오는가", meaning: "다른 병원 이름으로 물었을 때 우리 병원도 대안으로 나온 비율" },
  headToHead: { label: "직접 비교하면 어떤가", meaning: "다른 병원과 어디가 나은지 물었을 때 우리 병원을 꼽은 비율" },
} as const;

export const FEW_SAMPLES_LABEL = "표본 적음";

export function shortMonthLabel(month: string): string {
  return `${Number(month.split("-")[1])}월`;
}

export function monthLabel(month: string): string {
  const [y, m] = month.split("-");
  return `${y}년 ${Number(m)}월`;
}

export function partialNote(s: MonthlySummary): string | null {
  if (s.notMeasured || !s.partial) return null;
  if (s.runsMismatched > 0) return "질문 구성이 달라진 측정은 합치지 않고 가장 최근 구성의 결과만 보여 드립니다.";
  return "이 달은 측정이 한 번만 끝났습니다. 끝난 한 번의 결과만 보여 드립니다.";
}

export interface FaqItem {
  q: string;
  a: string;
}

export const DIAGNOSIS_FAQ: readonly FaqItem[] = [
  {
    q: "이 숫자는 어떻게 만들어졌나요?",
    a: "환자가 물을 법한 질문을 AI에게 한 달에 두 번, 15일 간격으로 물어봅니다. 이름이 나온 비율과 추천 비율은 병원 이름을 말하지 않은 질문만 세어 합산한 값입니다. 우리 병원이나 다른 병원 이름으로 물은 질문은 구역을 나눠 따로 보여 드립니다.",
  },
  {
    q: "제가 직접 물어보면 결과가 다른데요?",
    a: "AI는 같은 질문에도 매번 조금씩 다르게 답하고, 질문하는 사람의 지역과 표현에 따라서도 달라집니다. 그래서 직접 물어본 결과와 다를 수 있습니다. 이 화면은 여러 번 물어본 결과를 합친 값입니다.",
  },
  {
    q: "'변화 없음'은 좋다는 뜻인가요, 나쁘다는 뜻인가요?",
    a: "좋고 나쁨이 아니라 지난달과 비교해 의미 있는 차이가 확인되지 않았다는 뜻입니다. 숫자가 조금 오르내려도 측정 오차 범위 안이면 변화 없음으로 표시합니다. 물어본 횟수가 30번이 안 되면 '표본 적음'으로 표시하고 지난달과 비교하지 않습니다.",
  },
  {
    q: "측정이 한 번만 된 달은 어떻게 보나요?",
    a: "그 달은 '일부 측정'으로 표시합니다. 한 번 측정한 값만 쓰며, 다른 달의 값으로 채우지 않습니다.",
  },
  {
    q: "'표시 안 됨'은 무슨 뜻인가요?",
    a: "구글 AI 답변은 질문에 따라 아예 뜨지 않을 때가 있습니다. 뜨지 않은 질문은 계산에서 빼고, 몇 번이었는지만 따로 알려 드립니다.",
  },
  {
    q: "다른 병원과의 비교 순위를 광고에 써도 되나요?",
    a: "쓰지 마세요. 이 비교는 병원 내부에서 참고하는 용도입니다. 순위나 비교 표현을 광고에 쓰면 의료광고 심의에서 문제가 될 수 있습니다.",
  },
] as const;

export const HELP_TEXT = {
  mention: "AI의 답변 안에 병원 이름이 한 번이라도 나온 비율입니다. 병원 이름을 말하지 않고 물어본 질문만 셉니다.",
  recommend: "AI가 병원 이름을 언급하는 데서 더 나아가 가볼 만한 곳으로 꼽은 비율입니다.",
  engine: "병원 이름을 말하지 않은 같은 질문을 ChatGPT, Gemini, 구글 AI 답변에 각각 물어본 결과입니다.",
  compare: "지난달과 숫자가 달라 보여도 측정 오차 범위 안이면 '변화 없음'으로 표시합니다.",
  reputation: "환자가 우리 병원 이름을 넣어 AI에게 물었을 때 답변이 병원을 어떻게 말하는지 나눈 것입니다.",
  competitor: "환자가 다른 병원 이름으로 AI에게 물었을 때, 답변에 우리 병원도 대안으로 나온 횟수입니다. 내부 참고 정보입니다.",
  headToHead: "환자가 우리 병원과 다른 병원을 함께 넣어 어디가 나은지 물었을 때 AI가 어느 쪽을 꼽았는지 센 횟수입니다. 내부 참고 정보입니다.",
} as const;

/** 평판 구역 안내. 비율의 기준(병원을 언급한 답변)과 정보 부족 횟수를 함께 밝힌다. */
export function reputationBasis(asked: number, mentioned: number, insufficient: number): string {
  if (mentioned === 0) return `우리 병원 이름으로 ${asked}번 물었지만 답변에서 병원을 언급한 경우가 없었습니다.`;
  const base = `우리 병원 이름으로 ${asked}번 물어 병원을 언급한 답변 ${mentioned}번을 나눈 결과입니다.`;
  return insufficient > 0 ? `${base} 그중 ${insufficient}번은 AI가 병원 정보가 부족하다고 답했습니다.` : base;
}

export function failedNote(s: MonthlySummary): string | null {
  return s.failed > 0 ? `AI가 답하지 못한 질문 ${s.failed}건은 계산에서 뺐습니다.` : null;
}

export const LATEST_RUN_NOTICE =
  "이 화면은 가장 최근 1회 측정 결과입니다. 홈의 숫자는 이번 달 측정을 합친 값이라 다를 수 있습니다.";

export const NOT_DIRECT_ASK_NOTICE = "직접 물어본 결과와 다를 수 있습니다";
export const NO_AD_RANK_NOTICE =
  "다른 병원과의 비교는 내부 참고용입니다. 순위나 비교 표현을 광고에 쓰지 마세요.";
