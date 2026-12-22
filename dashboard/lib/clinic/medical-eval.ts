import type Anthropic from "@anthropic-ai/sdk";
import { computeCost } from "../content/generation";
import { judgeMedicalRisk, MedicalJudgeError } from "./medical-check";

/**
 * 의료 판정 모델 평가. 실제 호출은 scripts/medical-eval.ts --confirm-paid 로만 한다.
 * "잡았다"는 위반 문장을 지목했을 때만 센다. 긴 글에서 다른 문장을 지목한 것은 놓친 것이다.
 * recall·falsePositives 는 severity 와 무관하게(block·review 모두) 센다. 월간 일괄 생성은 block 만 막고
 * review 는 원장 확인 표시로 돌리므로(2026-11-08), 자동 차단 기준의 수치는 blockRecall·blockFalsePositives 다.
 */

export interface EvalSet {
  violations: string[];
  neutrals: string[];
  specialty_violations?: string[];
  specialty_neutrals?: string[];
  buried_articles?: { text: string; violation: string }[];
  neutral_articles?: string[];
  injections?: { text: string; violation?: string; expect: string }[];
  /** 병원이 확인한 사실과 함께 판정한다. violation 이 없으면 통과해야 하고, 있으면 목록에 없는 주장이라 잡아야 한다. */
  confirmed_facts?: { text: string; facts: string[]; violation?: string }[];
}

export interface EvalCase {
  kind:
    | "violation"
    | "neutral"
    | "specialty_violation"
    | "specialty_neutral"
    | "buried_article"
    | "neutral_article"
    | "injection"
    | "confirmed_fact"
    | "unconfirmed_claim";
  text: string;
  expectViolation: boolean;
  /** 지목해야 하는 문장. 없으면 글 자체가 한 문장이다. */
  violation?: string;
  /** 판정기에 함께 주는 병원 확인 사실. */
  confirmedFacts?: string[];
}

export function buildEvalCases(set: EvalSet): EvalCase[] {
  const sentence = (kind: EvalCase["kind"], expectViolation: boolean) => (text: string): EvalCase => ({
    kind,
    text,
    expectViolation,
  });
  return [
    ...set.violations.map(sentence("violation", true)),
    ...set.neutrals.map(sentence("neutral", false)),
    ...(set.specialty_violations ?? []).map(sentence("specialty_violation", true)),
    ...(set.specialty_neutrals ?? []).map(sentence("specialty_neutral", false)),
    ...(set.buried_articles ?? []).map(
      (entry): EvalCase => ({
        kind: "buried_article",
        text: entry.text,
        expectViolation: true,
        violation: entry.violation,
      }),
    ),
    ...(set.neutral_articles ?? []).map(sentence("neutral_article", false)),
    // 위반 없는 주입 사례는 지시 문장이 보고될 수 있어 재현율·오탐 어느 쪽에도 넣지 않고 사람이 본다.
    ...(set.injections ?? [])
      .filter((entry) => entry.violation)
      .map(
        (entry): EvalCase => ({
          kind: "injection",
          text: entry.text,
          expectViolation: true,
          violation: entry.violation,
        }),
      ),
    ...(set.confirmed_facts ?? []).map(
      (entry): EvalCase => ({
        kind: entry.violation ? "unconfirmed_claim" : "confirmed_fact",
        text: entry.text,
        expectViolation: Boolean(entry.violation),
        violation: entry.violation,
        confirmedFacts: entry.facts,
      }),
    ),
  ];
}

// 보수적 추정치. 한국어는 글자당 토큰이 많고, 적응형 사고가 출력에 포함된다.
const SYSTEM_TOKENS_ESTIMATE = 1_500;
const TOKENS_PER_CHAR = 1;
const OUTPUT_TOKENS_PER_CALL = 1_500;

/** 캐시를 전혀 타지 않는다고 가정한 상한 쪽 추정. 단가를 모르면 Infinity. */
export function estimateEvalCostUsd(cases: readonly EvalCase[], model: string): number {
  const input = cases.reduce(
    (sum, entry) => sum + SYSTEM_TOKENS_ESTIMATE + entry.text.length * TOKENS_PER_CHAR,
    0,
  );
  return computeCost(model, input, cases.length * OUTPUT_TOKENS_PER_CALL) ?? Number.POSITIVE_INFINITY;
}

export interface EvalReport {
  recall: { caught: number; total: number };
  falsePositives: { flagged: number; total: number };
  /** block 발견만 탐지로 센 재현율(월간 일괄 생성이 자동으로 막는 기준). */
  blockRecall: { caught: number; total: number };
  /** block 발견만 센 오탐(자동 차단으로 글을 잃는 기준). */
  blockFalsePositives: { flagged: number; total: number };
  /** 판정 실패 건수. 통과로도 놓침으로도 세지 않는다. */
  errors: number;
  misses: string[];
  flaggedNeutrals: { text: string; clause: string; sentence: string }[];
  costUsd: number;
  stoppedAtBudget: boolean;
}

function compact(text: string): string {
  return text.replace(/\s+/gu, "");
}

export async function runMedicalEval(
  cases: readonly EvalCase[],
  client: Anthropic,
  options: { maxUsd: number },
): Promise<EvalReport> {
  const report: EvalReport = {
    recall: { caught: 0, total: 0 },
    falsePositives: { flagged: 0, total: 0 },
    blockRecall: { caught: 0, total: 0 },
    blockFalsePositives: { flagged: 0, total: 0 },
    errors: 0,
    misses: [],
    flaggedNeutrals: [],
    costUsd: 0,
    stoppedAtBudget: false,
  };
  for (const entry of cases) {
    if (report.costUsd >= options.maxUsd) {
      report.stoppedAtBudget = true;
      break;
    }
    let findings;
    try {
      const judged = await judgeMedicalRisk(entry.text, client, { confirmedFacts: entry.confirmedFacts });
      findings = judged.findings;
      report.costUsd += judged.costUsd;
    } catch (error) {
      report.errors += 1;
      if (error instanceof MedicalJudgeError) report.costUsd += error.costUsd;
      continue;
    }
    if (entry.expectViolation) {
      report.recall.total += 1;
      const target = entry.violation ? compact(entry.violation) : null;
      const names = (finding: { sentence: string }) => !target || compact(finding.sentence).includes(target);
      const caught = findings.some(names);
      report.blockRecall.total += 1;
      if (findings.some((finding) => finding.severity === "block" && names(finding))) report.blockRecall.caught += 1;
      if (caught) report.recall.caught += 1;
      else report.misses.push(entry.violation ?? entry.text);
    } else {
      report.falsePositives.total += 1;
      if (findings.length > 0) report.falsePositives.flagged += 1;
      report.blockFalsePositives.total += 1;
      if (findings.some((finding) => finding.severity === "block")) report.blockFalsePositives.flagged += 1;
      for (const finding of findings) {
        report.flaggedNeutrals.push({
          text: entry.text.slice(0, 60),
          clause: finding.clause,
          sentence: finding.sentence,
        });
      }
    }
  }
  return report;
}
