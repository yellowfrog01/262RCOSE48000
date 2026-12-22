import type { ContentItem } from "../content/contracts";
import {
  buildStrengthRecommendations,
  type BuildTopicRecommendationsInput,
  type TopicMeasure,
  type TopicRecommendation,
} from "../content/topic-opportunities";
import type { ByPrompt } from "@/types";
import {
  AXIS_MIN_OBSERVATIONS,
  type AxisScoreboard,
  type AxisScoreboardRow,
} from "../value-axes/report";

/**
 * 월간 주제 선정 — 진단 수치로 부족 글 5 + 강점 글 3 을 고른다(설계서 §8).
 * 순수 함수: DB 접근·LLM 호출 없음, 같은 입력은 항상 같은 결과.
 */

export interface SlateItem {
  recommendation: TopicRecommendation;
  kind: "gap" | "strength";
  /** 측정치가 들어간 한 줄 근거. 분모가 없으면 선정되지 않는다. */
  rationale: string;
}

export const DEFAULT_GAP_COUNT = 5;
export const DEFAULT_STRENGTH_COUNT = 3;
/** 부족 글 후보가 되는 최소 gap 점수(0~100). */
export const GAP_MIN_SCORE = 40;
/**
 * 강점 축의 최소 중립 추천률. 기존 열세 판정(weak)이 추천률 10% 미만이므로
 * 그 두 배를 '실제로 추천되는 축'의 문턱으로 쓴다(주력 지표 = neutralRecommend).
 */
export const STRENGTH_MIN_RECOMMEND_RATE = 0.2;
/** 강점 축에 필요한 관측 수 — 성적표 '측정 중' 기준과 같다. */
export const STRENGTH_MIN_OBSERVATIONS = AXIS_MIN_OBSERVATIONS;

/** 강점 질문의 최소 표본(유효 응답)과 추천률 — 질문 하나의 우연한 추천은 거른다. */
export const STRENGTH_QUESTION_MIN_RESPONSES = 4;
export const STRENGTH_QUESTION_MIN_RECOMMEND_RATE = 0.25;

/**
 * 같은 질문에서 파생하는 세부 주제. 비교형은 두지 않는다.
 * title 은 명사구(질문 핵심어 뒤에 붙인다), question 은 파생 질문 어미.
 */
export const SUBTOPIC_FACETS = [
  { id: "target", label: "대상자", title: "대상자 안내", question: "대상은 누구인가요" },
  { id: "timing", label: "시기", title: "시기 안내", question: "시기는 언제가 좋은가요" },
  { id: "prep", label: "준비 사항", title: "준비 사항 안내", question: "준비할 것은 무엇인가요" },
  { id: "cost", label: "비용 확인 방법", title: "비용 확인 방법", question: "비용은 어떻게 확인하나요" },
] as const;

const INTERROGATIVE = /^(얼마|어디|어떻|어떤|어느|무엇|뭐|누구|언제|왜|몇|어떨)/;
const ENDING =
  /(해줘|해주세요|알려줘|알려주세요|인가요|있나요|되나요|하나요|좋나요|나요|까요|어요|아요|예요|에요|세요|습니까|죠)$/;
const PARTICLE = /(은|는|이|가|을|를|도|의|에서|에|로|으로)$/;

/** 질문을 어미 없는 명사구 핵심어로 줄인다. 예) '임플란트 비용은 얼마인가요' -> '임플란트 비용'. */
export function questionCore(question: string): string {
  const words = question.replace(/[?？!.]+/g, " ").trim().split(/\s+/).filter(Boolean);
  const kept: string[] = [];
  for (const word of words) {
    if (INTERROGATIVE.test(word)) break;
    kept.push(word);
  }
  const source = kept;
  if (source.length === 0) return "";
  const last = source[source.length - 1];
  const head = source.slice(0, -1);
  const stripped = last.replace(ENDING, "");
  if (stripped !== last) {
    if (stripped) head.push(stripped);
  } else {
    head.push(last.length > 2 ? last.replace(PARTICLE, "") || last : last);
  }
  const core = head.join(" ").trim();
  return core;
}

export interface SelectMonthlySlateInput {
  recommendations: TopicRecommendation[];
  scoreboard: AxisScoreboard;
  existing: ContentItem[];
  factbookReady: boolean;
  gapCount?: number;
  strengthCount?: number;
  /** 제목·질문에 들어가면 안 되는 경쟁 병원명. */
  competitorNames?: string[];
  /** 의료광고 금지 주제(Task 11). true 면 후보에서 뺀다. */
  isBlockedTopic?: (title: string) => boolean;
  /**
   * 강점 후보 — buildStrengthCandidates 결과. 이미 추천되는 질문에서 만든다.
   * `recommendations`(부족 후보)에서는 강점을 뽑지 않는다.
   */
  strengthCandidates?: TopicRecommendation[];
  /** 질문이 소진되면 같은 질문의 세부 주제로 채운다(기본 true). */
  expandSubtopics?: boolean;
}

function norm(value: string): string {
  return value.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function measureOf(rec: TopicRecommendation): TopicMeasure | null {
  const m = rec.measure;
  return m && Number.isFinite(m.total) && m.total > 0 ? m : null;
}

/** 분모가 있는 측정치로 한 줄 근거를 만든다. 분모가 없으면 null. */
function gapRationale(m: TopicMeasure): string {
  const hits = Math.min(m.hits, m.total);
  switch (m.kind) {
    case "recommend":
      return `AI 답변 ${m.total}회 중 우리 병원 추천 ${hits}회`;
    case "mention":
      return `AI 답변 ${m.total}회 중 우리 병원 언급 ${hits}회`;
    case "h2h":
      return `직접 비교 ${m.total}회 중 우리 병원 우세 ${hits}회`;
    case "comp_surface":
      return `경쟁 병원이 언급된 ${m.total}회 중 우리 병원은 ${hits}회`;
    case "brand_positive":
      return `우리 병원 직접 질문 ${m.total}회 중 긍정 답변 ${hits}회`;
    case "insufficient":
      return `AI 답변 ${m.total}회 중 정보 부족이라 답한 횟수 ${hits}회`;
    case "citation":
      return `경쟁 병원 출처가 인용된 ${m.total}회 중 우리 병원 출처는 ${hits}회`;
    case "fanout":
      return `AI 추가 탐색 인용 관측 ${m.total}회 중 우리 병원 인용 ${hits}회`;
    case "visibility":
      return `유효 호출 ${m.total}회 기준 AI 가시성 ${m.percent ?? 0}%`;
  }
}

function strengthRationale(row: AxisScoreboardRow, rec: TopicRecommendation): string {
  const { count, denom } = row.neutralRecommend;
  const axis = `'${row.label}' 축 추천 ${count}/${denom}회`;
  const q = rec.measure;
  return q && q.kind === "recommend" && q.total > 0
    ? `${axis}, 이 질문 추천 ${Math.min(q.hits, q.total)}/${q.total}회`
    : axis;
}

function qualifyingAxes(scoreboard: AxisScoreboard): Map<string, AxisScoreboardRow> {
  const map = new Map<string, AxisScoreboardRow>();
  for (const row of scoreboard.rows) {
    const m = row.neutralRecommend;
    if (
      !row.weak &&
      m.denom >= STRENGTH_MIN_OBSERVATIONS &&
      m.denom > 0 &&
      m.count / m.denom >= STRENGTH_MIN_RECOMMEND_RATE
    ) {
      map.set(row.axisId, row);
    }
  }
  return map;
}

/** 확인된 사실 — '브랜드 공식 정의' 한 줄은 사실 근거로 치지 않는다. */
function hasConfirmedFact(rec: TopicRecommendation): boolean {
  return rec.mustUseEvidence.some(
    (line) => line.trim() !== "" && !line.startsWith("브랜드 공식 정의"),
  );
}

/**
 * 강점 후보 빌더(순수) — 강한 축(weak=false, 관측 12 이상, 추천률 문턱 이상)에 속하고
 * 실제로 추천되는 중립 질문(유효 응답 4 이상, 추천률 0.25 이상)만 후보가 된다.
 * 부족 후보의 gap 필터와 무관하다.
 */
export function buildStrengthCandidates(
  byPrompt: ByPrompt[],
  scoreboard: AxisScoreboard,
  base: Omit<BuildTopicRecommendationsInput, "byPrompt">,
): TopicRecommendation[] {
  const axes = qualifyingAxes(scoreboard);
  const rows = byPrompt.filter((row) => {
    if (row.category_code.toUpperCase() !== "NEUTRAL") return false;
    if (!axes.has((row.value_axis ?? "").trim())) return false;
    const effective = Math.max(
      0,
      row.runs - row.clarification_count - row.off_topic_count,
    );
    return (
      effective >= STRENGTH_QUESTION_MIN_RESPONSES &&
      row.recommendation_count / effective >= STRENGTH_QUESTION_MIN_RECOMMEND_RATE
    );
  });
  return buildStrengthRecommendations({
    ...base,
    byPrompt: rows,
    allowComparisonTitles: false,
  });
}

interface Pick {
  rec: TopicRecommendation;
  kind: "gap" | "strength";
  rationale: string;
}

function facetOf(
  parent: TopicRecommendation,
  facet: (typeof SUBTOPIC_FACETS)[number],
): TopicRecommendation | null {
  const core = questionCore(parent.primaryQuestion);
  if (!core) return null;
  // 비용 질문에 '비용 확인 방법'을 또 붙이면 같은 말의 반복이다.
  if (facet.id === "cost" && /비용|가격|수가|얼마|값/.test(parent.primaryQuestion)) {
    return null;
  }
  return {
    ...parent,
    stableId: `${parent.stableId}:facet-${facet.id}`,
    title: `${core} ${facet.title}`.slice(0, 200),
    primaryQuestion: `${core} ${facet.question}`,
    targetTopic: `${parent.targetTopic} · ${facet.label}`,
    goal: `${parent.goal}\n\n[세부 주제] ${facet.label}`.slice(0, 2_000),
  };
}

export function selectMonthlySlate(input: SelectMonthlySlateInput): SlateItem[] {
  const gapCount = Math.max(0, input.gapCount ?? DEFAULT_GAP_COUNT);
  const strengthCount = Math.max(0, input.strengthCount ?? DEFAULT_STRENGTH_COUNT);
  const target = gapCount + strengthCount;
  if (target === 0) return [];

  const competitors = (input.competitorNames ?? []).map(norm).filter((n) => n.length >= 2);
  const issued = new Set<string>();
  for (const item of input.existing) {
    if (item.status === "cancelled") continue;
    for (const text of [item.title, item.topic]) {
      const n = norm(text ?? "");
      if (n) issued.add(n);
    }
  }
  const axes = qualifyingAxes(input.scoreboard);

  const byStrength = (a: TopicRecommendation, b: TopicRecommendation) =>
    b.score.evidenceReadiness - a.score.evidenceReadiness ||
    b.score.total - a.score.total ||
    a.stableId.localeCompare(b.stableId);
  const byGap = (a: TopicRecommendation, b: TopicRecommendation) =>
    b.score.gap - a.score.gap ||
    b.score.total - a.score.total ||
    a.stableId.localeCompare(b.stableId);

  // 제목 규칙(경쟁 병원명·vs·금지 주제)을 통과한 측정 후보 — 발행 이력은 따로 본다.
  const passesRules = (rec: TopicRecommendation): boolean => {
    if (/\svs\.?\s/i.test(rec.title)) return false;
    const haystack = norm(`${rec.title} ${rec.primaryQuestion}`);
    if (competitors.some((name) => haystack.includes(name))) return false;
    if (input.isBlockedTopic?.(rec.title) || input.isBlockedTopic?.(rec.primaryQuestion)) return false;
    return true;
  };
  const usable = input.recommendations.filter(
    (rec) => measureOf(rec) !== null && passesRules(rec),
  );

  const gapParents = usable
    .filter((rec) => rec.score.gap >= GAP_MIN_SCORE)
    .sort(byGap);
  const strengthPool = (input.strengthCandidates ?? []).filter(passesRules);
  const strengthParents = input.factbookReady
    ? strengthPool
        .filter(
          (rec) =>
            axes.has(rec.targetAxis) &&
            hasConfirmedFact(rec) &&
            rec.measure?.kind === "recommend" &&
            rec.measure.hits > 0 &&
            rec.measure.total > 0,
        )
        .sort(byStrength)
    : [];

  const picks: Pick[] = [];
  const seen = new Set<string>();
  const available = (rec: TopicRecommendation): boolean => {
    const t = norm(rec.title);
    const q = norm(rec.primaryQuestion);
    if (seen.has(rec.stableId) || seen.has(`t:${t}`) || seen.has(`t:${q}`)) return false;
    return !issued.has(t) && !issued.has(q);
  };
  const add = (rec: TopicRecommendation, kind: "gap" | "strength"): void => {
    const rationale =
      kind === "strength"
        ? strengthRationale(axes.get(rec.targetAxis)!, rec)
        : gapRationale(measureOf(rec)!);
    picks.push({ rec, kind, rationale });
    seen.add(rec.stableId);
    seen.add(`t:${norm(rec.title)}`);
    seen.add(`t:${norm(rec.primaryQuestion)}`);
  };
  const take = (
    pool: TopicRecommendation[],
    kind: "gap" | "strength",
    limit: number,
  ): number => {
    let taken = 0;
    for (const rec of pool) {
      if (taken >= limit) break;
      if (!available(rec)) continue;
      add(rec, kind);
      taken += 1;
    }
    return taken;
  };
  const count = (kind: "gap" | "strength") => picks.filter((p) => p.kind === kind).length;

  // 1) 강점 → 부족. 2) 한쪽이 모자라면 다른 쪽 후보로 채운다.
  take(strengthParents, "strength", strengthCount);
  take(gapParents, "gap", gapCount);
  if (picks.length < target) take(strengthParents, "strength", gapCount - count("gap"));
  if (picks.length < target) take(gapParents, "gap", strengthCount - count("strength"));

  // 3) 질문이 소진되면 같은 질문의 세부 주제로 넓힌다.
  if (picks.length < target && (input.expandSubtopics ?? true)) {
    const expand = (
      parents: TopicRecommendation[],
      kind: "gap" | "strength",
      limit: number,
    ): void => {
      let taken = 0;
      for (const facet of SUBTOPIC_FACETS) {
        for (const parent of parents) {
          if (taken >= limit || picks.length >= target) return;
          const child = facetOf(parent, facet);
          if (!child || !passesRules(child) || !available(child)) continue;
          const rationale =
            kind === "strength"
              ? strengthRationale(axes.get(parent.targetAxis)!, parent)
              : gapRationale(measureOf(parent)!);
          picks.push({ rec: child, kind, rationale });
          seen.add(child.stableId);
          seen.add(`t:${norm(child.title)}`);
          seen.add(`t:${norm(child.primaryQuestion)}`);
          taken += 1;
        }
      }
    };
    expand(strengthParents, "strength", strengthCount - count("strength"));
    expand(gapParents, "gap", gapCount - count("gap"));
    expand(gapParents, "gap", target - picks.length);
    expand(strengthParents, "strength", target - picks.length);
  }

  return picks.slice(0, target).map((p) => ({
    recommendation: p.rec,
    kind: p.kind,
    rationale: p.rationale,
  }));
}
