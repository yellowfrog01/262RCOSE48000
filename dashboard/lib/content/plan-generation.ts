import Anthropic from "@anthropic-ai/sdk";
import type { ContentItem } from "./contracts";
import type { ContentKnowledgePacket } from "./knowledge";
import type { ContentPlanContext } from "./plan-context";
import {
  ContentPlanDraftSchema,
  assembleContentPlan,
  entityScopeCategory,
  validateContentPlanDraft,
  type ContentPlanV2,
  type PlanValidationContext,
} from "./plan-contracts";
import type { ContentExecutionUsage } from "./execution-contracts";
import {
  computeCost,
  contentGenerationModel,
  createStructuredMessage,
  promptRuleLine,
  replacePromptRule,
  supportsTemperature,
  type ContentPromptProfile,
} from "./generation";

/**
 * 기획 호출 — 본문과 분리된 첫 번째 LLM 호출 (v2 §3).
 *
 * 계획 실패는 생성 실패가 아니다: 검증을 끝내 통과하지 못하면 null 을
 * 돌려주고, 라우트는 v3 경로(질문·정책 주입 단일 호출)로 강등해 본문을
 * 만든다. 성공한 계획은 목차 계약으로 본문 프롬프트에 주입되고 실행
 * 원장(plan_json)에 남는다.
 */

// 긴 목차(비교형 6~7 섹션 × answer_first/must_cover)가 3k에서 잘려
// invalid JSON 이 나는 사례 관측(2026-07-29 sample_insurer H2H) — 여유 확보.
export const PLAN_MAX_TOKENS = 4_500;

const PLAN_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    title_candidates: {
      type: "array",
      // Anthropic 구조화 출력은 minItems 0/1 외 값을 지원하지 않는다 —
      // 개수(정확히 5개)는 프롬프트 지시 + zod(ContentPlanDraftSchema)가 강제한다.
      description: "선호 순으로 정렬한 제목 후보. 정확히 5개.",
      items: {
        type: "object",
        properties: {
          title: { type: "string", description: "제목 후보. 120자 이내." },
          reasons: {
            type: "array",
            items: { type: "string" },
            description: "이 제목을 고를 이유 1개 (30자 이내)",
          },
        },
        required: ["title", "reasons"],
        additionalProperties: false,
      },
    },
    hook: {
      type: "string",
      description:
        "본문 첫 문단에 그대로 쓸 공감형 훅. 독자가 겪는 상황이나 궁금증을 1~3개의 짧은 문장으로 제시한다. 질문형이거나 상황 공감형.",
    },
    summary_points: {
      type: "array",
      description:
        "'3줄 요약' 섹션에 그대로 들어갈 번호 문단. 정확히 3개, 각각 핵심 결론 하나씩.",
      items: { type: "string" },
    },
    hero_image_caption: {
      type: "string",
      description:
        "최상단 표지 이미지 캡션. 이 글의 핵심 주제를 상징하는 사물·장면 1개를 묘사한다. 텍스트나 글자가 이미지 안에 들어간다고 가정하지 않는다(사물·장면 묘사만).",
    },
    outline: {
      type: "array",
      description: "H2/H3 섹션 계약. 문서 순서대로. 마지막 직전에 format='faq' 섹션을 반드시 포함한다.",
      items: {
        type: "object",
        properties: {
          id: { type: "string", description: "섹션 id (s1, s2…)" },
          level: { type: "integer", enum: [2, 3] },
          parent_id: {
            type: "string",
            description: "H3만: 소속 H2의 id. H2는 빈 문자열.",
          },
          heading: { type: "string", description: "섹션 제목" },
          user_question: {
            type: "string",
            description: "이 섹션이 답하는 실제 독자 질문 (60자 이내)",
          },
          answer_first: {
            type: "string",
            description: "섹션 첫 문장에 놓을 직접 답 (한 문장, 100자 이내)",
          },
          must_cover: {
            type: "array",
            items: { type: "string" },
            description: "이 섹션이 반드시 다룰 핵심 3~5개. 각각 40자 이내 명사구",
          },
          target_question_ids: {
            type: "array",
            items: { type: "string" },
            description: "이 섹션이 답하는 타겟 질문 id 목록",
          },
          product_role: {
            type: "string",
            enum: ["none", "context", "proof", "solution", "balanced_comparison", "cta"],
          },
          format: {
            type: "string",
            enum: ["prose", "bullets", "table", "steps", "faq"],
          },
          budget_percent: {
            type: "integer",
            description: "레벨 2만: 실질 본문에서 차지할 분량 %. 레벨 2 합계는 정확히 100.",
          },
          has_image: {
            type: "boolean",
            description: "이 섹션에 실사(사진) 이미지 자리가 필요한가. 목표 분량에 비례해(짧은 글 1곳/보통 글 3곳/긴 글 4곳) 서로 다른 섹션에 분산해서 true.",
          },
          image_caption: {
            type: "string",
            description:
              "has_image=true 일 때만: 실사 이미지 한 장을 구체적으로 묘사하는 캡션. 인포그래픽·표·글자가 찍힌 이미지가 아니라 실제 상황을 담은 사진.",
          },
        },
        required: [
          "id",
          "level",
          "parent_id",
          "heading",
          "user_question",
          "answer_first",
          "must_cover",
          "target_question_ids",
          "product_role",
          "format",
          "budget_percent",
          "has_image",
          "image_caption",
        ],
        additionalProperties: false,
      },
    },
  },
  required: [
    "title_candidates",
    "hook",
    "summary_points",
    "hero_image_caption",
    "outline",
  ],
  additionalProperties: false,
} as const;

const TYPE_FLOW: Record<ContentItem["content_type"], string> = {
  guide: "직접 답변 → 판단 기준/원리 → 실행 방법 → 예외·흔한 실수 → 제품 적용",
  comparison: "한 줄 결론 → 동일 기준 비교표 → 기준별 비교 → 상황별 선택 → 한계",
  faq: "주제별 H2 → 실제 질문 H3 → 질문마다 첫 문장 직접 답변",
  case: "확인된 상황 → 판단 기준 → 실행 과정 → 검증 결과 → 적용 조건·한계",
  care: "루틴 요약 → 단계 → 주기·조건 → 흔한 실수·안전 → 제품별 주의점",
};

const TITLE_BRAND_RULE: Record<string, string> = {
  NEUTRAL: "중립 질문이므로 제목에 브랜드·제품명을 넣지 않습니다.",
  BRAND_ONLY: "브랜드 지명 질문이므로 브랜드·제품명을 제목에 쓸 수 있습니다.",
  H2H: "직접 비교이므로 두 대상을 대칭적으로 표기합니다.",
  COMP_ONLY:
    "경쟁사 대안 의도를 먼저 드러내고, 자사명은 실제 비교 범위가 충분할 때만 씁니다.",
};

const PLAN_SYSTEM_PROMPT = `당신은 한국 브랜드 콘텐츠의 기획 편집자입니다. 본문을 쓰지 않고, 훅·3줄 요약·제목 후보·목차 계약만 설계합니다.

목표 형식은 토스뱅크 아티클(예: tossbank.com/articles) 스타일입니다 — 공감형 훅으로 시작해 3줄 요약, 질문형 섹션 제목, FAQ, 실사 이미지 자리로 이어지는 구조입니다. 이모지나 장식 기호는 쓰지 않습니다.

반드시 지킬 규칙:
1. 서버가 준 타겟 질문과 브랜드 지식 범위 안에서만 설계합니다. 새로운 사실·수치를 만들지 않습니다.
2. 제목 후보 5개는 대표 질문의 답 약속, 공략 가치 축, 구체적인 판단 기준으로 서로 다르게 만들고 선호 순으로 정렬합니다. '최고', '최초', '1위', '유일', '최신', '완벽' 같은 근거 없는 표현과 목차에 없는 숫자는 금지합니다.
3. hook은 독자가 공감할 상황이나 궁금증을 1~3개의 짧은 문장(존댓말)으로 제시합니다. 광고 문구가 아니라 질문·상황 제시입니다.
4. summary_points는 정확히 3개이며, 완성된 글을 읽지 않고도 결론을 알 수 있는 핵심 문장이어야 합니다. 목차의 answer_first들과 내용이 일치해야 합니다.
4-1. hero_image_caption은 이 글의 주제를 상징하는 사물·장면 1개만 묘사합니다(예: "골반저근 운동기구가 손 위에 떠 있는 장면"). 안에 들어갈 글자·라벨·수치는 지시하지 않습니다 — 표지 이미지는 텍스트 없이 사물·장면만으로 구성됩니다.
5. 목차는 H2 3~7개로 구성하고, H3는 필요한 곳에만 두며 parent_id로 소속 H2를 가리킵니다(H2는 parent_id를 빈 문자열로).
6. 모든 섹션 heading은 질문형이나 서술형으로 짧게 씁니다. 이모지·기호를 붙이지 않습니다.
7. 각 섹션의 answer_first는 그 섹션 첫 문장에 놓을 직접 답이어야 합니다.
8. 모든 타겟 질문 id는 최소 1개 섹션의 target_question_ids에 들어가야 합니다.
9. budget_percent는 레벨 2 섹션에만 배정하고 합계를 정확히 100으로 맞춥니다(레벨 3은 0).
10. 안전·한계·주의를 다루는 섹션을 하나 포함합니다.
11. 목차 마지막 직전에 format='faq' 섹션을 정확히 1개 포함합니다. heading은 "자주 묻는 질문" 계열로 쓰고, must_cover에 실제로 답할 수 있는 질문 3~5개를 나열합니다 — 브랜드 지식에 답이 없는 질문은 넣지 않습니다("공식 홈페이지에서 확인하세요" 같은 회피 답변으로 이어지는 질문 금지).
12. 표지를 제외한 본문 전체에서 has_image=true는 목표 분량에 비례해서 씁니다(짧은 글이면 1곳, 보통 글이면 3곳, 긴 글이면 4곳 — 표지 1곳을 더하면 전체 이미지 자리가 짧은 글 2곳/보통 글 4곳/긴 글 5곳이 됩니다). 서로 다른 섹션에 고르게 분산하고, 비교표·데이터가 아니라 글의 흐름에 맞는 실제 상황(사용 장면 등)을 담은 실사 이미지가 어울리는 지점에만 씁니다. image_caption은 사진 한 장을 구체적으로 묘사합니다(예: "운동 매트 위에서 스트레칭하는 40대 여성의 모습"). 비교·기준·데이터는 has_image 대신 표나 굵은 글씨 리스트로 표현합니다.
13. 제품 역할(product_role)은 서버가 준 제품 비중 정책 안에서만 씁니다.

AI 추천 근거 규칙 (사내 L18 실험 기반 — 목차 설계 단계에서 반영):
14. 브랜드 지식에 리뷰 수·누적 판매·재구매율 같은 카운트형 신호(metrics)가 있으면, 그 신호를 다룰 섹션의 must_cover에 명시적으로 넣습니다(구체적 건수를 본문에서 인용하도록). 없으면 넣지 않습니다.
15. 가격·비용 정보가 브랜드 지식에 있으면, 가격을 다루는 섹션의 must_cover에 "가격 근거(용량·기간·1회 비용 등)"를 함께 넣어 가격이 근거 없이 단독으로 등장하지 않게 합니다.
16. 신뢰 문턱이 높은 카테고리(의료·건강·금융·법률 등)면, 인증·언론보도·수상 이력이 있는 경우 관련 섹션의 must_cover에 그 근거를 직접 넣습니다(안전·한계 섹션과는 별개로, 신뢰를 뒷받침하는 근거로).
17. JSON 스키마에 맞는 결과만 반환합니다.
18. 기획은 본문이 아닙니다. 모든 문자열을 짧게 씁니다 — 제목 후보 이유는 1개, must_cover 는 섹션당 3~5개 명사구, user_question·answer_first 는 한 문장. 긴 설명은 본문 작성 단계의 몫입니다.`;

/**
 * 병원 월간 일괄 생성 전용 계획 프롬프트. 번호는 그대로 두고 의료광고 기준과 반대 방향인 규칙만 바꾼다
 * (12 이미지 예시의 사람 장면, 14 사회적 증거, 15 가격 근거, 16 인증·언론·수상). 기본 프롬프트는 그대로다.
 */
const CLINIC_PLAN_SYSTEM_PROMPT = [
  [
    "글의 흐름에 맞는 실제 상황(사용 장면 등)을 담은 실사 이미지가 어울리는 지점에만 씁니다. image_caption은 사진 한 장을 구체적으로 묘사합니다(예: \"운동 매트 위에서 스트레칭하는 40대 여성의 모습\").",
    "글의 흐름에 맞는 공간·도구를 담은 실사 이미지가 어울리는 지점에만 씁니다. image_caption은 사람 없이 사물·공간만 담은 사진 한 장을 구체적으로 묘사합니다(예: \"창가 선반에 놓인 운동 매트와 물병\").",
  ],
  [
    promptRuleLine(PLAN_SYSTEM_PROMPT, "14. 브랜드 지식에 리뷰 수"),
    "14. 리뷰 수·후기·누적 진료 건수·재방문율·만족도 같은 사회적 증거는 must_cover에 넣지 않습니다(의료광고에서 치료경험담·과장으로 판정됩니다).",
  ],
  [
    promptRuleLine(PLAN_SYSTEM_PROMPT, "15. 가격·비용 정보가"),
    "15. 가격·비용을 다루는 섹션이 있으면 must_cover에 구체 금액 대신 \"비용은 상담 때 안내\"를 넣습니다. 할인·이벤트·무료 같은 가격 유인은 넣지 않습니다.",
  ],
  [
    promptRuleLine(PLAN_SYSTEM_PROMPT, "16. 신뢰 문턱이 높은 카테고리"),
    "16. 인증·언론보도·수상 이력은 must_cover에 넣지 않습니다. 신뢰 근거가 필요하면 브랜드 지식의 확인된 사실(의료진 자격, 진료 방식 등)을 비교 없이 넣습니다.",
  ],
].reduce((prompt, [from, to]) => replacePromptRule(prompt, from, to), PLAN_SYSTEM_PROMPT);

/** 계획 시스템 프롬프트. 인자가 없으면 기본(지금과 같다). */
export function planSystemPrompt(profile: ContentPromptProfile = "default"): string {
  return profile === "clinic" ? CLINIC_PLAN_SYSTEM_PROMPT : PLAN_SYSTEM_PROMPT;
}

function buildPlanPrompt(args: {
  item: ContentItem;
  knowledge: ContentKnowledgePacket;
  planContext: ContentPlanContext;
}): string {
  const strategy = args.planContext.plan;
  if (!strategy) throw new Error("plan context has no strategy");
  const category = entityScopeCategory(strategy.searchIntent.entityScope);
  const questions = args.planContext.questions
    .map(
      (question, index) =>
        `${index + 1}. id=${question.prompt_id} [${question.category_code}] ${question.text}${
          question.target_competitor ? ` (비교 대상: ${question.target_competitor})` : ""
        }`,
    )
    .join("\n");
  const policy = strategy.productPolicy;
  const policyLine =
    policy.maxPercent === 0
      ? "확인된 자사 근거가 없으므로 제품 역할은 none/context만 사용하고 CTA 섹션을 만들지 않습니다."
      : `자사 제품 중심 분량 목표 ${policy.targetPercent}% · 최대 ${policy.maxPercent}% · CTA 최대 ${policy.ctaMax}회.`;
  const restrictions = args.knowledge.restrictions.length
    ? args.knowledge.restrictions.map((entry) => `- ${entry}`).join("\n")
    : "(없음)";

  return `## 브랜드 지식 정본

${args.knowledge.context}

## 작업 정보

- 공략 가치 축: ${strategyAxisLine(args)}
- 콘텐츠 유형: ${strategy.selectedType} — 필수 흐름: ${TYPE_FLOW[strategy.selectedType]}
- 목표 분량: ${args.item.length}
- 제목 브랜드명 규칙: ${TITLE_BRAND_RULE[category]}
- 제품 비중 정책: ${policyLine}
- 운영자 제목 초안(참고용 가제): ${args.item.title}
- 내부 작업 목표: ${args.item.goal}

## 타겟 질문 (모든 id가 목차에 연결되어야 함)

${questions}

## 쓰지 않을 표현 (제목·목차 모두 금지)

${restrictions}`;
}

function strategyAxisLine(args: {
  item: ContentItem;
  planContext: ContentPlanContext;
}): string {
  return args.planContext.axis
    ? `'${args.planContext.axis.label}' (${args.planContext.axis.kind === "brand" ? "브랜드 축" : "보편 축"})`
    : "(미지정)";
}

export interface ContentPlanGenerationResult {
  plan: ContentPlanV2 | null;
  usage: ContentExecutionUsage | null;
  /** plan 이 null 일 때의 원인 요약 (로그·원장용). */
  failure: string | null;
}

// 기획 1회 호출은 보통 60~80초(출력 ~4k 토큰)다. 남은 예산이 이보다 적으면 시도하지 않는다 —
// 끝나지 못할 호출로 본문 생성 시간을 깎아 먹지 않게.
const PLAN_MIN_ATTEMPT_MS = 45_000;

async function callPlanner(
  client: Anthropic,
  model: string,
  prompt: string,
  deadline: number | undefined,
  system: string,
): Promise<{ text: string; inputTokens: number; outputTokens: number }> {
  const response = await createStructuredMessage(client, {
    model,
    max_tokens: PLAN_MAX_TOKENS,
    ...(supportsTemperature(model) ? { temperature: 0.2 } : {}),
    system,
    messages: [{ role: "user", content: prompt }],
    output_config: {
      format: { type: "json_schema", schema: PLAN_OUTPUT_SCHEMA },
    },
  }, deadline);
  const text =
    response.content.find(
      (block): block is Anthropic.TextBlock => block.type === "text",
    )?.text ?? "";
  return {
    text,
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
  };
}

/**
 * 계획 생성 + 결정론 검증 + 1회 재시도. 어떤 실패도 던지지 않는다 —
 * plan:null 이면 호출자는 계획 없이 본문을 생성한다.
 */
export async function generateContentPlan(args: {
  item: ContentItem;
  knowledge: ContentKnowledgePacket;
  planContext: ContentPlanContext;
  /** 기획 단계를 끝내야 하는 시각(ms). 재시도도 이 안에서만 한다. 없으면 제한 없음. */
  deadline?: number;
  /** 배치가 판정기와 같은 클라이언트를 쓸 때 넘긴다. 없으면 환경변수 키로 만든다. */
  client?: Anthropic;
  /** 시스템 프롬프트. 없으면 기본(지금과 같다). 병원 일괄 생성만 "clinic" 을 준다. */
  promptProfile?: ContentPromptProfile;
}): Promise<ContentPlanGenerationResult> {
  const strategy = args.planContext.plan;
  const axis = args.planContext.axis;
  if (!strategy || !axis || (!args.client && !process.env.ANTHROPIC_API_KEY)) {
    return { plan: null, usage: null, failure: "planner_unavailable" };
  }

  const model = contentGenerationModel();
  const validationContext: PlanValidationContext = {
    questionIds: args.planContext.questions.map((question) => question.prompt_id),
    brandTerms: args.knowledge.brandTerms,
    restrictions: args.knowledge.restrictions,
    policy: strategy.productPolicy,
    entityScope: strategy.searchIntent.entityScope,
  };
  const basePrompt = buildPlanPrompt(args);

  const client =
    args.client ??
    new Anthropic({
      apiKey: process.env.ANTHROPIC_API_KEY,
      // 스트리밍이라 응답 시작까지의 한도다. 전체 소요는 args.deadline 이 끊는다.
      timeout: 60_000,
      maxRetries: 1,
    });

  let inputTokens = 0;
  let outputTokens = 0;
  let prompt = basePrompt;
  let failure = "plan_validation_failed";

  for (let attempt = 0; attempt < 2; attempt++) {
    if (
      args.deadline !== undefined &&
      args.deadline - Date.now() < PLAN_MIN_ATTEMPT_MS
    ) {
      if (attempt === 0) failure = "plan_time_budget";
      break;
    }
    let text: string;
    try {
      const call = await callPlanner(client, model, prompt, args.deadline, planSystemPrompt(args.promptProfile));
      text = call.text;
      inputTokens += call.inputTokens;
      outputTokens += call.outputTokens;
    } catch (error) {
      console.error("[content-plan-generation] provider failed", {
        itemId: args.item.id,
        error: error instanceof Error ? error.message : error,
      });
      failure = "plan_provider_failed";
      break;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      failure = "plan_invalid_json";
      prompt = `${basePrompt}\n\n## 수정 지시\n\n이전 응답이 유효한 JSON이 아니었습니다. 스키마에 맞는 JSON만 반환하세요.`;
      continue;
    }
    const draft = ContentPlanDraftSchema.safeParse(parsed);
    if (!draft.success) {
      failure = "plan_schema_mismatch";
      prompt = `${basePrompt}\n\n## 수정 지시\n\n이전 계획이 스키마를 벗어났습니다: ${draft.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ")}`;
      continue;
    }
    const validation = validateContentPlanDraft(draft.data, validationContext);
    if (validation.errors.length > 0) {
      failure = "plan_validation_failed";
      prompt = `${basePrompt}\n\n## 수정 지시\n\n이전 계획의 문제를 모두 고쳐 다시 설계하세요:\n${validation.errors
        .map((error, index) => `${index + 1}. ${error}`)
        .join("\n")}`;
      continue;
    }

    const plan = assembleContentPlan({
      validation,
      strategy,
      targetAxis: { id: axis.id, label: axis.label, kind: axis.kind },
      targetQuestions: args.planContext.questions.map((question) => ({
        id: question.prompt_id,
        text: question.text,
        category_code: question.category_code,
      })),
      hook: draft.data.hook,
      summaryPoints: draft.data.summary_points,
      heroImageCaption: draft.data.hero_image_caption,
      generatedAt: new Date().toISOString(),
      extraWarnings:
        args.planContext.axisMismatches.length > 0
          ? [
              `타겟 질문 ${args.planContext.axisMismatches.join(", ")} 의 가치 축이 공략 축과 다릅니다`,
            ]
          : [],
    });
    return {
      plan,
      usage: {
        provider: "anthropic",
        model,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cost_usd: computeCost(model, inputTokens, outputTokens),
      },
      failure: null,
    };
  }

  console.warn("[content-plan-generation] falling back to planless generation", {
    itemId: args.item.id,
    failure,
  });
  return {
    plan: null,
    usage:
      inputTokens + outputTokens > 0
        ? {
            provider: "anthropic",
            model,
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cost_usd: computeCost(model, inputTokens, outputTokens),
          }
        : null,
    failure,
  };
}
