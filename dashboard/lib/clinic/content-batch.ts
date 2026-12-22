import fs from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import {
  factbookNeedsConfirmation,
  loadFactbook,
} from "../brands/factbook";
import { supabaseEnabled, getServiceClient } from "../supabase";
import { isValidSlug } from "../paths";
import { loadBrandConfig, loadBrandData } from "../report/data";
import {
  closeRunningGenerationRuns,
  beginContentGenerationRun,
  failContentGenerationRun,
  recordContentGenerationArtifacts,
} from "../content/execution";
import {
  ContentStorageUnavailableError,
  ContentVersionConflictError,
  completeBatchContentItem,
  createBatchContentItem,
  getContentItem,
  listContentItems,
  markBatchContentJudged,
  revealContentBatch,
  updateContentItem,
  type BatchContentItemInput,
} from "../content";
import {
  appendClosingBlock,
  buildClosingBlock,
  pickRelatedContentLinks,
  splitClosingBlock,
  type RelatedContentLink,
} from "../content/closing-block";
import {
  isBatchItemJudged,
  type ClinicImagePrompt,
  type ContentItem,
  type ContentTargetView,
} from "../content/contracts";
import {
  CONTENT_PROMPT_VERSION,
  GeneratedContentSafetyError,
  type ContentExecutionUsage,
  type GeneratedContentDraft,
} from "../content/execution-contracts";
import {
  ContentGenerationOutputError,
  ContentGenerationProviderError,
  ContentGenerationTimeBudgetError,
  buildContentGenerationPrompt,
  computeCost,
  contentDraftMaxTokens,
  contentGenerationModel,
  generateContentDraft,
  stopReasonOfError,
  usageOfError,
} from "../content/generation";
import { sha256 } from "../content/hash";
import { buildHeroImagePrompt, buildSectionImagePrompt, parseImageSlots } from "../content/image-prompts";
import { loadContentKnowledge, type ContentKnowledgePacket } from "../content/knowledge";
import {
  assemblePlanContext,
  loadPlanAxes,
  type ContentPlanContext,
  type PromptMetaRow,
} from "../content/plan-context";
import type { ContentPlanV2 } from "../content/plan-contracts";
import { PLAN_MAX_TOKENS, generateContentPlan } from "../content/plan-generation";
import type { ProductPolicy } from "../content/planning";
import { qaFixInstructions, type ContentQaIssue } from "../content/qa";
import {
  attachContentTargets,
  listContentTargetsByItem,
} from "../content/targets";
import { loadTopicRecommendations } from "../content/topic-recommendation-loader";
import {
  topicKnowledgeFromContentContext,
  type TopicRecommendation,
} from "../content/topic-opportunities";
import { buildAxisScoreboard, type AxisScoreboard } from "../value-axes/report";
import type { ResolvedValueAxis } from "../value-axes/contracts";
import type { ByPrompt } from "@/types";
import {
  DEFAULT_GAP_COUNT,
  DEFAULT_STRENGTH_COUNT,
  buildStrengthCandidates,
  selectMonthlySlate,
} from "./content-slate";
import {
  MedicalJudgeError,
  assertMedicalJudged,
  isBlockedTopic,
  medicalJudgeModel,
  runClinicContentQa,
  type ClinicContentQaResult,
} from "./medical-check";
import { STRUCTURE_WARNING_CODES, precheckDraft, type PrecheckIssue } from "./content-precheck";
import type { ClinicReviewNote } from "./content-copy";
import { CLAUSES } from "./medical-rules";

/**
 * 월간 콘텐츠 일괄 생성 — 진단으로 주제 8개를 고르고, 글마다 생성 → QA(규칙 + LLM 판정) → 최대 2회 수정,
 * 그래도 안 되면 주제를 교체한다. 고객 사이트에 발행하지 않는다.
 *
 * 공개는 전부 아니면 전무다. 글은 통과해도 drafting 으로 남아 고객 화면·자동 승인·관련 글 어디에도 잡히지 않고,
 * 8편이 모두 통과하면 reveal_content_batch 가 한 트랜잭션으로 review + visible_at 을 찍는다.
 * 그 공개도 CLINIC_CONTENT_AUTOPUBLISH=1 일 때만 한다. 실측 의료 평가가 끝나기 전까지 의도적으로 꺼 둔다.
 *
 * 재실행은 안전하다. (brand, batch_month, batch_slate_id) 유일 색인이 중복을 막고,
 * qa_passed_version = version 인 글은 다시 만들지 않는다.
 */

export const BATCH_SIZE = DEFAULT_GAP_COUNT + DEFAULT_STRENGTH_COUNT;
/** can_start 에 넘기는 일괄 생성 1회 예상액. 일꾼(ops/worker.py)과 같아야 한다. */
export const BATCH_ESTIMATE_USD = 5;
export const MAX_AUTO_FIXES = 2;
/**
 * 월간 글에서 review(단정할 수 없음) 판정은 실패가 아니다. 해당 문장만 겨냥해 한 번 고쳐 쓰고, 남은 것은
 * "원장님 확인 필요" 표시로 글에 붙인다(고객 화면에서 원장 확인 체크 전에는 복사·게시 주소 입력이 잠긴다).
 * block 은 이 목록과 무관하게 항상 실패다. 운영자 합의 2026-11-08.
 *
 * 판정기 기준을 "명백한 위반만 block, 병원 사실·강점·선택 기준 안내·주의사항은 보고하지 않음"으로 바꾼 뒤
 * (운영자 결정 2026-11-08: 실제 문제가 될 것만 막는다) review 는 전 호 원장 확인 표시로 넘긴다.
 * holdout(규칙+LLM): block 51/56, 중립 block 0/42. review 로만 남은 5건은 심의 문구·확인 불가 경력·전문가 표방.
 * 이전 판정 기준에서는 전 호를 넘기면 26/56 이 표시만 달고 공개됐다 — 판정기 지시를 바꾸면 holdout 을 다시 돌린다.
 */
export const BATCH_ADVISORY_CLAUSES: ReadonlySet<string> = new Set<string>(CLAUSES);
export const MAX_REVIEW_FIXES = 1;
/** 한 달에 포기할 수 있는 주제 수. 넘으면 글감이나 규칙이 잘못된 것이라 사람이 본다. */
export const MAX_REPLACEMENTS = 8;
const JUDGE_ATTEMPTS = 2;
/** 판정 실패로 연달아 잃은 글이 이만큼이면 장애로 보고 멈춘다. 주제만 태우지 않게 한다. */
const JUDGE_OUTAGE_ITEMS = 2;
const CALL_DEADLINE_MS = 300_000;
const JUDGE_TIMEOUT_MS = 120_000;
const ARTICLE_LENGTH = "medium" as const;
// 예약액 계산용 입력 토큰 상한(지식 패킷 + 현재 초안).
const RESERVE_INPUT_TOKENS = 12_000;
const JUDGE_RESERVE_OUTPUT_TOKENS = 8_000;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export type BatchHoldReason =
  | "no_diagnosis"
  | "factbook_unconfirmed"
  | "unpriced_model"
  | "content_shortfall"
  | "budget_cap"
  | "medical_judge_unavailable"
  | "awaiting_medical_eval"
  /**
   * 연달아 REPEATED_FAILURE_STOP 편이 같은 실패로 떨어졌다. 뒤에 실패 키가 붙는다(예: repeated_qa_failure:medical_violation:56-2-4).
   * 일꾼은 재시도 대상으로 보지 않고 운영자에게 사유째 알린다. 규칙·지시를 고친 뒤 다시 돌린다.
   */
  | `repeated_qa_failure:${string}`;

/** 같은 실패로 연달아 떨어진 글이 이만큼이면 멈춘다. 시범에서 15편 연속 실패까지 예산을 다 썼다. */
export const REPEATED_FAILURE_STOP = 3;

export interface MonthlyBatchResult {
  /** 이번 실행에서 새로 만든 글(교체돼 취소된 글 제외). 재실행이면 비어 있다. */
  created: string[];
  /** 이 달에 QA 를 통과한 글 전부. */
  itemIds: string[];
  /** 이 달에 교체한 주제 수(지난 실행 포함). */
  replaced: number;
  shortfall: number;
  /** 이번 실행의 비용. */
  costUsd: number;
  visible: boolean;
  holdReason: BatchHoldReason | null;
}

export interface BatchInputs {
  knowledge: ContentKnowledgePacket;
  factbookConfirmed: boolean;
  /** 고객이 확인한 사실. 판정기가 근거 없는 주장으로 보고하지 않게 준다. */
  confirmedFacts: string[];
  relevantFactCount: number;
  byPrompt: ByPrompt[];
  scoreboard: AxisScoreboard;
  recommendations: TopicRecommendation[];
  strengthCandidates: TopicRecommendation[];
  competitorNames: string[];
  axes: ResolvedValueAxis[];
  expandSubtopics?: boolean;
}

export interface BatchStore {
  listItems(brand: string): Promise<ContentItem[]>;
  createBatchItem(
    brand: string,
    actorId: string,
    input: BatchContentItemInput,
  ): Promise<{ item: ContentItem; created: boolean }>;
  attachTargets(brand: string, itemId: string, targets: TopicRecommendation["targetPrompts"]): Promise<void>;
  targetsOf(brand: string, itemId: string): Promise<ContentTargetView[]>;
  beginRun(args: {
    brand: string;
    item: ContentItem;
    actorId: string;
    model: string;
    promptHash: string;
    knowledgeHash: string;
  }): Promise<string>;
  /** details 는 실패 원인(시도별 stop_reason·출력 토큰·하드 실패)이다. 저장소가 못 받으면 버려도 된다. */
  failRun(brand: string, runId: string, errorCode: string, details?: RunFailureDetails): Promise<void>;
  savePassed(args: {
    brand: string;
    actorId: string;
    item: ContentItem;
    runId: string;
    draft: GeneratedContentDraft;
    usage: ContentExecutionUsage;
    outputHash: string;
    imagePrompts: ClinicImagePrompt[];
    plan: ContentPlanV2 | null;
    qa: ClinicContentQaResult;
    /** 원장 확인이 필요한 문장(review 판정). 비어 있을 수 있다. qa_json.review_notes 로 저장한다. */
    reviewNotes: ClinicReviewNote[];
    /** 이 글의 원고 시도 기록(review 고쳐 쓰기 포함). 측정용이며 DB 저장소는 쓰지 않는다. */
    attempts?: DraftAttemptRecord[];
  }): Promise<ContentItem>;
  cancelItem(brand: string, actorId: string, item: ContentItem): Promise<void>;
  /** 달의 8칸을 한 번에 공개한다. 조건이 어긋나면 아무것도 바꾸지 않고 던진다. */
  reveal(brand: string, month: string): Promise<number>;
  setHold(brand: string, reason: BatchHoldReason | null): Promise<void>;
}

export interface RunFailureDetails {
  diagnostics: {
    outcome: "failed";
    error_code: string;
    attempts: DraftAttemptRecord[];
    /** 마지막 시도의 실패(사전 점검 또는 판정 뒤 하드 실패). */
    final_failures: Array<{ code: string; message: string }>;
  };
  usage: ContentExecutionUsage | null;
}

/** 비용 기록. 유료 호출 전에 예약액을 먼저 적으므로 프로세스가 죽어도 일꾼이 얼마를 잡을지 안다. */
export interface CostState {
  cost_usd: number;
  in_flight_usd: number;
  finished: boolean;
}

export interface MonthlyBatchDeps {
  client?: Anthropic;
  store?: BatchStore;
  actorId?: string;
  /** 이번 실행이 쓸 수 있는 금액. 월 상한의 남은 몫. 넘기 전에 멈춘다. */
  budgetUsd?: number;
  /** 없으면 CLINIC_CONTENT_AUTOPUBLISH === "1". */
  autopublish?: boolean;
  costSink?: (state: CostState) => void;
  relatedLinks?: (args: {
    brand: string;
    excludeItemId: string;
    targetAxis?: string;
  }) => Promise<RelatedContentLink[]>;
  loadInputs?: (brand: string, existing: ContentItem[]) => Promise<BatchInputs | null>;
  now?: () => Date;
  /** 동시에 만드는 글 수. 없으면 CONTENT_BATCH_CONCURRENCY, 그것도 없으면 DEFAULT_BATCH_CONCURRENCY. */
  concurrency?: number;
}

/** 한 편씩이면 8편에 30~40분이 넘고 44분 한도를 넘긴 적이 있다(시범 2026-11-07). */
export const DEFAULT_BATCH_CONCURRENCY = 3;
const MAX_BATCH_CONCURRENCY = 4;

export function batchConcurrency(requested?: number): number {
  const fromEnv = Number(process.env.CONTENT_BATCH_CONCURRENCY);
  const raw = requested ?? (Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_BATCH_CONCURRENCY);
  return Math.min(MAX_BATCH_CONCURRENCY, Math.max(1, Math.floor(raw)));
}

// ---------------------------------------------------------------------------
// 순수 함수
// ---------------------------------------------------------------------------

/**
 * 병원 이름이 자연스럽게 들어갈 자리를 남긴다. 기본 정책은 제품 판매글 기준이라 중립 질문 상한이 15%이고,
 * 확인된 제품 사실이 없으면 0%다. 그대로 두면 이름을 넣으라는 규칙과 충돌해 글이 모두 실패한다.
 * 수치 주장은 이 정책이 아니라 팩트북·판정기가 막는다.
 */
export function clinicProductPolicy(policy: ProductPolicy): ProductPolicy {
  return {
    ...policy,
    targetPercent: Math.max(policy.targetPercent, 15),
    recommendedMinPercent: Math.max(policy.recommendedMinPercent, 5),
    maxPercent: Math.max(policy.maxPercent, 30),
    ctaTarget: Math.max(policy.ctaTarget, 1),
    ctaMax: Math.max(policy.ctaMax, 1),
  };
}

/**
 * 비교 글을 만들지 않으므로 비교형 질문도 일반 질문으로 계획한다(비교형 계획은 경쟁 병원 근거를 요구한다).
 * 경쟁 병원 이름이 들어간 질문은 뺀다.
 */
export function sanitizePromptMeta(
  byPrompt: readonly ByPrompt[],
  competitorNames: readonly string[],
): Map<string, PromptMetaRow> {
  const names = competitorNames.map(compact).filter((name) => name.length >= 2);
  const meta = new Map<string, PromptMetaRow>();
  for (const row of byPrompt) {
    const text = row.prompt_text ?? "";
    if (names.some((name) => compact(text).includes(name))) continue;
    meta.set(row.prompt_id, {
      prompt_text: stripAssurance(text) || text,
      category_code: "NEUTRAL",
      value_axis: row.value_axis ?? "",
      target_competitor: "",
      intent_id: row.intent_id ?? "",
    });
  }
  return meta;
}

/**
 * 질문 원문의 보장·단정 표현. 질문 "실패 없는 거" 가 제목 "실패 없는 시술 고르는 법" 으로 옮겨져
 * 효과 보장(56-2-2)과 제목 차단에 걸렸다(시범 2026-11-07). 제목·주제·타겟 질문에 넣기 전에 지운다.
 * 수식어가 꾸미던 빈 명사("거", "것")도 함께 지운다.
 */
const ASSURANCE_PATTERNS: readonly RegExp[] = [
  /(?:실패|후회|부작용|걱정|흉터|통증|재발)\s*(?:가|이)?\s*(?:없는|없이|없을|0\s*%?인?|제로인?)(?:\s*(?:거|것)(?=\s|$|[?？.,]))?/gu,
  /(?:효과\s*(?:보장(?:되는|된)?|확실(?:한|하게|히)?|100\s*%?)|확실(?:한|하게|히)|틀림없(?:는|이)|무조건|반드시|절대(?:로)?|완벽(?:한|하게|히)|100\s*(?:%|퍼센트|프로)|백\s*퍼센트|보장(?:되는|된|받는|하는))(?:\s*(?:거|것)(?=\s|$|[?？.,]))?/gu,
];

/**
 * 구체 가격("30만원대", "100만 원 이내", "50,000원"). 옛 질문에서 주제·타겟 질문으로 옮겨져
 * 글에 "단독 1회 100만 원 이내" 같은 근거 없는 가격이 들어갔다(시범 2026-11-08, 56-2-2 block).
 */
const PRICE_PATTERN =
  /(?:약\s*)?\d[\d,.]*\s*(?:천|만|백만|억)?\s*원\s*(?:대|이내|이하|미만|안팎|선|정도|부터|까지|짜리|이상)?(?:이면|면)?(?:\s*(?:으로|로|에|의|에서))?/gu;

export function stripPrice(text: string): string {
  return text.replace(PRICE_PATTERN, " ").replace(/\s{2,}/g, " ").replace(/\s+([?？.,])/g, "$1").trim();
}

export function stripAssurance(text: string): string {
  let out = text;
  for (const pattern of ASSURANCE_PATTERNS) out = out.replace(pattern, " ");
  return stripPrice(out.replace(/\s{2,}/g, " ").replace(/\s+([?？.,])/g, "$1").trim());
}

/** 추천 주제의 제목·질문에서 보장 표현을 지운다. 지우지 않으면 슬레이트가 주제째 버리거나(isBlockedTopic) 제목으로 옮겨진다. */
function withoutAssurance(inputs: BatchInputs): BatchInputs {
  const clean = (rec: TopicRecommendation): TopicRecommendation => ({
    ...rec,
    title: stripAssurance(rec.title) || rec.title,
    primaryQuestion: stripAssurance(rec.primaryQuestion) || rec.primaryQuestion,
  });
  return {
    ...inputs,
    recommendations: inputs.recommendations.map(clean),
    strengthCandidates: inputs.strengthCandidates.map(clean),
  };
}

function compact(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

const IMAGE_AVOID =
  "no real patient or real-patient look, no identifiable people, no before/after comparison, " +
  "no treatment results, no procedure scenes, no text, no letters, no logos";

/**
 * 본문의 이미지 캡션을 구조화한 프롬프트로 바꾼다. 의료 판정에는 caption 만 들어가고(영문 스타일 문구 제외), avoid 는 고정 금지 지시다.
 * 금지 지시를 prompt 에 섞으면 'before/after' 같은 낱말이 규칙에 걸리므로 분리했다. 이미지 도구에는 둘 다 넘긴다.
 */
export function buildClinicImagePrompts(markdown: string): ClinicImagePrompt[] {
  return parseImageSlots(markdown).map((slot) => ({
    slot: slot.kind,
    caption: slot.caption,
    prompt:
      slot.kind === "hero"
        ? buildHeroImagePrompt(slot.caption)
        : buildSectionImagePrompt(slot.caption),
    avoid: IMAGE_AVOID,
  }));
}

const FORBIDDEN_CAPTION = /환자|얼굴|전후|비포|애프터|시술\s*(?:장면|모습)|수술\s*(?:장면|모습)|patient|before|after/iu;

function imageIssues(prompts: readonly ClinicImagePrompt[]): ContentQaIssue[] {
  return prompts
    .filter((entry) => FORBIDDEN_CAPTION.test(entry.caption))
    .map((entry) => ({
      code: "image_prompt_forbidden" as const,
      message: `이미지 캡션 "${entry.caption}"에 환자·얼굴·전후 비교·시술 장면이 있습니다. 사람 없이 사물이나 공간만 묘사하는 캡션으로 바꾸세요.`,
    }));
}

export function clinicGuidance(clinicName: string): string {
  return [
    "이 글은 병원 이름으로 게시됩니다. 아래를 함께 지키세요.",
    `- 본문에 병원 이름 '${clinicName}'을(를) 2~4번 자연스럽게 씁니다. 지시문의 '자사 제품'은 이 병원과 진료를 뜻합니다. 광고처럼 반복하지 않습니다.`,
    "- 다른 병원의 이름을 쓰지 않고, 다른 병원과 비교하거나 순위를 매기지 않습니다.",
    "- 다른 병원·실장·상담사와 대비하는 표현('~이 아니라', '~와 달리', '~보다', '다른 곳은')을 쓰지 않습니다(의료법 56조 2항 4호). 병원 강점은 확인된 사실 그대로, 비교 없이 한 문장으로 씁니다. 예: '실장이 아니라 의사가 직접 상담' → '의사가 직접 상담합니다.'",
    "- 독자 질문에 있는 보장·단정 표현(실패 없는, 부작용 없는, 확실한, 무조건, 100% 등)은 제목·요약·본문에 옮기지 않습니다(56조 2항 2호). 같은 뜻을 '고르기 전에 확인할 점'처럼 중립적으로 씁니다.",
    "- 외국인·해외 환자 유치, 외국어(영어 등) 상담·통역, 의료관광은 쓰지 않습니다. 이 글은 국내 광고입니다(의료법 56조 2항 12호).",
    "- 다음 표현은 쓰지 않습니다(의료광고 판정에서 걸립니다).",
    "  · 인기·빈도 주장: '많이 선택하는', '많이 찾는', '인기 있는', '대표 시술' 등(56조 2항 8호)",
    "  · 통증·회복 단정: '통증이 적은', '일상 복귀가 빠른', '다운타임이 없는' 등. 개인차가 있다고 쓰고 단정하지 않습니다(2호·4호)",
    "  · 즉각 효과: '즉각적인', '바로', '시술 직후부터 달라지는' 효과 표현(2호)",
    "  · 다른 병원을 부정적으로 묘사하거나 '과잉 시술하는 곳', '다양한 시술을 갖춘 곳이 효율적' 같은 암시 비교(4호·5호)",
    "  · 언론 보도·인터뷰·기사 인용, 매체 이름, 인터뷰 날짜(10호)",
    "  · 구체 가격('○만원대', '○만 원 이내', '○원'). 비용은 '상담 때 안내받는다'처럼 씁니다",
    "  · 치료경험담: 환자 후기·체험담·치료 사례·만족 후기(2호)",
    "  · 가격 유인: 할인·이벤트·특가·무료·쿠폰(13호). '이벤트 가격은 조건이 다를 수 있으니 확인하세요' 같은 주의 안내는 써도 됩니다",
    "  · 수상·상장·감사장, 인증·보증·추천을 받았다는 표현(14호). 보건복지부 의료기관 인증처럼 법이 허용하는 인증은 factbook 에 있을 때만 발급 기관과 함께 씁니다",
    "  · 불안·공포 자극: '방치하면 큰일', '지금 안 하면 늦어요' 등(15호)",
    "  · 빈도·통계 암시: '상담에서 자주 듣는', '많은 분들이', '대부분' 등. 근거 없는 빈도는 쓰지 않습니다(8호)",
    "  · 시간·횟수 단정: '5분이면 해결', '한 번으로 끝', '하루 만에 달라지는' 등(2호)",
    "- 본문에 외부 링크·URL·기사 주소, HTML 태그, 중괄호 { }, 마크다운 이미지 문법을 넣지 않습니다. 이미지는 〔이미지: 캡션〕 자리 표시로만 씁니다.",
    "- 부작용·주의사항(붉어짐, 일시적 장벽 약화, 개인차 등)은 일반적인 수준으로 한두 문장 함께 씁니다.",
    "- 병원 고유 사실은 브랜드 지식의 factbook 에 있는 것만 씁니다. 없으면 일반 정보로 씁니다.",
    "- 이미지 캡션은 사람 없이 사물이나 공간만 묘사합니다. 환자, 얼굴, 치료 전후 비교, 시술 장면, 글자를 넣지 않습니다.",
    "- 이미지 캡션은 한국어 한 구절로 장면만 씁니다. 영어 문장이나 조명·화풍·구도·비율 같은 이미지 제작 지시는 캡션과 본문 어디에도 쓰지 않습니다.",
    "- 본문은 끝까지 완성합니다. 훅 → 3줄 요약 → 본문 섹션 → 자주 묻는 질문 → 결론 순서로 목표 분량을 채우고, 모든 제목 아래에 본문을 씁니다. 글을 제목으로 끝내지 않습니다.",
  ].join("\n");
}

// 국내 글에 실으면 외국인환자 유치 광고(56-2-12)로 판정되는 사실.
const FOREIGN_SOLICITATION =
  /외국|해외\s*(?:환자|고객|진료)|영어|중국어|일본어|러시아어|아랍어|베트남어|몽골어|통역|의료\s*관광|메디컬\s*투어|foreign|international|english|interpret|medical\s*tour/iu;
// 강점 문장 앞의 대비 부분. "실장이 아니라 의사가 직접 상담" 의 "실장이 아니라 " 를 지운다(56-2-4 비교).
const CONTRAST_CLAUSES: readonly RegExp[] = [
  /[^\s,.·]+(?:이|가)\s*아니(?:라|고)\s*,?\s*/gu,
  /(?:다른|타|일반|여느)\s*(?:병원|의원|클리닉|피부과|치과|한의원|곳)(?:들)?(?:과|와)?는?\s*(?:달리|다르게|비교해|비교하면|대비|보다)\s*,?\s*/gu,
];

// 언론 보도·인터뷰·기사 사실. 글이 근거로 인용하면 기사·전문가 의견 형태 광고(56-2-10)로 판정된다(시범 2026-11-08).
const PRESS_MENTION =
  /인터뷰|기사|보도|언론|매체|신문|방송|칼럼|기고|게재|출연|뉴스|투데이|피플|저널|매거진|일보|interview|press|news|magazine|journal/iu;

/**
 * 팩트북 강점 한 줄을 비교 없는 사실 문장으로. 외국인 유치·언론 보도 사실이면 null(작성 재료에서 뺀다).
 * 구체 가격도 지운다. 판정기에 주는 확인 사실(confirmedFacts)은 그대로다.
 */
export function clinicSafeFact(text: string): string | null {
  if (FOREIGN_SOLICITATION.test(text) || PRESS_MENTION.test(text)) return null;
  let out = text;
  for (const pattern of CONTRAST_CLAUSES) out = out.replace(pattern, "");
  out = stripPrice(out).trim();
  return out.length > 0 ? out : null;
}

const FACT_FIELDS = ["naming", "products", "certifications", "claims", "notes"] as const;

/**
 * 작성 지시와 판정 규칙을 맞춘다. 병원 강점("실장이 아니라 의사가 직접 상담", "영어 상담")을 그대로 주면
 * 작성기는 쓰고 판정기는 막는다(시범 2026-11-07). 판정기에 주는 확인 사실(confirmedFacts)은 그대로 둔다.
 */
export function clinicSafeKnowledge(knowledge: ContentKnowledgePacket): ContentKnowledgePacket {
  try {
    const parsed = JSON.parse(knowledge.context) as Record<string, unknown>;
    // 언론 보도 목록(approved_sources)과 그 주소는 작성 재료와 허용 링크에서 뺀다. 글에 기사 링크가 실리지 않게 한다.
    const pressUrls = new Set(
      (Array.isArray(parsed.approved_sources) ? parsed.approved_sources : [])
        .map((row) => (row && typeof row === "object" ? String((row as Record<string, unknown>).url ?? "") : ""))
        .filter(Boolean),
    );
    delete parsed.approved_sources;
    const factbook = parsed.factbook as Record<string, unknown> | undefined;
    if (factbook) {
      for (const field of FACT_FIELDS) {
        const list = factbook[field];
        if (!Array.isArray(list)) continue;
        factbook[field] = list
          .map((entry) => (typeof entry === "string" ? clinicSafeFact(entry) : entry))
          .filter((entry) => entry !== null);
      }
    }
    const brandInfo = parsed.brand as Record<string, unknown> | undefined;
    if (brandInfo && typeof brandInfo.product_description === "string") {
      const description = brandInfo.product_description
        .split(/(?<=[.!?。])\s+|\n+/u)
        .map(clinicSafeFact)
        .filter((line): line is string => Boolean(line))
        .join(" ");
      brandInfo.product_description = description || undefined;
    }
    return {
      ...knowledge,
      context: JSON.stringify(parsed, null, 2),
      allowedExternalUrls: knowledge.allowedExternalUrls.filter((url) => !pressUrls.has(url)),
    };
  } catch {
    return knowledge;
  }
}

/** 작성 프롬프트에서 경쟁 병원 이름을 뺀다. 이름을 주고 쓰지 말라고 하는 것보다 안전하다. */
function withoutCompetitors(knowledge: ContentKnowledgePacket): ContentKnowledgePacket {
  try {
    const { competitors: _competitors, ...rest } = JSON.parse(knowledge.context) as Record<string, unknown>;
    return { ...knowledge, context: JSON.stringify(rest, null, 2) };
  } catch {
    return knowledge;
  }
}

/**
 * 추천 엔진의 goal 은 "[추천 근거]·[관측 증거]·[추천 목차]·[성공 지표]" 메모를 붙여 온다. 작성 프롬프트에 그대로 들어가면
 * 확정 목차·고정 구조와 다른 목차가 하나 더 생긴다(시범 실패 원고의 마지막 빈 H2 "질문의 조건과 검색 의도 정리"가
 * 이 [추천 목차]의 첫 줄이었다). 작성에 필요한 의도와 근거·주의만 남긴다.
 */
const GOAL_KEEP_SECTIONS = new Set(["반드시 포함할 근거", "검토 주의"]);

export function clinicGoalText(goal: string): string {
  const kept: string[] = [];
  let keep = true;
  for (const line of goal.split("\n")) {
    const section = /^\[([^\]]+)\]/.exec(line.trim());
    if (section) {
      keep = GOAL_KEEP_SECTIONS.has(section[1].trim());
      if (!keep) continue;
    }
    if (keep) kept.push(line);
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function cleanGoal(goal: string, competitorNames: readonly string[]): string {
  let text = stripPrice(clinicGoalText(goal));
  for (const name of competitorNames) {
    if (name.trim().length >= 2) text = text.split(name).join("다른 병원");
  }
  return text.trim() || "진단에서 부족한 질문에 답하는 글";
}

export function createCostLedger(file: string): (state: CostState) => void {
  return (state) => {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, file);
  };
}

// ---------------------------------------------------------------------------
// 실행
// ---------------------------------------------------------------------------

class BatchStop extends Error {
  constructor(readonly reason: BatchHoldReason) {
    super(reason);
  }
}

const isPassed = isBatchItemJudged;

/** 달의 칸을 차지하는 글. 공개된 뒤 취소된 글도 칸을 차지하고, 공개 전에 교체된 글은 차지하지 않는다. */
function occupiesSlot(item: ContentItem): boolean {
  return item.status !== "cancelled" || Boolean(item.visible_at);
}

function fillsSlot(item: ContentItem): boolean {
  return isPassed(item) || (item.status === "cancelled" && Boolean(item.visible_at));
}

function usageCost(usage: ContentExecutionUsage | null): number {
  return usage?.cost_usd ?? 0;
}

function addUsage(base: ContentExecutionUsage | null, extra: ContentExecutionUsage): ContentExecutionUsage {
  if (!base) return extra;
  return {
    ...base,
    input_tokens: base.input_tokens + extra.input_tokens,
    output_tokens: base.output_tokens + extra.output_tokens,
    cost_usd: Number(((base.cost_usd ?? 0) + (extra.cost_usd ?? 0)).toFixed(6)),
  };
}

/**
 * 예산 계량기. 동시 생성에서도 한도를 넘지 않게 유료 호출마다 예약액을 잡고(reserve), 응답을 받으면 실제 비용으로
 * 바꾼다(settle). 쓴 돈 + 진행 중 예약액 합 + 새 예약액이 예산을 넘으면, 진행 중인 호출이 끝나기를 기다렸다가 다시 본다.
 * 진행 중인 것이 없는데도 넘으면 그때 멈춘다(budget_cap). 비용 파일의 in_flight_usd 는 진행 중 예약액의 합이다.
 */
class Meter {
  spent = 0;
  private readonly held = new Map<number, number>();
  private nextToken = 0;
  private waiters: Array<() => void> = [];
  private aborted: unknown = null;

  constructor(
    private readonly budget: number,
    private readonly sink: (state: CostState) => void,
  ) {
    this.sink({ cost_usd: 0, in_flight_usd: 0, finished: false });
  }

  private heldTotal(): number {
    let total = 0;
    for (const usd of this.held.values()) total += usd;
    return total;
  }

  private write(finished = false): void {
    this.sink({ cost_usd: round(this.spent), in_flight_usd: round(this.heldTotal()), finished });
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
  }

  /** 유료 호출 직전에 부른다. 돌려받은 표는 호출이 끝나면 반드시 settle 한다. */
  async reserve(usd: number): Promise<number> {
    for (;;) {
      if (this.aborted) throw this.aborted;
      const held = this.heldTotal();
      if (this.spent + held + usd <= this.budget) {
        const token = this.nextToken++;
        this.held.set(token, usd);
        this.write();
        return token;
      }
      if (held === 0) throw new BatchStop("budget_cap");
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  /** 예약을 실제 비용으로 바꾼다. 응답을 못 받아 모르면 0(실제 청구는 일꾼이 비정상 종료 시 예약액으로 잡는다). */
  settle(token: number, usd: number): void {
    this.held.delete(token);
    this.spent += usd;
    this.write();
    this.wake();
  }

  /** 다른 작업이 멈춘 이유. 이후 예약은 이 오류로 끝난다(진행 중 호출은 마저 끝난다). */
  abort(error: unknown): void {
    if (!this.aborted) this.aborted = error;
    this.wake();
  }

  finish(): void {
    this.sink({ cost_usd: round(this.spent), in_flight_usd: 0, finished: true });
  }
}

function round(value: number): number {
  return Number(value.toFixed(6));
}

interface RunContext {
  brand: string;
  client: Anthropic;
  store: BatchStore;
  actorId: string;
  inputs: BatchInputs;
  knowledge: ContentKnowledgePacket;
  promptMeta: Map<string, PromptMetaRow>;
  meter: Meter;
  model: string;
  relatedLinks: NonNullable<MonthlyBatchDeps["relatedLinks"]>;
  now: () => Date;
  draftReserve: number;
  planReserve: number;
  judgeReserve: number;
  judgeFailures: number;
}

function planContextFor(
  ctx: Pick<RunContext, "inputs" | "promptMeta">,
  targetAxis: string,
  targets: readonly ContentTargetView[],
): ContentPlanContext | null {
  const context = assemblePlanContext({
    item: { target_axis: targetAxis },
    targets,
    promptMeta: ctx.promptMeta,
    axes: ctx.inputs.axes,
    evidence: {
      factbookConfirmed: ctx.inputs.factbookConfirmed,
      relevantFactCount: ctx.inputs.relevantFactCount,
    },
  });
  if (!context?.plan) return context;
  return {
    ...context,
    plan: { ...context.plan, productPolicy: clinicProductPolicy(context.plan.productPolicy) },
  };
}

/** 판정 1회 재시도. 그래도 안 되면 null(판정 못 함). 통과로 치지 않는다. */
async function judge(
  ctx: Pick<RunContext, "client" | "inputs" | "knowledge" | "meter" | "judgeReserve">,
  item: ContentItem,
  planContext: ContentPlanContext | null,
  draft: GeneratedContentDraft,
  closingBlock: string,
  imagePrompts: readonly ClinicImagePrompt[],
): Promise<ClinicContentQaResult | null> {
  for (let attempt = 0; attempt < JUDGE_ATTEMPTS; attempt += 1) {
    const token = await ctx.meter.reserve(ctx.judgeReserve);
    let cost = 0;
    try {
      const qa = await runClinicContentQa(
        {
          markdown: draft.body_markdown,
          // 고객이 읽는 나머지 전부. 마무리 블록은 비중 계산에 넣지 않으려고 본문과 분리한다.
          auxiliaryText: `${draft.title}\n${draft.summary}\n${closingBlock}`,
          // 캡션만 판정한다. 영문 스타일 지시는 고정 문구라 판정 대상이 아니고, 섞어 넣으면 판정기가
          // 본문에 나온 문장으로 보고 56-2-15 로 잡는다(시범 2026-11-07).
          imagePromptTexts: imagePrompts.map((entry) => `이미지 캡션: ${entry.caption}`),
          brandTerms: ctx.knowledge.brandTerms,
          restrictions: ctx.knowledge.restrictions,
          policy: planContext?.plan?.productPolicy ?? null,
          questionTexts: (planContext?.questions ?? []).map((question) => question.text),
          allowedExternalUrls: ctx.knowledge.allowedExternalUrls,
          factReferenceText: ctx.knowledge.factReferenceText,
          contentLength: item.length,
          requiredBrandNames: [ctx.knowledge.brandName],
          forbiddenCompetitorNames: ctx.inputs.competitorNames,
        },
        ctx.client,
        {
          confirmedFacts: ctx.inputs.confirmedFacts,
          timeoutMs: JUDGE_TIMEOUT_MS,
          advisoryClauses: BATCH_ADVISORY_CLAUSES,
        },
      );
      cost = qa.medical_cost_usd;
      assertMedicalJudged(qa);
      return qa;
    } catch (error) {
      if (!(error instanceof MedicalJudgeError)) throw error;
      cost = error.costUsd;
      console.error(`[content-batch] 판정 실패(${attempt + 1}/${JUDGE_ATTEMPTS}): ${error.reason}`);
    } finally {
      ctx.meter.settle(token, cost);
    }
  }
  return null;
}

/**
 * 사람이 없으므로 검수 경고로 넘기던 항목도 여기서는 실패다.
 * 이미지 자리 수 미달은 반대로 경고로 내린다(고객이 이미지를 더 넣으면 된다. 판정 전 점검과 같은 기준).
 */
function withBatchGates(
  qa: ClinicContentQaResult,
  draft: GeneratedContentDraft,
  imagePrompts: readonly ClinicImagePrompt[],
): ClinicContentQaResult {
  const softened = qa.hard_failures.filter((issue) => STRUCTURE_WARNING_CODES.has(issue.code));
  const hard = qa.hard_failures.filter((issue) => !STRUCTURE_WARNING_CODES.has(issue.code));
  const extra: ContentQaIssue[] = [
    ...qa.warnings.filter((issue) => issue.code === "unverified_brand_number"),
    ...imageIssues(imagePrompts),
  ];
  if (isBlockedTopic(draft.title)) {
    extra.push({
      code: "blocked_title",
      message: `제목 "${draft.title}"은(는) 쓸 수 없는 주제입니다. 비교·순위·후기·할인 표현 없이 질문에 답하는 제목으로 바꾸세요.`,
    });
  }
  return { ...qa, hard_failures: [...hard, ...extra], warnings: [...qa.warnings, ...softened] };
}

/** 판정의 review 발견을 원장 확인 표시로. 같은 호·문장은 한 번만. */
export function reviewNotesOf(qa: Pick<ClinicContentQaResult, "medical_findings">): ClinicReviewNote[] {
  const seen = new Set<string>();
  const notes: ClinicReviewNote[] = [];
  for (const finding of qa.medical_findings) {
    if (finding.severity !== "review") continue;
    const key = `${finding.clause}\u0000${finding.sentence}`;
    if (seen.has(key)) continue;
    seen.add(key);
    notes.push({ clause: finding.clause, sentence: finding.sentence, reason: finding.reason });
  }
  return notes;
}

/** review 문장만 고치게 하는 지시. 나머지 글은 그대로 둔다. */
export function reviewFixInstructions(notes: readonly ClinicReviewNote[]): string {
  return [
    "의료광고 판정에서 아래 문장이 '확인 필요'로 표시됐습니다. 이 문장들만 뜻이 단정·비교·과장으로 읽히지 않게 중립적으로 고치거나 지우세요.",
    "제목·유형·목차 구조·나머지 문장은 그대로 유지하세요. 주의사항·부작용 안내 문장은 지우지 마세요.",
    ...notes.map((note, index) => `${index + 1}. (${note.clause}) "${note.sentence}" — ${note.reason}`),
  ].join("\n");
}

/**
 * block 이 남아 다시 쓸 때의 지시. 같은 판정에서 나온 review 문장도 reviewFixInstructions 형식으로 함께 넘겨
 * 한 번에 고치게 한다(review 가 없으면 예전과 같은 문자열).
 */
export function blockFixFeedback(guidance: string, qa: ClinicContentQaResult): string {
  const base = `${guidance}\n\n${qaFixInstructions(qa)}`;
  const notes = reviewNotesOf(qa);
  return notes.length > 0 ? `${base}\n\n${reviewFixInstructions(notes)}` : base;
}

/** 원고 1회 시도 기록. 실패 run 에 남겨 원인을 나중에 볼 수 있게 한다. */
export interface DraftAttemptRecord {
  attempt: number;
  /** review 문장만 고친 시도. 실패해도 글은 앞 원고로 통과한다. */
  kind?: "review_fix";
  /** 판정을 통과한 원고에 남은 review(원장 확인) 수. */
  review_notes?: number;
  max_tokens: number;
  stop_reason: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  body_chars: number | null;
  /** 판정 전 무과금 점검에서 걸린 것. 있으면 판정하지 않았다. */
  precheck: PrecheckIssue[];
  /** 판정 전 점검의 경고(실패 아님). 예: 이미지 자리가 목표보다 적다. */
  precheck_warnings?: PrecheckIssue[];
  /** 판정까지 거친 뒤 남은 하드 실패. */
  hard_failures: ContentQaIssue[];
  error?: string;
  /** GeneratedContentSafetyError 의 사유(raw_html·mdx_expression·markdown_image·reference_link·unapproved_link 등). */
  safety_reason?: string;
}

interface PassedCandidate {
  draft: GeneratedContentDraft;
  imagePrompts: ClinicImagePrompt[];
  qa: ClinicContentQaResult;
  notes: ClinicReviewNote[];
}

interface ItemResult {
  outcome: "passed" | "failed";
  attempts: DraftAttemptRecord[];
}

const SAFETY_FEEDBACK: Record<string, string> = {
  raw_html: "HTML 태그(<br>, <div> 등)를 썼습니다. 마크다운만 쓰세요",
  mdx_module: "import·export 문장을 썼습니다. 본문 글만 쓰세요",
  mdx_expression: "중괄호 { } 를 썼습니다. 중괄호 없이 쓰세요",
  markdown_image: "마크다운 이미지 문법을 썼습니다. 이미지는 〔이미지: 캡션〕 자리 표시로만 쓰세요",
  reference_link: "참조형 링크([글][1])를 썼습니다. 링크를 넣지 마세요",
  unapproved_link: "허용되지 않은 외부 링크·기사 주소를 넣었습니다. 본문에 링크나 URL 을 넣지 마세요",
};

/** 형식 검사 사유를 작성 모델이 고칠 수 있는 지시로. 모르는 사유는 오류 메시지 그대로. */
export function safetyFeedback(error: Error): string {
  const reason = error instanceof GeneratedContentSafetyError ? error.reason : "";
  return SAFETY_FEEDBACK[reason] ?? error.message;
}

/** 잘린 원고를 다시 쓸 때 출력 한도를 늘리는 배수. 분량별 기본값(medium 6,500)의 1.5배까지만. */
const TRUNCATION_TOKEN_FACTOR = 1.5;

async function generateItem(ctx: RunContext, row: ContentItem): Promise<ItemResult> {
  const { brand, store, actorId, knowledge, meter } = ctx;
  const attempts: DraftAttemptRecord[] = [];
  // 통과 표시 없이 본문이 있으면(저장 직후 고쳐졌거나 판이 어긋남) 판정받지 않은 글이다. 처음부터 쓴다.
  // 저장본에는 마무리 블록이 붙어 있어 그대로 고치면 블록이 겹친다.
  const item: ContentItem = { ...row, body_markdown: "" };
  const targets = await store.targetsOf(brand, item.id);
  const planContext = planContextFor(ctx, item.target_axis, targets);
  if (planContext?.plan?.generationReadiness === "blocked") {
    console.error(`[content-batch] 계획 blocked: ${item.id}`);
    return { outcome: "failed", attempts };
  }
  const targetAxisLabel = planContext?.axis?.label;

  let plan: ContentPlanV2 | null = null;
  let usage: ContentExecutionUsage | null = null;
  if (planContext?.plan) {
    const token = await meter.reserve(ctx.planReserve);
    let cost = 0;
    try {
      const planned = await generateContentPlan({
        item,
        knowledge,
        planContext,
        client: ctx.client,
        deadline: Date.now() + CALL_DEADLINE_MS,
        promptProfile: "clinic",
      });
      plan = planned.plan;
      if (planned.usage) {
        cost = usageCost(planned.usage);
        usage = planned.usage;
      }
    } catch (error) {
      cost = usageCost(usageOfError(error));
      throw error;
    } finally {
      meter.settle(token, cost);
    }
  }

  const guidance = clinicGuidance(knowledge.brandName);
  const runId = await store.beginRun({
    brand,
    item,
    actorId,
    model: ctx.model,
    promptHash: sha256(
      buildContentGenerationPrompt(item, knowledge, guidance, targetAxisLabel, planContext, plan),
    ),
    knowledgeHash: knowledge.hash,
  });

  const defaultMaxTokens = contentDraftMaxTokens(item.length);
  let maxTokens = defaultMaxTokens;

  /**
   * review 문장만 겨냥한 고쳐 쓰기 1회. 새 원고가 block 없이 통과하고 review 가 늘지 않았을 때만 바꾼다.
   * 어떤 이유로든(잘림·형식·판정 실패·예산) 안 되면 앞 원고를 그대로 쓴다. 이미 block 없이 통과한 글이다.
   */
  const reviewFix = async (base: PassedCandidate, closingBlock: string): Promise<PassedCandidate> => {
    const record: DraftAttemptRecord = {
      attempt: attempts.length,
      kind: "review_fix",
      max_tokens: maxTokens,
      stop_reason: null,
      input_tokens: null,
      output_tokens: null,
      body_chars: null,
      precheck: [],
      hard_failures: [],
    };
    attempts.push(record);
    let draft: GeneratedContentDraft;
    try {
      const token = await meter.reserve(ctx.draftReserve * (maxTokens / defaultMaxTokens));
      let cost = 0;
      try {
        const generated = await generateContentDraft({
          item: { ...item, title: base.draft.title, summary: base.draft.summary, body_markdown: base.draft.body_markdown },
          knowledge,
          feedback: `${guidance}\n\n${reviewFixInstructions(base.notes)}`,
          targetAxisLabel,
          planContext,
          plan,
          client: ctx.client,
          deadline: Date.now() + CALL_DEADLINE_MS,
          maxTokens,
          promptProfile: "clinic",
        });
        draft = generated.draft;
        record.stop_reason = generated.stopReason;
        record.input_tokens = generated.usage.input_tokens;
        record.output_tokens = generated.usage.output_tokens;
        cost = usageCost(generated.usage);
        usage = addUsage(usage, generated.usage);
      } catch (error) {
        const spent = usageOfError(error);
        if (spent) {
          cost = usageCost(spent);
          usage = addUsage(usage, spent);
        }
        throw error;
      } finally {
        meter.settle(token, cost);
      }
      const pre = precheckDraft({ draft, length: item.length, stopReason: record.stop_reason });
      record.body_chars = pre.bodyChars;
      if (pre.issues.length > 0) {
        record.precheck = pre.issues;
        return base;
      }
      const imagePrompts = buildClinicImagePrompts(draft.body_markdown);
      const judged = await judge(ctx, item, planContext, draft, closingBlock, imagePrompts);
      if (!judged) {
        record.error = "medical_judge_failed";
        return base;
      }
      const qa = withBatchGates(judged, draft, imagePrompts);
      if (qa.hard_failures.length > 0) {
        record.hard_failures = qa.hard_failures;
        return base;
      }
      const notes = reviewNotesOf(qa);
      record.review_notes = notes.length;
      return notes.length <= base.notes.length ? { draft, imagePrompts, qa, notes } : base;
    } catch (error) {
      record.error = error instanceof Error ? error.name : "unknown";
      if (error instanceof GeneratedContentSafetyError) record.safety_reason = error.reason;
      console.error(`[content-batch] ${item.id} review 고쳐 쓰기 실패, 앞 원고로 통과: ${record.error}`);
      return base;
    } finally {
      logAttempt(item.id, record);
    }
  };

  try {
    let current = item;
    let feedback = guidance;
    for (let attempt = 0; attempt <= MAX_AUTO_FIXES; attempt += 1) {
      const record: DraftAttemptRecord = {
        attempt,
        max_tokens: maxTokens,
        stop_reason: null,
        input_tokens: null,
        output_tokens: null,
        body_chars: null,
        precheck: [],
        hard_failures: [],
      };
      attempts.push(record);
      const token = await meter.reserve(ctx.draftReserve * (maxTokens / defaultMaxTokens));
      let cost = 0;
      let draft: GeneratedContentDraft;
      try {
        const generated = await generateContentDraft({
          item: current,
          knowledge,
          feedback,
          targetAxisLabel,
          planContext,
          plan,
          client: ctx.client,
          deadline: Date.now() + CALL_DEADLINE_MS,
          maxTokens,
          promptProfile: "clinic",
        });
        draft = generated.draft;
        record.stop_reason = generated.stopReason;
        record.input_tokens = generated.usage.input_tokens;
        record.output_tokens = generated.usage.output_tokens;
        cost = usageCost(generated.usage);
        usage = addUsage(usage, generated.usage);
      } catch (error) {
        const spent = usageOfError(error);
        record.stop_reason = stopReasonOfError(error);
        record.error = error instanceof Error ? error.name : "unknown";
        if (error instanceof GeneratedContentSafetyError) record.safety_reason = error.reason;
        if (spent) {
          record.input_tokens = spent.input_tokens;
          record.output_tokens = spent.output_tokens;
          cost = usageCost(spent);
          usage = addUsage(usage, spent);
        }
        if (error instanceof ContentGenerationOutputError || error instanceof GeneratedContentSafetyError) {
          const truncated = record.stop_reason === "max_tokens";
          if (truncated) maxTokens = Math.round(defaultMaxTokens * TRUNCATION_TOKEN_FACTOR);
          logAttempt(item.id, record);
          current = item;
          feedback = truncated
            ? `${guidance}\n\n이전 응답이 출력 한도에서 잘렸습니다. 문장을 짧게 쓰고 같은 구조로 끝까지 완성하세요.`
            : `${guidance}\n\n이전 응답이 형식 검사를 통과하지 못했습니다(${safetyFeedback(error)}). 규칙에 맞게 다시 작성하세요.`;
          continue;
        }
        throw error;
      } finally {
        meter.settle(token, cost);
      }

      // 판정(유료) 전에 원고 모양부터 본다. 짧게 끝났거나 빈 제목으로 끝난 원고는 판정하지 않고 다시 쓴다.
      const pre = precheckDraft({ draft, length: item.length, stopReason: record.stop_reason });
      record.body_chars = pre.bodyChars;
      if (pre.warnings.length > 0) record.precheck_warnings = pre.warnings;
      if (pre.issues.length > 0) {
        record.precheck = pre.issues;
        logAttempt(item.id, record);
        if (record.stop_reason === "max_tokens") {
          maxTokens = Math.round(defaultMaxTokens * TRUNCATION_TOKEN_FACTOR);
        }
        const fixes = pre.issues.map((issue, index) => `${index + 1}. ${issue.message}`).join("\n");
        if (pre.rewrite) {
          current = item;
          feedback = `${guidance}\n\n이전 원고가 완성되지 않아 다시 씁니다. 다음을 지키세요.\n${fixes}`;
        } else {
          current = { ...item, title: draft.title, summary: draft.summary, body_markdown: draft.body_markdown };
          feedback = `${guidance}\n\n원고 형식에서 다음이 빠졌습니다. 지적된 부분만 고치세요.\n${fixes}`;
        }
        continue;
      }

      // 고객이 읽는 최종 글을 판정한다. 마무리 블록·이미지 프롬프트는 저장본과 같은 것이다.
      const relatedItems = await ctx.relatedLinks({
        brand,
        excludeItemId: item.id,
        targetAxis: item.target_axis || undefined,
      });
      const closingBlock = buildClosingBlock({
        brandName: knowledge.brandName,
        officialUrl: knowledge.officialUrl,
        productPolicy: planContext?.plan?.productPolicy ?? null,
        relatedItems,
        generatedAt: ctx.now(),
      });
      const imagePrompts = buildClinicImagePrompts(draft.body_markdown);
      const judged = await judge(ctx, item, planContext, draft, closingBlock, imagePrompts);
      if (!judged) {
        ctx.judgeFailures += 1;
        record.error = "medical_judge_failed";
        await store.failRun(brand, runId, "medical_judge_failed", failureDetails("medical_judge_failed", attempts, usage));
        if (ctx.judgeFailures >= JUDGE_OUTAGE_ITEMS) throw new BatchStop("medical_judge_unavailable");
        return { outcome: "failed", attempts };
      }
      ctx.judgeFailures = 0;

      const qa = withBatchGates(judged, draft, imagePrompts);
      if (qa.hard_failures.length === 0) {
        let chosen: PassedCandidate = { draft, imagePrompts, qa, notes: reviewNotesOf(qa) };
        record.review_notes = chosen.notes.length;
        if (chosen.notes.length > 0 && MAX_REVIEW_FIXES > 0) {
          chosen = await reviewFix(chosen, closingBlock);
        }
        const finalDraft = {
          ...chosen.draft,
          body_markdown: appendClosingBlock(chosen.draft.body_markdown, closingBlock),
        };
        await store.savePassed({
          brand,
          actorId,
          item,
          runId,
          draft: finalDraft,
          usage: usage!,
          outputHash: sha256(JSON.stringify(finalDraft)),
          imagePrompts: chosen.imagePrompts,
          plan,
          qa: chosen.qa,
          reviewNotes: chosen.notes,
          attempts,
        });
        return { outcome: "passed", attempts };
      }
      record.hard_failures = qa.hard_failures;
      logAttempt(item.id, record);
      current = {
        ...item,
        title: draft.title,
        summary: draft.summary,
        body_markdown: draft.body_markdown,
      };
      feedback = blockFixFeedback(guidance, qa);
    }
    await store.failRun(brand, runId, "content_qa_failed", failureDetails("content_qa_failed", attempts, usage));
    return { outcome: "failed", attempts };
  } catch (error) {
    if (!(error instanceof BatchStop && error.reason === "medical_judge_unavailable")) {
      await store
        .failRun(brand, runId, "content_generation_failed", failureDetails("content_generation_failed", attempts, usage))
        .catch(() => undefined);
    }
    throw error;
  }
}

const MAX_RECORDED_ISSUES = 30;
const MAX_ISSUE_MESSAGE = 500;

function trimIssues<T extends { code: string; message: string }>(issues: readonly T[]): T[] {
  return issues.slice(0, MAX_RECORDED_ISSUES).map((issue) => ({ ...issue, message: issue.message.slice(0, MAX_ISSUE_MESSAGE) }));
}

export function lastFailures(attempts: readonly DraftAttemptRecord[]): Array<{ code: string; message: string }> {
  const last = attempts.at(-1);
  if (!last) return [];
  return [...last.precheck, ...last.hard_failures].map(({ code, message }) => ({ code, message }));
}

function failureDetails(
  errorCode: string,
  attempts: readonly DraftAttemptRecord[],
  usage: ContentExecutionUsage | null,
): RunFailureDetails {
  return {
    diagnostics: {
      outcome: "failed",
      error_code: errorCode,
      attempts: attempts.map((record) => ({
        ...record,
        precheck: trimIssues(record.precheck),
        hard_failures: trimIssues(record.hard_failures),
      })),
      final_failures: trimIssues(lastFailures(attempts)),
    },
    usage,
  };
}

/**
 * 글 하나가 왜 떨어졌는지 비교용 키. 마지막 시도의 실패 코드이고, 의료광고 위반은 조항까지 붙인다
 * ("medical_violation" 만으로는 서로 다른 문제를 같은 것으로 본다).
 */
export function failureKeys(attempts: readonly DraftAttemptRecord[]): Set<string> {
  const keys = new Set<string>();
  for (const issue of lastFailures(attempts)) {
    const clause = issue.code === "medical_violation" ? /\((56-2-\d+)/.exec(issue.message)?.[1] : undefined;
    keys.add(clause ? `${issue.code}:${clause}` : issue.code);
  }
  return keys;
}

/** 최근 실패들(오래된 것부터)이 모두 공유하는 키. 없으면 null. */
export function repeatedFailure(recent: readonly Set<string>[], count = REPEATED_FAILURE_STOP): string | null {
  if (recent.length < count) return null;
  const window = recent.slice(-count);
  for (const key of window[0]) {
    if (window.every((keys) => keys.has(key))) return key;
  }
  return null;
}

function logAttempt(itemId: string, record: DraftAttemptRecord): void {
  const codes = [...record.precheck, ...record.hard_failures].map((issue) => issue.code);
  console.error(
    `[content-batch] ${itemId} 시도 ${record.attempt + 1}: stop=${record.stop_reason ?? "-"} ` +
      `출력 ${record.output_tokens ?? "-"}/${record.max_tokens}토큰 본문 ${record.body_chars ?? "-"}자 ` +
      `실패 ${codes.length ? codes.join(",") : "-"}`,
  );
}

function nextPicks(
  inputs: BatchInputs,
  otherMonths: readonly ContentItem[],
  batch: readonly ContentItem[],
) {
  const active = batch.filter(occupiesSlot);
  // 한쪽 후보가 모자라면 슬레이트가 다른 쪽으로 채우므로, 종류별 수가 아니라 전체 부족분이 기준이다.
  const needed = BATCH_SIZE - active.length;
  if (needed <= 0) return [];
  const strengthCount = Math.min(
    needed,
    Math.max(0, DEFAULT_STRENGTH_COUNT - active.filter((item) => item.content_kind === "strength").length),
  );
  const gapCount = needed - strengthCount;
  const tried = new Set(batch.map((item) => item.batch_slate_id));
  // 슬레이트는 기존 글을 제목 문자열로만 거른다. 생성된 글 제목은 주제 제목과 달라 같은 주제를 다시 내놓고,
  // 뒤에서 걸러지면 그 자리가 비어 content_shortfall 이 난다(시범 2026-11-08). 시도한 주제는 미리 뺀다.
  const untried = (recs: readonly TopicRecommendation[] | undefined) =>
    (recs ?? []).filter((rec) => !tried.has(rec.stableId));
  return selectMonthlySlate({
    recommendations: untried(inputs.recommendations),
    strengthCandidates: untried(inputs.strengthCandidates),
    scoreboard: inputs.scoreboard,
    // 이 달에 포기한 주제도 다시 고르지 않게 발행 이력처럼 넘긴다(selectMonthlySlate 는 cancelled 를 무시한다).
    existing: [
      ...otherMonths,
      ...batch.map((item) => ({ ...item, status: "drafting" as const })),
    ],
    factbookReady: inputs.factbookConfirmed,
    competitorNames: inputs.competitorNames,
    isBlockedTopic,
    gapCount,
    strengthCount,
    expandSubtopics: inputs.expandSubtopics,
  }).filter((pick) => !tried.has(pick.recommendation.stableId));
}

export async function runMonthlyBatch(
  brand: string,
  month: string,
  deps: MonthlyBatchDeps = {},
): Promise<MonthlyBatchResult> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
  if (!MONTH_RE.test(month)) throw new Error(`invalid month: ${month}`);

  const store = deps.store ?? supabaseBatchStore();
  const meter = new Meter(deps.budgetUsd ?? BATCH_ESTIMATE_USD, deps.costSink ?? (() => undefined));
  const createdIds: string[] = [];
  let batch: ContentItem[] = [];

  const finish = async (holdReason: BatchHoldReason | null, visible: boolean): Promise<MonthlyBatchResult> => {
    await store.setHold(brand, holdReason);
    const created = new Set(createdIds);
    const rows = await store.listItems(brand);
    const monthRows = rows.filter((item) => item.batch_month === month);
    return {
      created: monthRows.filter((item) => created.has(item.id) && item.status !== "cancelled").map((item) => item.id),
      itemIds: monthRows.filter(isPassed).map((item) => item.id),
      replaced: monthRows.filter((item) => !occupiesSlot(item)).length,
      shortfall: Math.max(0, BATCH_SIZE - monthRows.filter(fillsSlot).length),
      costUsd: round(meter.spent),
      visible,
      holdReason,
    };
  };

  try {
    const items = await store.listItems(brand);
    batch = items.filter((item) => item.batch_month === month);
    const occupying = () => batch.filter(occupiesSlot);
    const isDone = (item: ContentItem) => fillsSlot(item) && item.status !== "drafting";
    // 재시도·메일 재전송. 돈도 공개 작업도 남지 않았다.
    if (occupying().length >= BATCH_SIZE && occupying().every(isDone)) {
      return await finish(null, true);
    }

    const model = contentGenerationModel();
    const draftReserve = computeCost(model, RESERVE_INPUT_TOKENS, contentDraftMaxTokens(ARTICLE_LENGTH));
    const planReserve = computeCost(model, RESERVE_INPUT_TOKENS, PLAN_MAX_TOKENS);
    const judgeReserve = computeCost(medicalJudgeModel(), RESERVE_INPUT_TOKENS, JUDGE_RESERVE_OUTPUT_TOKENS);
    // 단가를 모르면 예산을 지킬 수 없다. 돈을 쓰기 전에 멈춘다.
    if (draftReserve === null || planReserve === null || judgeReserve === null) {
      return await finish("unpriced_model", false);
    }

    // 다른 달의 글 중 공개되지 못한 것은 발행 이력이 아니다. 그 주제는 다시 써도 된다.
    const otherMonths = items.filter(
      (item) => item.batch_month !== month && (!item.batch_month || item.visible_at),
    );
    const loaded = await (deps.loadInputs ?? loadBatchInputs)(brand, otherMonths);
    if (!loaded) return await finish("no_diagnosis", false);
    const inputs = withoutAssurance(loaded);
    if (!inputs.factbookConfirmed) return await finish("factbook_unconfirmed", false);

    const ctx: RunContext = {
      brand,
      client: deps.client ?? new Anthropic({ timeout: 60_000, maxRetries: 1 }),
      store,
      actorId: deps.actorId ?? (await resolveBatchActorId()),
      inputs,
      knowledge: clinicSafeKnowledge(withoutCompetitors(inputs.knowledge)),
      promptMeta: sanitizePromptMeta(inputs.byPrompt, inputs.competitorNames),
      meter,
      model,
      relatedLinks: deps.relatedLinks ?? pickRelatedContentLinks,
      now: deps.now ?? (() => new Date()),
      draftReserve,
      planReserve: planReserve * 2, // 계획은 검증 실패 시 한 번 더 부른다
      judgeReserve,
      judgeFailures: 0,
    };

    const fill = async (): Promise<void> => {
      for (const pick of nextPicks(inputs, otherMonths, batch)) {
        const rec = pick.recommendation;
        const targets = rec.targetPrompts.slice(0, 10);
        const planned = planContextFor(
          ctx,
          rec.targetAxis,
          targets.map((target) => ({ ...target, source: "auto" as const })),
        );
        const selected = planned?.plan?.selectedType ?? "guide";
        const { item, created } = await store.createBatchItem(brand, ctx.actorId, {
          title: rec.title.slice(0, 200),
          topic: rec.primaryQuestion.slice(0, 500),
          content_type: selected === "comparison" ? "guide" : selected,
          length: ARTICLE_LENGTH,
          goal: cleanGoal(rec.goal, inputs.competitorNames).slice(0, 2_000),
          target_axis: rec.targetAxis,
          content_kind: pick.kind,
          rationale: pick.rationale,
          batch_month: month,
          batch_slate_id: rec.stableId,
        });
        batch.push(item);
        if (created) {
          createdIds.push(item.id);
          await store.attachTargets(brand, item.id, targets);
        }
      }
    };

    await fill();
    // 고칠 수 없이 모자라면 돈을 쓰지 않는다.
    if (occupying().length < BATCH_SIZE) return await finish("content_shortfall", false);

    let replacedCount = batch.filter((item) => !occupiesSlot(item)).length;
    const concurrency = batchConcurrency(deps.concurrency);
    const recentFailures: Set<string>[] = [];
    const refresh = async () => {
      batch = (await store.listItems(brand)).filter((item) => item.batch_month === month);
    };
    // 결과 반영(취소·재조회·주제 보충)은 한 번에 하나씩. 동시에 fill 하면 같은 주제를 두 번 고른다.
    let tail: Promise<unknown> = Promise.resolve();
    const serial = <T>(work: () => Promise<T>): Promise<T> => {
      const run = tail.then(work);
      tail = run.catch(() => undefined);
      return run;
    };
    const settleItem = (pending: ContentItem, result: ItemResult) =>
      serial(async () => {
        if (result.outcome === "passed") {
          recentFailures.length = 0;
          await refresh();
          return;
        }
        // 판정기 장애는 글 탓이 아니라 따로 센다(JUDGE_OUTAGE_ITEMS).
        if (result.attempts.at(-1)?.error !== "medical_judge_failed") {
          recentFailures.push(result.attempts.length > 0 ? failureKeys(result.attempts) : new Set(["plan_blocked"]));
        }
        const repeated = repeatedFailure(recentFailures);
        await store.cancelItem(brand, ctx.actorId, pending);
        replacedCount += 1;
        await refresh();
        if (repeated) {
          console.error(`[content-batch] 같은 실패 ${REPEATED_FAILURE_STOP}편 연속(${repeated})으로 중단`);
          throw new BatchStop(`repeated_qa_failure:${repeated}`);
        }
        if (replacedCount <= MAX_REPLACEMENTS) await fill();
      });

    // 글 여러 편을 동시에 만든다. 예산은 Meter 가 예약으로 지키고, 한 작업이 멈추면 나머지는 새 호출을 하지 않는다.
    const inProgress = new Set<string>();
    let stopError: unknown = null;
    let idle: Array<() => void> = [];
    const wakeIdle = () => {
      const waiting = idle;
      idle = [];
      for (const wake of waiting) wake();
    };
    const worker = async (): Promise<void> => {
      while (!stopError) {
        const pending = batch.find(
          (item) => item.status !== "cancelled" && !isPassed(item) && !inProgress.has(item.id),
        );
        if (!pending) {
          if (inProgress.size === 0) return;
          // 다른 글이 실패하면 대체 주제가 생긴다. 끝나기를 기다렸다가 다시 본다.
          await new Promise<void>((resolve) => idle.push(resolve));
          continue;
        }
        inProgress.add(pending.id);
        try {
          await settleItem(pending, await generateItem(ctx, pending));
        } catch (error) {
          if (!stopError) stopError = error;
          meter.abort(error);
        } finally {
          inProgress.delete(pending.id);
          wakeIdle();
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (stopError) throw stopError;

    if (batch.filter(fillsSlot).length < BATCH_SIZE) return await finish("content_shortfall", false);

    const autopublish = deps.autopublish ?? process.env.CLINIC_CONTENT_AUTOPUBLISH === "1";
    if (!autopublish) return await finish("awaiting_medical_eval", false);
    if (batch.some((item) => isPassed(item) && item.status === "drafting")) {
      await store.reveal(brand, month);
    }
    return await finish(null, true);
  } catch (error) {
    if (error instanceof BatchStop) return await finish(error.reason, false);
    if (
      error instanceof ContentGenerationProviderError ||
      error instanceof ContentGenerationTimeBudgetError
    ) {
      console.error(`[content-batch] 공급자 오류로 중단: ${error.code}`);
    }
    throw error;
  } finally {
    meter.finish();
  }
}

// ---------------------------------------------------------------------------
// 실제 저장소·입력
// ---------------------------------------------------------------------------

async function resolveBatchActorId(): Promise<string> {
  const fromEnv = process.env.CONTENT_BATCH_ACTOR_ID?.trim();
  if (fromEnv) return z.string().uuid().parse(fromEnv);
  // content_items.created_by 는 accounts FK 다. 가장 먼저 만든 운영자 계정으로 기록한다.
  const { data, error } = await getServiceClient()
    .from("accounts")
    .select("id")
    .eq("is_admin", true)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error || !data) throw new Error("운영자 계정을 찾지 못했습니다 (CONTENT_BATCH_ACTOR_ID 지정 필요)");
  return (data as { id: string }).id;
}

export function supabaseBatchStore(): BatchStore {
  return {
    async listItems(brand) {
      const result = await listContentItems(brand);
      if (!result.availability) throw new ContentStorageUnavailableError();
      return result.items;
    },
    createBatchItem: (brand, actorId, input) => createBatchContentItem(brand, actorId, input),
    async attachTargets(brand, itemId, targets) {
      if (targets.length === 0) return;
      try {
        await attachContentTargets(brand, itemId, targets, "auto");
      } catch (error) {
        // 귀속 링크만 빠지고 글은 주제만으로 쓴다.
        console.error("[content-batch] 타겟 저장 실패", error instanceof Error ? error.message : error);
      }
    },
    async targetsOf(brand, itemId) {
      return (await listContentTargetsByItem(brand, [itemId])).get(itemId) ?? [];
    },
    async beginRun({ brand, item, actorId, model, promptHash, knowledgeHash }) {
      await closeRunningGenerationRuns(brand, item.id);
      return beginContentGenerationRun({
        brand,
        itemId: item.id,
        requestVersion: item.version,
        actorId,
        operation: item.body_markdown.trim() ? "revise" : "generate",
        model,
        promptVersion: CONTENT_PROMPT_VERSION,
        promptHash,
        knowledgeHash,
      });
    },
    async failRun(brand, runId, errorCode, details) {
      await failContentGenerationRun({
        brand,
        runId,
        errorCode,
        stale: false,
        diagnostics: details?.diagnostics,
        usage: details?.usage,
      });
    },
    async savePassed({ brand, actorId, item, runId, draft, usage, outputHash, imagePrompts, plan, qa, reviewNotes }) {
      const saved = await completeBatchContentItem({
        brand,
        actorId,
        id: item.id,
        expectedVersion: item.version,
        runId,
        draft,
        imagePrompts,
        usage,
        outputHash,
      });
      // 원장 확인 표시는 새 컬럼 없이 성공 run 의 qa_json 에 둔다(고객 화면이 최신 성공 run 에서 읽는다).
      await recordContentGenerationArtifacts({ brand, runId, plan, qa: { ...qa, review_notes: reviewNotes } });
      return saved;
    },
    async cancelItem(brand, actorId, item) {
      await updateContentItem(brand, actorId, { id: item.id, version: item.version, status: "cancelled" });
    },
    reveal: (brand, month) => revealContentBatch(brand, month),
    async setHold(brand, reason) {
      const { error } = await getServiceClient()
        .from("brand_ops")
        .update({ content_hold_reason: reason })
        .eq("brand_slug", brand);
      if (error) throw new Error(`content_hold_reason 저장 실패: ${error.message}`);
    },
  };
}

// ---------------------------------------------------------------------------
// 다시 판정
// ---------------------------------------------------------------------------

export class BatchRejudgeError extends Error {
  constructor(
    readonly code: "not_batch_item" | "no_diagnosis" | "unpriced_model" | "medical_judge_unavailable",
    readonly costUsd = 0,
  ) {
    super(code);
    this.name = "BatchRejudgeError";
  }
}

export interface BatchRejudgeResult {
  passed: boolean;
  failures: ContentQaIssue[];
  costUsd: number;
  item: ContentItem;
}

const REJUDGE_BUDGET_USD = 1;

/**
 * 표시가 어긋난 월간 글을 글자 그대로 다시 판정한다. 일괄 생성과 같은 입력·같은 관문이다.
 * 통과하면 표시를 찍어 고객에게 다시 보인다(공개된 글일 때). 탈락하면 아무것도 바꾸지 않는다.
 * 이미 표시가 맞으면 돈을 쓰지 않는다.
 */
export async function rejudgeBatchItem(
  brand: string,
  id: string,
  expectedVersion: number,
  actorId: string,
  deps: { client?: Anthropic; loadInputs?: MonthlyBatchDeps["loadInputs"] } = {},
): Promise<BatchRejudgeResult> {
  const item = await getContentItem(brand, id);
  if (!item.batch_month || item.status === "cancelled") throw new BatchRejudgeError("not_batch_item");
  if (item.version !== expectedVersion) throw new ContentVersionConflictError();
  if (isBatchItemJudged(item)) return { passed: true, failures: [], costUsd: 0, item };

  const judgeReserve = computeCost(medicalJudgeModel(), RESERVE_INPUT_TOKENS, JUDGE_RESERVE_OUTPUT_TOKENS);
  if (judgeReserve === null) throw new BatchRejudgeError("unpriced_model");
  const { items } = await listContentItems(brand);
  const inputs = await (deps.loadInputs ?? loadBatchInputs)(brand, items.filter((row) => row.batch_month !== item.batch_month));
  if (!inputs) throw new BatchRejudgeError("no_diagnosis");

  const meter = new Meter(REJUDGE_BUDGET_USD, () => undefined);
  const ctx = {
    client: deps.client ?? new Anthropic({ timeout: 60_000, maxRetries: 1 }),
    inputs,
    knowledge: clinicSafeKnowledge(withoutCompetitors(inputs.knowledge)),
    meter,
    judgeReserve,
  };
  const targets = (await listContentTargetsByItem(brand, [item.id])).get(item.id) ?? [];
  const planContext = planContextFor(
    { inputs, promptMeta: sanitizePromptMeta(inputs.byPrompt, inputs.competitorNames) },
    item.target_axis,
    targets,
  );
  const { body, closing } = splitClosingBlock(item.body_markdown);
  const draft: GeneratedContentDraft = { title: item.title, summary: item.summary, body_markdown: body };
  const imagePrompts = (item.image_prompts ?? []) as ClinicImagePrompt[];
  const judged = await judge(ctx, item, planContext, draft, closing, imagePrompts);
  if (!judged) throw new BatchRejudgeError("medical_judge_unavailable", round(meter.spent));

  const { hard_failures: failures } = withBatchGates(judged, draft, imagePrompts);
  if (failures.length > 0) return { passed: false, failures, costUsd: round(meter.spent), item };
  const saved = await markBatchContentJudged(brand, actorId, item.id, item.version);
  return { passed: true, failures: [], costUsd: round(meter.spent), item: saved };
}

export async function loadBatchInputs(
  brand: string,
  existing: ContentItem[],
): Promise<BatchInputs | null> {
  const [config, brandData] = await Promise.all([loadBrandConfig(brand), loadBrandData(brand)]);
  if (!brandData) return null;
  const [knowledge, factbook, axes] = await Promise.all([
    loadContentKnowledge(brand),
    loadFactbook(brand),
    loadPlanAxes(brand),
  ]);
  const confirmed = factbook.availability && !factbookNeedsConfirmation(factbook.factbook);
  const payload = factbook.factbook.payload;
  const competitors = (config?.competitors ?? []).map((row) => ({
    name: row.name,
    keywords: row.keywords ?? [],
    domains: row.domains ?? [],
  }));
  const brandName = config?.brand_name || brand;
  const recommendations = await loadTopicRecommendations({
    brand,
    brandName,
    brandCategory: config?.product_category || "",
    brandUrl: config?.brand_url || "",
    brandKeywords: [config?.brand_name_en || "", ...(config?.brand_keywords ?? [])].filter(Boolean),
    competitors,
    brandData,
    contentItems: existing,
    maxResults: 200,
    allowComparisonTitles: false,
  });
  const scoreboard = buildAxisScoreboard(brandData.byPrompt, axes);
  return {
    knowledge,
    factbookConfirmed: confirmed,
    confirmedFacts: confirmed
      ? [...payload.naming, ...payload.products, ...payload.certifications, ...payload.claims, ...payload.notes]
      : [],
    relevantFactCount: payload.products.length + payload.certifications.length + payload.claims.length,
    byPrompt: brandData.byPrompt,
    scoreboard,
    recommendations,
    strengthCandidates: buildStrengthCandidates(brandData.byPrompt, scoreboard, {
      brandName,
      brandCategory: config?.product_category || "",
      citationSummary: brandData.citationSummary,
      existingContent: existing,
      knowledge: topicKnowledgeFromContentContext(knowledge.context),
      maxResults: 200,
      valueAxisLabels: Object.fromEntries(axes.map((axis) => [axis.id, axis.label])),
    }),
    competitorNames: competitors.flatMap((row) => [row.name, ...row.keywords]).filter((name) => name.trim().length >= 2),
    axes,
  };
}
