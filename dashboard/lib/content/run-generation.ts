import { CONTENT_PROMPT_VERSION } from "./execution-contracts";
import type { ContentExecutionUsage } from "./execution-contracts";
import { sha256 } from "./hash";
import {
  ContentMutationNotAllowedError,
  assertBatchItemNotLocked,
  type ContentItem,
} from "./contracts";
import {
  ContentVersionConflictError,
  completeGeneratedContentItem,
  getContentItem,
} from "./index";
import {
  buildContentGenerationPrompt,
  contentGenerationModel,
  generateContentDraft,
} from "./generation";
import {
  beginContentGenerationRun,
  failContentGenerationRun,
  recordContentGenerationArtifacts,
} from "./execution";
import { loadContentKnowledge, type ContentKnowledgePacket } from "./knowledge";
import { loadContentPlanContext, type ContentPlanContext } from "./plan-context";
import type { ContentPlanV2 } from "./plan-contracts";
import type { EvidenceGap } from "./planning";
import { generateContentPlan } from "./plan-generation";
import {
  ContentQaGateError,
  qaFixInstructions,
  runFullContentQa,
  type ContentQaResult,
} from "./qa";
import { getValueAxes } from "../value-axes";
import { resolveValueAxes } from "../value-axes/contracts";
import { appendClosingBlock, buildClosingBlock, pickRelatedContentLinks } from "./closing-block";

/**
 * 콘텐츠 1건의 생성 체인 — 기획(최초 생성만) → 본문 → 결정론 QA(1회 자동 수정) →
 * 마무리 블록 → 저장·원장 기록. 생성 API 라우트와 자동 발행 스크립트
 * 같은 배치 스크립트가 같은 경로를 타도록 라우트 본문을 그대로 옮겼다.
 *
 * 실패는 예외로 던진다(원장은 이 함수 안에서 닫는다). 계획이 blocked 이면 생성을
 * 시도하지 않고 { status: "blocked" } 를 돌려준다.
 */
export interface RunContentGenerationArgs {
  brand: string;
  itemId: string;
  expectedVersion: number;
  /** accounts.id — content_items.created_by/updated_by FK. */
  actorId: string;
  feedback?: string;
  /**
   * 자동 발행처럼 DB 타겟 링크 밖의 질문(감사 질문셋에 없는 약점 질문)으로 계획을
   * 세울 때 미리 조립한 컨텍스트. undefined 면 DB 타겟으로 로드한다.
   */
  planContextOverride?: ContentPlanContext | null;
  /**
   * 전체 시간 예산(ms). 라우트는 maxDuration(300초) 안에서 끝나야 하므로 넘기고, 배치 스크립트는
   * 생략한다(제한 없음). 기획은 예산의 절반까지만 쓰고 나머지는 본문·QA 자동 수정에 남긴다.
   */
  timeBudgetMs?: number;
}

/** 생성 API 라우트의 시간 예산 — maxDuration 300초에서 저장·응답 여유 15초를 뺐다. */
export const ROUTE_GENERATION_TIME_BUDGET_MS = 285_000;

export type RunContentGenerationResult =
  | { status: "blocked"; evidenceGaps: readonly EvidenceGap[] }
  | {
      status: "generated";
      item: ContentItem;
      usage: ContentExecutionUsage;
      operation: "generate" | "revise";
      planContext: ContentPlanContext | null;
      contentPlan: ContentPlanV2 | null;
      qa: ContentQaResult | null;
    };

function sumUsage(
  base: ContentExecutionUsage,
  extra: ContentExecutionUsage | null,
): ContentExecutionUsage {
  if (!extra) return base;
  const cost =
    base.cost_usd === null && extra.cost_usd === null
      ? null
      : (base.cost_usd ?? 0) + (extra.cost_usd ?? 0);
  return {
    ...base,
    input_tokens: base.input_tokens + extra.input_tokens,
    output_tokens: base.output_tokens + extra.output_tokens,
    cost_usd: cost === null ? null : Number(cost.toFixed(6)),
  };
}

function qaInputFor(
  knowledge: ContentKnowledgePacket,
  planContext: ContentPlanContext | null,
  contentLength: ContentItem["length"],
) {
  return {
    brandTerms: knowledge.brandTerms,
    restrictions: knowledge.restrictions,
    policy: planContext?.plan?.productPolicy ?? null,
    questionTexts: (planContext?.questions ?? []).map(
      (question) => question.text,
    ),
    allowedExternalUrls: knowledge.allowedExternalUrls,
    factReferenceText: knowledge.factReferenceText,
    contentLength,
  };
}

function generationAllowed(item: ContentItem, expectedVersion: number): void {
  assertBatchItemNotLocked(item);
  if (item.version !== expectedVersion) {
    throw new ContentVersionConflictError();
  }
  if (!["requested", "drafting"].includes(item.status)) {
    throw new ContentMutationNotAllowedError(item.status);
  }
}

export async function runContentGeneration(
  args: RunContentGenerationArgs,
): Promise<RunContentGenerationResult> {
  const { brand, actorId, feedback } = args;
  const startedAt = Date.now();
  const deadline =
    args.timeBudgetMs === undefined ? undefined : startedAt + args.timeBudgetMs;
  const planDeadline =
    args.timeBudgetMs === undefined
      ? undefined
      : startedAt + Math.floor(args.timeBudgetMs / 2);
  let runId: string | null = null;
  let contentPlan: ContentPlanV2 | null = null;
  let qaResult: ContentQaResult | null = null;
  try {
    const item = await getContentItem(brand, args.itemId);
    generationAllowed(item, args.expectedVersion);
    const knowledge = await loadContentKnowledge(brand);
    // 공략 축 라벨 — 프롬프트에 주입되므로 원장 해시 계산에도 동일하게 반영.
    const targetAxisLabel = item.target_axis
      ? resolveValueAxes(await getValueAxes(brand)).find(
          (axis) => axis.id === item.target_axis,
        )?.label
      : undefined;
    // 타겟 질문·축·팩트북 근거로 결정론적 계획을 세운다. 컨텍스트가 없으면
    // (타겟 미연결·저장소 미구성) 기존 topic 단독 경로 그대로 동작한다.
    const planContext =
      args.planContextOverride !== undefined
        ? args.planContextOverride
        : await loadContentPlanContext(brand, item);
    if (planContext?.plan?.generationReadiness === "blocked") {
      // 유형 혼합·비교 대상 누락·필수 근거 부재 — 문장으로 숨기지 않고
      // 타겟/팩트북 보강 대상으로 돌려보낸다 (v2 계약 §10.1).
      return { status: "blocked", evidenceGaps: planContext.plan.evidenceGaps };
    }
    const operation = item.body_markdown.trim()
      ? ("revise" as const)
      : ("generate" as const);

    // 기획 호출은 최초 생성에서만 — 수정(revise)은 운영자가 다듬은 본문
    // 구조를 존중한다. 기획 실패는 로그만 남기고 계획 없이 진행한다.
    let planUsage: ContentExecutionUsage | null = null;
    if (operation === "generate" && planContext?.plan) {
      const planned = await generateContentPlan({
        item,
        knowledge,
        planContext,
        deadline: planDeadline,
      });
      contentPlan = planned.plan;
      planUsage = planned.usage;
    }

    const prompt = buildContentGenerationPrompt(
      item,
      knowledge,
      feedback,
      targetAxisLabel,
      planContext,
      contentPlan,
    );
    const model = contentGenerationModel();
    runId = await beginContentGenerationRun({
      brand,
      itemId: item.id,
      requestVersion: item.version,
      actorId,
      operation,
      model,
      promptVersion: CONTENT_PROMPT_VERSION,
      promptHash: sha256(prompt),
      knowledgeHash: knowledge.hash,
    });

    let generated = await generateContentDraft({
      item,
      knowledge,
      feedback,
      targetAxisLabel,
      planContext,
      plan: contentPlan,
      deadline,
    });
    let usage = sumUsage(generated.usage, planUsage);

    // 결정론 QA — 하드게이트 위반은 지적 항목만 대상으로 1회 자동 수정한다.
    const qaBase = qaInputFor(knowledge, planContext, item.length);
    qaResult = runFullContentQa({
      ...qaBase,
      markdown: generated.draft.body_markdown,
      auxiliaryText: `${generated.draft.title}\n${generated.draft.summary}`,
    });
    if (qaResult.hard_failures.length > 0) {
      const fixed = await generateContentDraft({
        item: {
          ...item,
          title: generated.draft.title,
          summary: generated.draft.summary,
          body_markdown: generated.draft.body_markdown,
        },
        knowledge,
        feedback: qaFixInstructions(qaResult),
        targetAxisLabel,
        planContext,
        plan: contentPlan,
        deadline,
      });
      const fixedQa = runFullContentQa({
        ...qaBase,
        markdown: fixed.draft.body_markdown,
        auxiliaryText: `${fixed.draft.title}\n${fixed.draft.summary}`,
      });
      usage = sumUsage(fixed.usage, usage);
      if (fixedQa.hard_failures.length > 0) {
        qaResult = fixedQa;
        throw new ContentQaGateError(fixedQa);
      }
      generated = { ...fixed, usage };
      qaResult = fixedQa;
    }

    // 마무리 블록(CTA·관련 글·작성 기준일·면책) — LLM이 아니라 서버가 결정론적으로
    // 붙인다(날짜·링크 사실성, ctaMax 정책 준수를 코드로 보장). QA는 LLM 본문만 본다.
    const relatedItems = await pickRelatedContentLinks({
      brand,
      excludeItemId: item.id,
      targetAxis: item.target_axis || undefined,
    });
    const closingBlock = buildClosingBlock({
      brandName: knowledge.brandName,
      officialUrl: knowledge.officialUrl,
      productPolicy: planContext?.plan?.productPolicy ?? null,
      relatedItems,
      generatedAt: new Date(),
    });
    generated = {
      ...generated,
      draft: {
        ...generated.draft,
        body_markdown: appendClosingBlock(generated.draft.body_markdown, closingBlock),
      },
    };

    const updated = await completeGeneratedContentItem({
      brand,
      actorId,
      id: item.id,
      expectedVersion: item.version,
      runId,
      draft: generated.draft,
      source: operation === "revise" ? "ai_revision" : "ai_generation",
      usage,
      outputHash: generated.outputHash,
    });
    // 원장에 계획·QA 스냅샷을 붙인다 (0020, best-effort).
    await recordContentGenerationArtifacts({
      brand,
      runId,
      plan: contentPlan,
      qa: qaResult,
    });

    return {
      status: "generated",
      item: updated,
      usage,
      operation,
      planContext,
      contentPlan,
      qa: qaResult,
    };
  } catch (error) {
    if (runId) {
      try {
        await failContentGenerationRun({
          brand,
          runId,
          errorCode:
            error instanceof Error &&
            "code" in error &&
            typeof error.code === "string"
              ? error.code
              : "content_generation_failed",
          stale: error instanceof ContentVersionConflictError,
        });
        // 실패한 run 에도 계획·QA 스냅샷을 남겨 반려 사유를 추적한다.
        await recordContentGenerationArtifacts({
          brand,
          runId,
          plan: contentPlan,
          qa: qaResult,
        });
      } catch {
        console.error("[content-generate] failed to close audit run");
      }
    }
    throw error;
  }
}
