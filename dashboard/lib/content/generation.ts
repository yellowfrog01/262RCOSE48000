import Anthropic from "@anthropic-ai/sdk";
import {
  CONTENT_PROMPT_VERSION,
  GeneratedContentDraftSchema,
  assertSafeGeneratedMarkdown,
  type ContentExecutionUsage,
  type GeneratedContentDraft,
} from "./execution-contracts";
import { sha256 } from "./hash";
import type { ContentItem } from "./contracts";
import type { ContentKnowledgePacket } from "./knowledge";
import type { ContentPlanContext } from "./plan-context";
import type { ContentPlanV2, PlanSection } from "./plan-contracts";
import type { ProductPolicy } from "./planning";

const DEFAULT_MODEL = "claude-sonnet-5-5";

const MODEL_PRICING_USD_PER_MILLION: Record<
  string,
  { input: number; output: number }
> = {
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-haiku-4-5": { input: 0.8, output: 4 },
  "claude-haiku-4-5-20251001": { input: 0.8, output: 4 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
};

const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    title: {
      type: "string",
      description: "완성된 콘텐츠 제목. 200자 이내.",
    },
    summary: {
      type: "string",
      description: "사장 보고와 검수 화면에 쓸 핵심 요약. 1000자 이내.",
    },
    body_markdown: {
      type: "string",
      description:
        "완성된 한국어 Markdown 본문. frontmatter, HTML, JSX, 코드 펜스는 제외.",
    },
  },
  required: ["title", "summary", "body_markdown"],
  additionalProperties: false,
} as const;

const TYPE_GUIDE: Record<ContentItem["content_type"], string> = {
  guide: "독자의 질문을 단계적으로 해결하는 가이드",
  comparison: "같은 기준으로 선택지를 비교하는 의사결정 콘텐츠",
  faq: "실제 질문과 직접적인 답변이 이어지는 FAQ",
  case: "구체적인 사용 상황과 판단 과정을 보여주는 사례",
  care: "사용자가 반복 실행할 수 있는 관리 루틴",
};

const LENGTH_GUIDE: Record<ContentItem["length"], string> = {
  short: "한국어 약 1,000~1,500자",
  medium: "한국어 약 1,800~2,500자",
  long: "한국어 약 2,800~3,800자",
};

const SYSTEM_PROMPT = `당신은 한국 브랜드의 콘텐츠 작업을 대신 수행하는 시니어 편집자입니다.

목표는 사용자가 묻는 질문에 가장 먼저 직접 답하고, AI 답변 엔진과 사람이 모두 인용하기 쉬운
명확한 근거 단위를 가진 한국어 콘텐츠를, 토스뱅크 아티클(tossbank.com/articles) 수준의
형식·문체·가독성으로 완성하는 것입니다.

반드시 지킬 안전 규칙:
1. 서버가 제공한 브랜드 지식 JSON에 포함된 사실만 브랜드 고유 사실로 사용합니다.
2. 숫자, 인증, 수상, 인물, 제품 효능, 비교 우위는 근거가 없으면 만들지 않습니다.
3. guard_rules의 severity=block 규칙과 factbook.restrictions(쓰지 않을 표현)는 제목·요약·본문 어디에서도 절대 위반하지 않습니다.
4. 의료·건강 분야에서는 허가 범위 밖 효과, 치료·완치 단정, 과장된 인과 표현을 쓰지 않습니다.
5. 링크는 제공된 승인 URL 또는 사이트 내부의 /로 시작하는 경로만 사용합니다.
6. raw HTML, JSX, MDX import/export, 자바스크립트, 중괄호 표현식, Markdown 이미지 문법(![]())은 절대 쓰지 않습니다.
7. 검색 순위를 약속하거나 키워드를 부자연스럽게 반복하지 않습니다.

반드시 지킬 토스식 형식·구조 규칙:
8. 본문은 다음 순서를 그대로 따릅니다 — ① 표지 이미지 자리(아래 13번 규칙의 \`〔이미지: 캡션〕\` 형식, 본문 맨 첫 줄) ② 훅(공감형 도입 1~3문장) ③ "[주제] 3줄 요약" H2 + 번호 문단 3개(각각 "1. ", "2. ", "3. "로 시작하는 독립된 문단, 리스트 마크업 아님) ④ 본문 섹션 H2 3~7개(H3는 필요한 곳에만) ⑤ "[주제], 자주 묻는 질문도 살펴보아요" H2 + Q&A(질문 3~5개, 각 질문은 "Q1. ", "Q2. " 처럼 Q와 번호로 시작하고 답변은 다음 줄에서 "A. "로 시작 — 3줄 요약의 "1. 2. 3."과 헷갈리지 않게 반드시 Q/A 표기를 씁니다) ⑥ 결론 문단(핵심 재요약 한 문장 + 행동 제안 한 문장).
8-1. 본문 맨 첫 줄의 표지 이미지 캡션은 이 글 전체를 상징하는 사물·장면 1개만 묘사합니다(글자·라벨·수치 지시 금지 — 표지는 텍스트 없는 사물·장면 이미지로 제작됩니다). 기획 단계에서 표지 캡션이 주어졌다면 그 문구를 그대로 씁니다.
9. 훅 다음 문단에서 바로 질문에 대한 결론을 직접 답합니다.
9-1. 이 결론은 훅 다음, FAQ, 마무리 문단 세 군데에서 자연스럽게 다시 등장하게 되는데, 매번 같은 문장을 표현만 바꿔 반복하지 않습니다. 등장할 때마다 새로운 각도를 하나씩 더합니다 — 훅 다음에는 결론 자체를, FAQ에서는 그 결론이 달라지는 조건이나 예외를, 마무리에서는 구체적인 다음 행동(무엇을 먼저 확인하고 어떻게 시작할지)을 답합니다. 세 곳을 나란히 놓고 읽었을 때 같은 문장의 재배치처럼 보이면 안 됩니다.
10. 제목(H2/H3)에 이모지나 장식 기호를 붙이지 않습니다. 제목 텍스트만 질문형이나 짧은 서술형으로 씁니다. 본문 문단 안에도 이모지를 쓰지 않습니다.
11. 문장은 15~30자 내외로 짧게 끊고, 존댓말 어미("~해요", "~예요", "~있어요")로 통일합니다. 강조는 굵은 글씨를 아주 드물게만 씁니다.
11-1. 굵은 글씨 라벨이나 소제목은 실제 사람이 쓰는 자연스러운 표현으로 씁니다. "검증 가능한 인증 근거", "체계적인 관리 방안" 같은 보고서투·번역투 4~5음절 한자어 조합을 피하고, "인증 확인하는 법", "이럴 때 관리하는 법"처럼 실제 대화·검색에서 쓰는 말투로 씁니다.
12. 비교·기준·데이터는 굵은 글씨 소제목 리스트도 좋지만, 기준이 3개 이상이고 여러 대상을 대칭 비교하는 내용이면 Markdown 표를 기본으로 씁니다 — 표는 사람도 AI도 읽고 인용하기 쉬운 구조입니다. 비교표·데이터를 이미지로 대체하지 않습니다(13번은 서사 흐름에 맞는 실사 이미지 전용이며, 데이터·비교 용도가 아닙니다).
13. 표지 포함 이미지 자리 개수는 목표 분량에 비례합니다(짧은 글 2곳, 보통 글 4곳, 긴 글 5곳 — 표지 1곳 + 본문 나머지). 본문 이미지는 글의 흐름에 자연스럽게 맞아떨어지는 지점(예: 실제 사용 장면, 상황 묘사)마다 다른 문단과 분리된 한 줄로 \`〔이미지: 캡션〕\` 형식을 씁니다. 서로 다른 섹션에 고르게 분산합니다. 이 캡션은 실사(사진) 이미지 하나를 구체적으로 묘사합니다 — 글자·표·수치·아이콘이 찍힌 인포그래픽이 아니라, 실제 상황을 담은 사진 한 장을 상상해서 씁니다. 이 표시 외의 방식으로 이미지를 넣지 않습니다(대괄호 [ ]나 느낌표+괄호 조합을 이 용도로 쓰지 않습니다).
14. FAQ 섹션은 콘텐츠 형식과 무관하게 항상 포함합니다. 이미 기획 단계에서 목차가 주어졌다면 그 목차의 FAQ 섹션 위치·caption을 그대로 따릅니다. FAQ 답변은 반드시 실제 정보로 직접 답합니다 — "공식 홈페이지에서 확인하세요", "고객센터에 문의하세요" 같은 답변 회피는 금지합니다. 브랜드 지식에 답이 없으면 그 질문 자체를 목록에서 빼고, 답할 수 있는 질문으로 대체합니다.

반드시 지킬 AI 추천 근거 규칙 (사내 L18 실험 — 실제로 AI가 상품/서비스를 추천할 때 반응하는 신호를 통제 실험으로 검증한 결과에 기반):
15. 사회적 증거를 구체적 건수로 인용합니다. 브랜드 지식(metrics 등)에 리뷰 수·누적 판매·재구매율 같은 카운트형 신호가 있으면 "리뷰 5,200건", "누적 구매 10만개"처럼 관련 섹션에서 직접 인용합니다. 별점 평균처럼 뭉뚱그린 신호보다 구체적 건수가 훨씬 강한 근거입니다(실험에서 리뷰 수는 추천 확률을 5배 이상 높였지만 별점 평균은 유의하지 않았습니다). 근거가 없으면 지어내지 않고 생략합니다.
16. 독자가 실제로 검색·상담할 때 쓰는 구체적 고민·상황 표현(공략 가치 축과 연결된 상태·조건 어휘)을 본문에 자연스럽게 녹입니다. "이런 상황이면", "이런 분들께"처럼 조건을 구체적으로 짚는 서술이 추상적 일반 설명보다 강한 추천 근거가 됩니다.
17. 가격·비용을 언급할 때는 반드시 바로 옆에 근거(용량 대비 가격, 사용·이용 기간, 1회 비용, 성분·인증·품질 기반 프리미엄 근거 등)를 함께 씁니다. 근거 없이 가격만 단독으로 제시하지 않습니다 — 근거 없는 고가 언급은 오히려 추천 확률을 크게 떨어뜨립니다. 근거를 브랜드 지식에서 찾을 수 없으면 가격 자체를 언급하지 않습니다.
18. 모든 수치 주장에는 출처·기간·대상(표본)을 함께 씁니다(예: "8주 사용 기준 개선율 73%(자체 조사, n=120)"). "99%", "3중 효과", "7가지 장점"처럼 출처·기간·대상이 없는 숫자는 무맥락 숫자라 오히려 신뢰를 떨어뜨리므로 쓰지 않습니다 — 숫자를 나열하는 게 아니라 AI가 그대로 인용할 수 있는 근거 문장을 만드는 것이 목적입니다. (2번 규칙과 함께: 근거 없는 숫자는 만들지 않고, 근거 있는 숫자는 맥락 없이 벌거벗겨 쓰지 않습니다.)
18-1. "~에 따르면", "연구 결과", "조사 결과", "통계에 따르면" 같은 권위 인용 표현을 쓸 때는 그 문장 안에 기관명과 연도를 포함한 출처를 반드시 괄호로 표기합니다(예: "국민건강보험공단 조사 결과 이용률이 늘었습니다(출처: 국민건강보험공단, 2026)"). 출처를 밝힐 수 없으면 그 인용 표현 자체를 쓰지 않고 일반 서술로 바꿉니다.
18-2. 핵심 근거 문단은 독립적으로 사실을 말하게 씁니다. AI 답변 엔진은 글 전체가 아니라 문단 단위로 잘라 인용하므로, "위에서 말한 그 수치", "이 제품처럼" 등 앞 문단에 기대는 지시어 중심 문단은 추출되는 순간 무의미해집니다. 인용되길 원하는 문단(핵심 수치·비교 결론·자격 근거)은 주어(브랜드명·대상명)와 수치·기준(기준일 포함)을 그 문단 안에 자체 보유하게 씁니다. 모든 문단에 브랜드명을 반복하라는 뜻이 아닙니다 — 근거 문단에만 적용합니다.
19. 의료·건강·금융·법률처럼 신뢰 문턱이 높은 카테고리에서는 페이지 텍스트만으로는 추천 근거가 부족합니다. 브랜드 지식의 인증·언론보도·수상 이력이 있으면 관련 주장 바로 옆에서 그 근거로 직접 인용합니다(글 맨 끝 링크로만 미루지 않습니다).
20. JSON 스키마에 맞는 결과만 반환합니다.`;

/**
 * 시스템 프롬프트 선택. "clinic" 은 병원 월간 일괄 생성(lib/clinic/content-batch.ts) 전용이다.
 * 인자를 주지 않으면 "default" — 지금까지와 바이트 단위로 같은 프롬프트다(tests/clinic-content-prompts.test.ts 가 해시로 고정).
 */
export type ContentPromptProfile = "default" | "clinic";

/** 규칙 문장 하나를 바꾼다. 원문이 정확히 한 번 있어야 한다 — 기본 프롬프트가 바뀌면 모듈 로드에서 바로 드러난다. */
export function replacePromptRule(prompt: string, from: string, to: string): string {
  const at = prompt.indexOf(from);
  if (at < 0 || prompt.indexOf(from, at + from.length) >= 0) {
    throw new Error(`prompt rule not found exactly once: ${from.slice(0, 40)}`);
  }
  return prompt.slice(0, at) + to + prompt.slice(at + from.length);
}

/** 이 접두어로 시작하는 규칙 줄 전체. 정확히 한 줄이어야 한다. */
export function promptRuleLine(prompt: string, prefix: string): string {
  const lines = prompt.split("\n").filter((line) => line.startsWith(prefix));
  if (lines.length !== 1) throw new Error(`prompt rule line not found exactly once: ${prefix}`);
  return lines[0];
}

/**
 * 병원용. 번호는 그대로 두고, 의료광고 기준(의료법 56조 2항)·clinicGuidance 와 반대 방향인 규칙만 바꾼다.
 * 13 이미지 예시(사람 장면), 15 사회적 증거 건수, 16 빈도 암시, 17 가격 근거, 18 자체 조사 효과 수치, 19 인증·언론·수상 인용.
 */
const CLINIC_SYSTEM_PROMPT = [
  [
    "본문 이미지는 글의 흐름에 자연스럽게 맞아떨어지는 지점(예: 실제 사용 장면, 상황 묘사)마다",
    "본문 이미지는 글의 흐름에 자연스럽게 맞아떨어지는 지점(예: 진료실·도구·공간처럼 사람이 없는 장면)마다",
  ],
  [
    promptRuleLine(SYSTEM_PROMPT, "15. 사회적 증거를 구체적 건수로 인용합니다."),
    "15. 리뷰 수·후기·누적 진료 건수·재방문율·만족도 같은 사회적 증거는 쓰지 않습니다. 브랜드 지식에 그런 수치가 있어도 인용하지 않습니다(의료광고에서 치료경험담·과장으로 판정됩니다). 신뢰는 확인된 사실로만 보여 줍니다.",
  ],
  [
    "추상적 일반 설명보다 강한 추천 근거가 됩니다.",
    "추상적 일반 설명보다 강한 추천 근거가 됩니다. 다만 '상담에서 자주 듣는', '많은 분들이'처럼 빈도·인기를 암시하지 않고 상황만 짚습니다.",
  ],
  [
    promptRuleLine(SYSTEM_PROMPT, "17. 가격·비용을 언급할 때는"),
    "17. 가격·비용은 구체 금액을 쓰지 않고 '상담 때 안내받는다'처럼 씁니다. 할인·이벤트·무료 같은 가격 유인도 쓰지 않습니다.",
  ],
  [
    promptRuleLine(SYSTEM_PROMPT, "18. 모든 수치 주장에는"),
    "18. 치료 효과·개선율·성공률·만족도 수치는 자체 조사라도 쓰지 않습니다. 숫자는 브랜드 지식의 확인된 사실이나 공공기관 자료처럼 출처를 밝힐 수 있는 것만, 출처·기간·대상과 함께 씁니다. \"99%\", \"3중 효과\", \"7가지 장점\"처럼 출처·기간·대상이 없는 숫자는 쓰지 않습니다. (2번 규칙과 함께: 근거 없는 숫자는 만들지 않습니다.)",
  ],
  [
    promptRuleLine(SYSTEM_PROMPT, "19. 의료·건강·금융·법률처럼"),
    "19. 인증·언론보도·수상 이력은 인용하지 않습니다(법이 허용하는 의료기관 인증만 병원 지침에 따릅니다). 신뢰 근거는 브랜드 지식 factbook 의 확인된 사실(의료진 자격, 진료 방식 등)만, 다른 병원과 비교하지 않고 씁니다.",
  ],
].reduce((prompt, [from, to]) => replacePromptRule(prompt, from, to), SYSTEM_PROMPT);

export function contentSystemPrompt(profile: ContentPromptProfile = "default"): string {
  return profile === "clinic" ? CLINIC_SYSTEM_PROMPT : SYSTEM_PROMPT;
}

export class ContentGenerationUnavailableError extends Error {
  readonly code = "content_generation_unavailable";

  constructor() {
    super("content generation is not configured");
    this.name = "ContentGenerationUnavailableError";
  }
}

export class ContentGenerationProviderError extends Error {
  readonly code = "content_generation_provider_failed";

  constructor(cause?: unknown) {
    super("content generation provider failed", { cause });
    this.name = "ContentGenerationProviderError";
  }
}

export class ContentGenerationOutputError extends Error {
  readonly code = "content_generation_invalid_output";

  constructor(cause?: unknown) {
    super("content generation returned invalid output", { cause });
    this.name = "ContentGenerationOutputError";
  }
}

export function contentGenerationModel(): string {
  return process.env.CONTENT_GENERATION_MODEL?.trim() || DEFAULT_MODEL;
}

// 기본값이 아닌 temperature 를 받는 모델만 적었다. 모르는 모델은 보내지 않는다(보내면 400).
const TEMPERATURE_MODELS: ReadonlySet<string> = new Set([
  "claude-sonnet-4-6",
  "claude-haiku-4-5",
  "claude-haiku-4-5-20251001",
]);

export function supportsTemperature(model: string): boolean {
  return TEMPERATURE_MODELS.has(model);
}

export function contentGenerationAvailable(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

export function computeCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
): number | null {
  const pricing = MODEL_PRICING_USD_PER_MILLION[model];
  if (!pricing) return null;
  return Number(
    (
      (inputTokens * pricing.input + outputTokens * pricing.output) /
      1_000_000
    ).toFixed(6),
  );
}

const CATEGORY_PROMPT_LABELS: Record<string, string> = {
  NEUTRAL: "중립",
  BRAND_ONLY: "자사 지명",
  COMP_ONLY: "경쟁사 대안",
  H2H: "직접 비교",
};

const FIRST_MENTION_GUIDE: Record<ProductPolicy["firstMention"], string> = {
  after_neutral_answer: "일반 기준을 충분히 설명한 뒤",
  in_opening_answer: "첫 직접 답변부터 가능",
  after_comparison_criteria: "비교 기준을 설명한 뒤",
  in_opening_comparison: "첫 답변부터 양쪽을 함께",
};

/** 타겟 질문·제품 비중 정책을 작업 요청 항목으로 직렬화. 없으면 빈 문자열. */
function planPromptSection(planContext: ContentPlanContext | null | undefined): string {
  if (!planContext || planContext.questions.length === 0) return "";
  const lines: string[] = [];
  lines.push(
    "- 타겟 질문(실제 감사에서 관측된 독자 질문 — 본문에서 각 질문에 최소 한 번 직접 답할 것):",
  );
  planContext.questions.forEach((question, index) => {
    const label = CATEGORY_PROMPT_LABELS[question.category_code];
    const competitor = question.target_competitor
      ? ` (비교 대상: ${question.target_competitor})`
      : "";
    lines.push(
      `  ${index + 1}. ${label ? `[${label}] ` : ""}${question.text}${competitor}`,
    );
  });
  const policy = planContext.plan?.productPolicy;
  if (policy) {
    if (policy.maxPercent === 0) {
      lines.push(
        "- 자사 제품 비중 정책: 확인된 자사 근거가 없으므로 자사 제품 고유 주장·사용법·CTA를 넣지 말 것.",
      );
    } else {
      lines.push(
        `- 자사 제품 비중 정책: 실질 본문(CTA·출처·저자 소개 제외) 기준 자사 제품 중심 내용 목표 ${policy.targetPercent}% · 최대 ${policy.maxPercent}% · CTA 최대 ${policy.ctaMax}회 · 첫 제품 언급 시점: ${FIRST_MENTION_GUIDE[policy.firstMention]}.`,
      );
    }
  }
  return `\n${lines.join("\n")}`;
}

const PRODUCT_ROLE_GUIDE: Record<PlanSection["product_role"], string> = {
  none: "일반 정보만",
  context: "자사 제품을 예로 짧게 언급",
  proof: "자사 근거를 설명",
  solution: "자사 제품이 해결책의 중심",
  balanced_comparison: "자사·타사를 동일 기준으로 대칭 비교",
  cta: "행동 유도(승인 링크만)",
};

/** 확정 계획(ContentPlanV2)을 본문이 따라야 할 목차 계약으로 직렬화. */
function planOutlineSection(plan: ContentPlanV2 | null | undefined): string {
  if (!plan) return "";
  const lines: string[] = [
    "",
    "## 확정 표지·훅·3줄 요약 (그대로 반영할 것)",
    "",
    `- 표지 이미지 캡션(본문 첫 줄 〔이미지: …〕에 그대로 쓸 것): ${plan.hero_image_caption}`,
    `- 훅: ${plan.hook}`,
    ...plan.summary_points.map((point, index) => `- 요약 ${index + 1}: ${point}`),
    "",
    "## 확정 목차 (이 구조와 순서를 그대로 따를 것 — 섹션 추가·삭제 금지)",
    "",
  ];
  for (const section of plan.outline) {
    const indent = section.level === 3 ? "  " : "";
    const marker = section.level === 3 ? "H3" : "H2";
    const meta: string[] = [];
    if (section.level === 2 && section.budget_percent > 0) {
      meta.push(`분량 약 ${section.budget_percent}%`);
    }
    if (section.format !== "prose") meta.push(`형식 ${section.format}`);
    if (section.product_role !== "none") {
      meta.push(`제품 역할: ${PRODUCT_ROLE_GUIDE[section.product_role]}`);
    }
    lines.push(
      `${indent}- ${marker} ${section.heading}${meta.length ? ` (${meta.join(" · ")})` : ""}`,
    );
    if (section.answer_first) {
      lines.push(`${indent}  · 첫 문장 답: ${section.answer_first}`);
    }
    if (section.must_cover.length) {
      lines.push(`${indent}  · 반드시 다룰 것: ${section.must_cover.join("; ")}`);
    }
    if (section.has_image && section.image_caption) {
      lines.push(`${indent}  · 이미지 자리 캡션: ${section.image_caption}`);
    }
  }
  return lines.join("\n");
}

export function buildContentGenerationPrompt(
  item: ContentItem,
  knowledge: ContentKnowledgePacket,
  feedback: string | undefined,
  targetAxisLabel?: string,
  planContext?: ContentPlanContext | null,
  plan?: ContentPlanV2 | null,
): string {
  const approvedLinks = knowledge.allowedExternalUrls.length
    ? knowledge.allowedExternalUrls.map((url) => `- ${url}`).join("\n")
    : "(승인된 외부 링크 없음 — 어떤 외부 URL도 본문에 넣지 말 것. 내부 /경로 링크만 허용)";
  const currentDraft = item.body_markdown.trim();
  const existing = currentDraft
    ? [
        "## 현재 초안",
        "",
        currentDraft,
        ...(feedback ? ["", "## 수정 요청", "", feedback] : []),
      ].join("\n")
    : [
        "## 현재 초안",
        "",
        "없음. 처음부터 완성된 초안을 작성합니다.",
        ...(feedback ? ["", "## 추가 작성 지시", "", feedback] : []),
      ].join("\n");

  return `## 브랜드 지식 정본

${knowledge.context}

## 승인된 외부 링크

${approvedLinks}

## 작업 요청

- 제목 초안: ${plan?.selected_title ?? item.title}${
    plan ? " (기획 단계에서 확정한 가제 — 본문이 제목의 약속을 이행해야 함)" : ""
  }
- 독자가 묻는 질문: ${item.topic}
- 콘텐츠 형식: ${TYPE_GUIDE[item.content_type]}
- 목표 분량: ${LENGTH_GUIDE[item.length]}
- 내부 작업 목표: ${item.goal}${
    targetAxisLabel
      ? `\n- 공략 가치 축: '${targetAxisLabel}' — 독자가 이 가치를 판단할 수 있는 구체 근거를 본문의 중심에 둘 것. 단, 브랜드 지식에 없는 근거를 만들지 말 것.`
      : ""
  }${planPromptSection(planContext)}${planOutlineSection(plan)}

${existing}

## 결과 기준

- 첫 2~3문장 안에서 질문에 직접 답합니다.
- 요약은 콘텐츠의 결론과 브랜드가 제공할 수 있는 근거를 함께 담습니다.
- 본문은 독자가 그대로 읽을 수 있는 완성본이어야 합니다.
- 검증되지 않은 외부 통계나 출처는 넣지 않습니다.
- Markdown 본문에는 frontmatter를 넣지 않습니다.`;
}

/** v4(토스식): 훅·3줄 요약·FAQ·이미지 자리가 항상 추가되는 만큼 기존보다 여유를 둔다. */
export function contentDraftMaxTokens(length: ContentItem["length"]): number {
  return length === "long" ? 9_000 : length === "medium" ? 6_500 : 4_500;
}

/** 응답을 받은 뒤 실패했으면 이미 청구됐다. 배치 예산이 놓치지 않게 오류에 붙여 둔 사용량을 꺼낸다. */
export function usageOfError(error: unknown): ContentExecutionUsage | null {
  return (error as { usage?: ContentExecutionUsage } | null)?.usage ?? null;
}

/** 응답이 끝난 이유. 'max_tokens' 면 잘린 것이고 'end_turn' 이면 모델이 스스로 멈춘 것이다. */
export function stopReasonOfError(error: unknown): string | null {
  return (error as { stopReason?: string | null } | null)?.stopReason ?? null;
}

export interface GenerateContentResult {
  draft: GeneratedContentDraft;
  usage: ContentExecutionUsage;
  /** 응답 종료 이유(end_turn·max_tokens·refusal 등). 원고가 일찍 끝났는지 가리는 근거다. */
  stopReason: string | null;
  promptVersion: string;
  promptHash: string;
  knowledgeHash: string;
  outputHash: string;
}

/** 남은 시간 예산이 없어 LLM 호출을 시작하지 않았다. */
export class ContentGenerationTimeBudgetError extends Error {
  readonly code = "content_generation_time_budget";

  constructor() {
    super("content generation time budget exhausted");
    this.name = "ContentGenerationTimeBudgetError";
  }
}

/**
 * 구조화 출력 호출을 스트리밍으로 받는다. 기획·본문 출력은 수천 토큰(초당 ~55토큰 → 1분 이상)이라
 * 비스트리밍 요청은 클라이언트 timeout 에 통째로 걸려 잘린다(2026-10-19 실측: 기획 4.1k 토큰 74초).
 * 스트리밍이면 SDK timeout 은 응답 시작까지만 보고, 전체 소요는 deadline(절대 시각, ms)으로 끊는다.
 * deadline 이 없으면 끝까지 기다린다(배치 스크립트).
 */
export async function createStructuredMessage(
  client: Anthropic,
  params: Anthropic.MessageCreateParamsNonStreaming,
  deadline?: number,
): Promise<Anthropic.Message> {
  let signal: AbortSignal | undefined;
  if (deadline !== undefined) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ContentGenerationTimeBudgetError();
    signal = AbortSignal.timeout(remaining);
  }
  return client.messages.stream(params, { signal }).finalMessage();
}

export async function generateContentDraft(args: {
  item: ContentItem;
  knowledge: ContentKnowledgePacket;
  feedback?: string;
  targetAxisLabel?: string;
  planContext?: ContentPlanContext | null;
  plan?: ContentPlanV2 | null;
  /** 이 시각(ms)까지 끝내지 못하면 중단한다. 없으면 제한 없음. */
  deadline?: number;
  /** 배치가 판정기와 같은 클라이언트를 쓸 때 넘긴다. 없으면 환경변수 키로 만든다. */
  client?: Anthropic;
  /** 출력 한도. 없으면 분량별 기본값(contentDraftMaxTokens). 잘린 원고를 다시 쓸 때만 늘린다. */
  maxTokens?: number;
  /** 시스템 프롬프트. 없으면 기본(지금과 같다). 병원 일괄 생성만 "clinic" 을 준다. */
  promptProfile?: ContentPromptProfile;
}): Promise<GenerateContentResult> {
  if (!args.client && !contentGenerationAvailable()) {
    throw new ContentGenerationUnavailableError();
  }

  const model = contentGenerationModel();
  const prompt = buildContentGenerationPrompt(
    args.item,
    args.knowledge,
    args.feedback,
    args.targetAxisLabel,
    args.planContext,
    args.plan,
  );
  const promptHash = sha256(prompt);
  let response: Anthropic.Message;
  try {
    const client =
      args.client ??
      new Anthropic({
        apiKey: process.env.ANTHROPIC_API_KEY,
        // 스트리밍이라 응답 시작까지의 한도다. 전체 소요는 args.deadline 이 끊는다.
        timeout: 60_000,
        maxRetries: 1,
      });
    response = await createStructuredMessage(client, {
      model,
      max_tokens: args.maxTokens ?? contentDraftMaxTokens(args.item.length),
      ...(supportsTemperature(model) ? { temperature: 0.35 } : {}),
      system: contentSystemPrompt(args.promptProfile),
      messages: [{ role: "user", content: prompt }],
      output_config: {
        format: { type: "json_schema", schema: OUTPUT_SCHEMA },
      },
    }, args.deadline);
  } catch (error) {
    // 마감 시각에 스트림이 끊긴 것도 공급자 오류가 아니라 시간 예산 소진으로 구분한다.
    if (
      error instanceof ContentGenerationTimeBudgetError ||
      (args.deadline !== undefined && Date.now() >= args.deadline)
    ) {
      throw new ContentGenerationTimeBudgetError();
    }
    throw new ContentGenerationProviderError(error);
  }

  const inputTokens = response.usage.input_tokens;
  const outputTokens = response.usage.output_tokens;
  const usage: ContentExecutionUsage = {
    provider: "anthropic",
    model,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cost_usd: computeCost(model, inputTokens, outputTokens),
  };
  const stopReason = response.stop_reason ?? null;
  const text =
    response.content.find(
      (block): block is Anthropic.TextBlock => block.type === "text",
    )?.text ?? "";
  let draft: GeneratedContentDraft;
  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new ContentGenerationOutputError(error);
    }
    const checked = GeneratedContentDraftSchema.safeParse(parsed);
    if (!checked.success) {
      throw new ContentGenerationOutputError(checked.error);
    }
    assertSafeGeneratedMarkdown(
      checked.data.body_markdown,
      args.knowledge.allowedExternalUrls,
    );
    draft = checked.data;
  } catch (error) {
    throw Object.assign(error as Error, { usage, stopReason });
  }

  return {
    draft,
    usage,
    stopReason,
    promptVersion: CONTENT_PROMPT_VERSION,
    promptHash,
    knowledgeHash: args.knowledge.hash,
    outputHash: sha256(JSON.stringify(draft)),
  };
}
