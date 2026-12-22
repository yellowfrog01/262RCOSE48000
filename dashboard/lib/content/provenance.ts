import type { ByPrompt } from "@/types";
import type { ContentTargetView } from "./contracts";
import type { CitationSummary } from "../citations";
import type { FactbookState } from "../brands/factbook";
import { factbookNeedsConfirmation } from "../brands/factbook-contracts";

/**
 * 콘텐츠 제작 근거 — "이 콘텐츠는 이런 요소를 고려해 만들었다"를 고객에게
 * 보여주는 읽기 전용 데이터. 새 저장소 없이 기존 진단 산출물(by_prompt 지표,
 * 질문 묶음 집계, 페르소나, 팩트북 확인 상태, 인용 채널 분포)을 조립한다.
 *
 * 원칙: 비율만 보여주면 오독하기 쉬우므로 항상 건수/표본을 병기한다.
 */

export interface ProvenanceTarget {
  prompt_text: string;
  category_code: string;
  /** "AI 추천 0 / 20회" 같은 값/표본 문자열 */
  metric: string;
  /** 현재 지고 있는 질문(성과 0)이면 true — 공략 이유가 곧 이 표시 */
  losing: boolean;
}

export interface ProvenanceCluster {
  /** "카테고리 일반 질문군" / "닥터케이… 비교 질문군" */
  label: string;
  promptCount: number;
  metric: string;
}

export interface ProvenancePlanSection {
  level: 2 | 3;
  heading: string;
  budget_percent: number;
}

/** 최신 성공 생성 run 의 계획·QA 요약 — 실행 원장(plan_json/qa_json)에서 읽는다. */
export interface ProvenancePlan {
  generated_at: string;
  selected_title: string;
  selected_type: string;
  axis_label: string;
  outline: ProvenancePlanSection[];
  product_policy: {
    target_percent: number;
    max_percent: number;
    cta_max: number;
  } | null;
  qa: {
    product_share_percent: number | null;
    cta_count: number;
    covered_questions: number;
    total_questions: number;
    warning_count: number;
    /** 근거 없는 브랜드 수치 — 검수자가 확인 후 팩트북 승격 또는 제거 */
    unverified_numbers: Array<{ claim: string; excerpt: string }>;
  } | null;
}

export interface ContentProvenance {
  targets: ProvenanceTarget[];
  clusters: ProvenanceCluster[];
  persona: string | null;
  factbook: { version: number; confirmed: boolean } | null;
  citationChannels: Array<{ label: string; pct: number }>;
  plan: ProvenancePlan | null;
}

/** 원장 jsonb 를 화면 요약으로 강등 파싱한다 — 형태가 어긋나면 조용히 null. */
export function parseProvenancePlan(
  planJson: unknown,
  qaJson: unknown,
): ProvenancePlan | null {
  if (!planJson || typeof planJson !== "object") return null;
  const plan = planJson as Record<string, unknown>;
  const outlineRaw = Array.isArray(plan.outline) ? plan.outline : [];
  const outline: ProvenancePlanSection[] = outlineRaw.flatMap((entry) => {
    const section = entry as Record<string, unknown>;
    const level = section.level === 3 ? 3 : section.level === 2 ? 2 : null;
    const heading = typeof section.heading === "string" ? section.heading : "";
    if (!level || !heading) return [];
    return [
      {
        level,
        heading,
        budget_percent:
          typeof section.budget_percent === "number" ? section.budget_percent : 0,
      },
    ];
  });
  const selectedTitle =
    typeof plan.selected_title === "string" ? plan.selected_title : "";
  if (!selectedTitle || outline.length === 0) return null;
  const axis = plan.target_axis as Record<string, unknown> | undefined;
  const policy = plan.product_policy as Record<string, unknown> | undefined;
  const qa = (qaJson ?? null) as Record<string, unknown> | null;
  const measured = qa?.measured as Record<string, unknown> | undefined;
  return {
    generated_at: typeof plan.generated_at === "string" ? plan.generated_at : "",
    selected_title: selectedTitle,
    selected_type:
      typeof plan.selected_type === "string" ? plan.selected_type : "",
    axis_label: typeof axis?.label === "string" ? axis.label : "",
    outline,
    product_policy:
      policy &&
      typeof policy.targetPercent === "number" &&
      typeof policy.maxPercent === "number"
        ? {
            target_percent: policy.targetPercent,
            max_percent: policy.maxPercent,
            cta_max: typeof policy.ctaMax === "number" ? policy.ctaMax : 0,
          }
        : null,
    qa: measured
      ? {
          product_share_percent:
            typeof measured.product_share_percent === "number"
              ? measured.product_share_percent
              : null,
          cta_count:
            typeof measured.cta_count === "number" ? measured.cta_count : 0,
          covered_questions:
            typeof measured.covered_questions === "number"
              ? measured.covered_questions
              : 0,
          total_questions:
            typeof measured.total_questions === "number"
              ? measured.total_questions
              : 0,
          warning_count: Array.isArray(qa?.warnings) ? qa.warnings.length : 0,
          unverified_numbers: (Array.isArray(qa?.unverified_numbers)
            ? qa.unverified_numbers
            : []
          ).flatMap((entry) => {
            const row = entry as Record<string, unknown>;
            const claim = typeof row.claim === "string" ? row.claim : "";
            if (!claim) return [];
            return [
              {
                claim,
                excerpt: typeof row.excerpt === "string" ? row.excerpt : "",
              },
            ];
          }),
        }
      : null,
  };
}

/** 01 파이프라인 rubric 의 서브카테고리 코드 → 고객 표기. 미지정 코드는 코드 그대로. */
const SUBCATEGORY_LABELS: Record<string, string> = {
  CAT: "카테고리 일반",
  PRC: "가격 기반",
  USE: "유스케이스",
  DEC: "구매의도 단일선택",
  SYM: "증상·상황",
  ALT: "솔루션 대안 비교",
};

function subcategoryLabel(code: string): string {
  return SUBCATEGORY_LABELS[code.toUpperCase()] ?? code;
}

/** 유형별 "값/표본" 성적 문자열 — 제작 근거·축 성적표가 공유한다. */
export function targetMetric(row: ByPrompt): { metric: string; losing: boolean } {
  const code = row.category_code.toUpperCase();
  if (code === "H2H") {
    const observed = row.wins + row.losses + row.draws;
    return {
      metric: `승 ${row.wins} · 무 ${row.draws} · 패 ${row.losses} / ${observed}회`,
      losing: observed > 0 && row.wins === 0,
    };
  }
  if (code === "COMP_ONLY") {
    const surfaced = row.surfaced_count + row.co_mentioned_count;
    return {
      metric: `대안 등장 ${surfaced} / ${row.runs}회`,
      losing: surfaced === 0,
    };
  }
  if (code === "BRAND_ONLY") {
    return {
      metric: `긍정 답변 ${row.positive_count} / ${row.runs}회`,
      losing: row.positive_count === 0,
    };
  }
  return {
    metric: `AI 추천 ${row.recommendation_count} / ${row.runs}회`,
    losing: row.recommendation_count === 0,
  };
}

interface ClusterKeyInfo {
  key: string;
  label: string;
  match: (row: ByPrompt) => boolean;
}

/** 타겟 프롬프트가 속한 묶음(유형 × 서브카테고리/경쟁사)을 식별한다. */
function clusterOf(row: ByPrompt): ClusterKeyInfo | null {
  const code = row.category_code.toUpperCase();
  if (code === "NEUTRAL" && row.subcategory) {
    const sub = row.subcategory.toUpperCase();
    return {
      key: `NEUTRAL:${sub}`,
      label: `${subcategoryLabel(sub)} 질문군`,
      match: (r) =>
        r.category_code.toUpperCase() === "NEUTRAL" &&
        r.subcategory.toUpperCase() === sub,
    };
  }
  if ((code === "COMP_ONLY" || code === "H2H") && row.target_competitor) {
    const comp = row.target_competitor;
    const short = comp.length > 12 ? `${comp.slice(0, 12)}…` : comp;
    return {
      key: `${code}:${comp}`,
      label:
        code === "H2H" ? `${short} 직접 비교 질문군` : `${short} 대안 질문군`,
      match: (r) =>
        r.category_code.toUpperCase() === code && r.target_competitor === comp,
    };
  }
  if (code === "BRAND_ONLY") {
    return {
      key: "BRAND_ONLY",
      label: "브랜드 지명 질문군",
      match: (r) => r.category_code.toUpperCase() === "BRAND_ONLY",
    };
  }
  return null;
}

function clusterMetric(code: string, rows: ByPrompt[]): string {
  const runs = rows.reduce((sum, r) => sum + r.runs, 0);
  if (code.startsWith("H2H")) {
    const wins = rows.reduce((s, r) => s + r.wins, 0);
    const losses = rows.reduce((s, r) => s + r.losses, 0);
    const draws = rows.reduce((s, r) => s + r.draws, 0);
    return `승 ${wins} · 무 ${draws} · 패 ${losses}`;
  }
  if (code.startsWith("COMP_ONLY")) {
    const surfaced = rows.reduce(
      (s, r) => s + r.surfaced_count + r.co_mentioned_count,
      0,
    );
    return `대안 등장 ${surfaced} / ${runs}회`;
  }
  if (code.startsWith("BRAND_ONLY")) {
    const positive = rows.reduce((s, r) => s + r.positive_count, 0);
    return `긍정 ${positive} / ${runs}회`;
  }
  const recommended = rows.reduce((s, r) => s + r.recommendation_count, 0);
  const rate = runs > 0 ? ((recommended / runs) * 100).toFixed(1) : "0.0";
  return `추천률 ${rate}% (${recommended} / ${runs}회)`;
}

export function buildContentProvenance(args: {
  targets: ContentTargetView[];
  byPrompt: ByPrompt[];
  personas: Array<{ desc?: string }> | null | undefined;
  factbook: FactbookState | null;
  citationSummary: CitationSummary | null;
  plan?: ProvenancePlan | null;
}): ContentProvenance | null {
  const promptById = new Map(args.byPrompt.map((row) => [row.prompt_id, row]));
  const targetRows = args.targets
    .map((target) => promptById.get(target.prompt_id))
    .filter((row): row is ByPrompt => Boolean(row));

  const targets: ProvenanceTarget[] = targetRows.map((row) => ({
    prompt_text: row.prompt_text,
    category_code: row.category_code,
    ...targetMetric(row),
  }));

  const clusters: ProvenanceCluster[] = [];
  const seen = new Set<string>();
  for (const row of targetRows) {
    const cluster = clusterOf(row);
    if (!cluster || seen.has(cluster.key)) continue;
    seen.add(cluster.key);
    const members = args.byPrompt.filter(cluster.match);
    clusters.push({
      label: cluster.label,
      promptCount: members.length,
      metric: clusterMetric(cluster.key, members),
    });
  }

  const persona = args.personas?.[0]?.desc?.trim() || null;
  const factbook =
    args.factbook && args.factbook.availability
      ? {
          version: args.factbook.factbook.version,
          confirmed: !factbookNeedsConfirmation(args.factbook.factbook),
        }
      : null;
  const citationChannels = (args.citationSummary?.buckets ?? [])
    .filter((bucket) => bucket.count > 0)
    .slice(0, 3)
    .map((bucket) => ({ label: bucket.label, pct: bucket.pct }));

  const plan = args.plan ?? null;
  if (
    targets.length === 0 &&
    clusters.length === 0 &&
    !persona &&
    !factbook &&
    citationChannels.length === 0 &&
    !plan
  ) {
    return null;
  }
  return { targets, clusters, persona, factbook, citationChannels, plan };
}
