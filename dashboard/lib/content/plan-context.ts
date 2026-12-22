import type { ContentItem, ContentTargetView } from "./contracts";
import {
  planContentStrategy,
  type ContentPlanningResult,
  type TargetQuestionCategory,
} from "./planning";
import { listContentTargetsByItem } from "./targets";
import { loadBrandData } from "../report/data";
import { factbookNeedsConfirmation, loadFactbook } from "../brands/factbook";
import { getValueAxes } from "../value-axes";
import { resolveValueAxes, type ResolvedValueAxis } from "../value-axes/contracts";

/**
 * 콘텐츠 생성 시점의 계획 컨텍스트 — 가치 축 작업(타겟 질문의 value_axis)과
 * 생성 로직 고도화 작업(planContentStrategy)을 잇는 접점.
 *
 * 아이템에 연결된 타겟 프롬프트의 실제 질문 본문·유형·축을 최신 감사
 * 산출물에서 되살리고, 팩트북 확정 상태를 근거 입력으로 바꿔 결정론적
 * planner를 실행한다. 어떤 로드가 실패해도 생성 자체는 막지 않는다 —
 * 컨텍스트가 없으면 기존 단일 topic 경로로 동작한다(fail-soft).
 *
 * 설계 문서: docs/content_generation_v2_plan_20260726.md §12,
 *           docs/value_axes_redesign_plan_20260726.md P4.
 */

const PLANNER_CATEGORY_CODES: readonly TargetQuestionCategory[] = [
  "NEUTRAL",
  "BRAND_ONLY",
  "COMP_ONLY",
  "H2H",
];

export interface PlanTargetQuestion {
  prompt_id: string;
  text: string;
  /** 감사 산출물의 원본 코드 — planner에는 4유형만 전달된다. */
  category_code: string;
  value_axis: string;
  target_competitor: string;
  intent_id: string;
}

export interface PromptMetaRow {
  prompt_text: string;
  category_code: string;
  value_axis: string;
  target_competitor: string;
  intent_id: string;
}

export interface PlanEvidenceInput {
  /** 팩트북이 존재하고 고객 확인(confirm)이 최신 버전인가. */
  factbookConfirmed: boolean;
  /** 사실 성격 섹션(products·certifications·claims) 항목 수 근사치. */
  relevantFactCount: number;
}

export interface ContentPlanContext {
  /** 질문 본문이 확인된 타겟 — 생성 프롬프트에 그대로 주입된다. */
  questions: PlanTargetQuestion[];
  /** 공략 축 + 유효 질문이 있을 때만 실행된 결정론적 계획. */
  plan: ContentPlanningResult | null;
  /** item.target_axis 가 가리키는 확정 축 정의 (없으면 null). */
  axis: ResolvedValueAxis | null;
  /** item.target_axis와 다른 value_axis를 가진 prompt_id 목록. */
  axisMismatches: string[];
}

function plannerCategory(code: string): TargetQuestionCategory | null {
  const normalized = code.trim().toUpperCase();
  return (PLANNER_CATEGORY_CODES as readonly string[]).includes(normalized)
    ? (normalized as TargetQuestionCategory)
    : null;
}

/**
 * 순수 조립 — IO 없이 타겟·메타·축·근거를 planner 입력으로 잇는다.
 * 질문 본문이 하나도 확인되지 않으면 null(레거시 topic 경로 유지).
 */
export function assemblePlanContext(args: {
  item: Pick<ContentItem, "target_axis">;
  targets: readonly ContentTargetView[];
  promptMeta: ReadonlyMap<string, PromptMetaRow>;
  axes: readonly ResolvedValueAxis[];
  evidence: PlanEvidenceInput;
}): ContentPlanContext | null {
  const questions: PlanTargetQuestion[] = [];
  for (const target of args.targets) {
    const meta = args.promptMeta.get(target.prompt_id);
    if (!meta?.prompt_text.trim()) continue;
    questions.push({
      prompt_id: target.prompt_id,
      text: meta.prompt_text.trim(),
      category_code: meta.category_code.trim().toUpperCase(),
      value_axis: meta.value_axis.trim(),
      target_competitor: meta.target_competitor.trim(),
      intent_id: meta.intent_id.trim() || target.intent_id.trim(),
    });
  }
  if (questions.length === 0) return null;

  const targetAxisId = args.item.target_axis.trim();
  const axisMismatches = targetAxisId
    ? questions
        .filter(
          (question) =>
            question.value_axis && question.value_axis !== targetAxisId,
        )
        .map((question) => question.prompt_id)
    : [];

  const axis = targetAxisId
    ? args.axes.find((candidate) => candidate.id === targetAxisId)
    : undefined;
  const plannerQuestions = questions.flatMap((question) => {
    const categoryCode = plannerCategory(question.category_code);
    if (!categoryCode) return [];
    return [
      {
        id: question.prompt_id,
        text: question.text,
        categoryCode,
        clusterId: question.intent_id || undefined,
        targetCompetitor: question.target_competitor || undefined,
      },
    ];
  });

  let plan: ContentPlanningResult | null = null;
  if (axis && plannerQuestions.length > 0) {
    try {
      plan = planContentStrategy({
        targetAxis: { id: axis.id, label: axis.label, kind: axis.kind },
        targetQuestions: plannerQuestions,
        evidence: {
          approvedCaseCount: 0, // 승인 사례 저장소 미도입 — 사례형은 자동 선택되지 않는다.
          relevantFactCount: args.evidence.relevantFactCount,
          factbookConfirmed: args.evidence.factbookConfirmed,
        },
      });
    } catch (error) {
      console.warn("[content-plan] planner rejected input", {
        error: error instanceof Error ? error.message : error,
      });
    }
  }

  return { questions, plan, axis: axis ?? null, axisMismatches };
}

/** 최신 감사 산출물의 질문 메타(prompt_id → 본문·유형·축). 실패하면 빈 맵. */
export async function loadPromptMeta(
  brand: string,
): Promise<Map<string, PromptMetaRow>> {
  const promptMeta = new Map<string, PromptMetaRow>();
  try {
    const brandData = await loadBrandData(brand, null, null, {
      includeCitationSummary: false,
      includeParsedEnrichment: false,
    });
    for (const row of brandData?.byPrompt ?? []) {
      promptMeta.set(row.prompt_id, {
        prompt_text: row.prompt_text ?? "",
        category_code: row.category_code ?? "",
        value_axis: row.value_axis ?? "",
        target_competitor: row.target_competitor ?? "",
        intent_id: row.intent_id ?? "",
      });
    }
  } catch (error) {
    console.error("[content-plan] prompt meta load failed", { brand, error });
  }
  return promptMeta;
}

/** 팩트북 확정 상태·사실 수 — planner 근거 입력. 실패하면 미확정·0건. */
export async function loadPlanEvidence(brand: string): Promise<PlanEvidenceInput> {
  const evidence: PlanEvidenceInput = {
    factbookConfirmed: false,
    relevantFactCount: 0,
  };
  try {
    const state = await loadFactbook(brand);
    if (state.availability) {
      evidence.factbookConfirmed = !factbookNeedsConfirmation(state.factbook);
      const payload = state.factbook.payload;
      evidence.relevantFactCount =
        payload.products.length +
        payload.certifications.length +
        payload.claims.length;
    }
  } catch (error) {
    console.error("[content-plan] factbook load failed", { brand, error });
  }
  return evidence;
}

/** 브랜드 확정 가치 축. 실패하면 빈 목록. */
export async function loadPlanAxes(brand: string): Promise<ResolvedValueAxis[]> {
  try {
    return resolveValueAxes(await getValueAxes(brand));
  } catch (error) {
    console.error("[content-plan] value axes load failed", { brand, error });
    return [];
  }
}

/**
 * 생성 API용 로더. 타겟이 없거나 저장소가 준비되지 않았으면 null.
 * 개별 소스 실패는 로그만 남기고 사용 가능한 범위로 조립한다.
 */
export async function loadContentPlanContext(
  brand: string,
  item: ContentItem,
): Promise<ContentPlanContext | null> {
  let targets: ContentTargetView[] = [];
  try {
    targets = (await listContentTargetsByItem(brand, [item.id])).get(item.id) ?? [];
  } catch (error) {
    console.error("[content-plan] target load failed", { brand, error });
    return null;
  }
  if (targets.length === 0) return null;

  const [promptMeta, evidence, axes] = await Promise.all([
    loadPromptMeta(brand),
    loadPlanEvidence(brand),
    loadPlanAxes(brand),
  ]);

  const context = assemblePlanContext({
    item,
    targets,
    promptMeta,
    axes,
    evidence,
  });
  if (context && context.axisMismatches.length > 0) {
    console.warn("[content-plan] target_axis mismatch", {
      brand,
      itemId: item.id,
      targetAxis: item.target_axis,
      prompts: context.axisMismatches,
    });
  }
  return context;
}
