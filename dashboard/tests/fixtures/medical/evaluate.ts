import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkMedicalRules, CLAUSES, type MedicalClause } from "../../../lib/clinic/medical-rules";

export interface MedicalFixture {
  clause: MedicalClause;
  /** by=rule 은 규칙이 잡아야 하고, by=llm 은 규칙이 못 잡아 LLM 에 맡기는 문장이다. */
  violations: { text: string; by: "rule" | "llm" }[];
  passes: string[];
}

export function loadFixture(clause: MedicalClause): MedicalFixture {
  return JSON.parse(
    readFileSync(join(__dirname, `${clause}.json`), "utf8"),
  ) as MedicalFixture;
}

export interface ClauseEvaluation {
  clause: MedicalClause;
  ruleViolations: number;
  llmViolations: number;
  passes: number;
  /** by=rule 인데 규칙이 해당 호로 못 잡은 문장. */
  misses: string[];
  /** 통과 예문인데 규칙이 잡은 문장. */
  falsePositives: string[];
  /** by=llm 인데 규칙이 잡은 문장. 표가 규칙 성능을 낮춰 말하지 않게 fixture 를 고친다. */
  mislabeled: string[];
}

/** 호별 규칙 성능. LLM 성능은 재지 않는다(유료 호출 없음). */
export function evaluateClause(
  clause: MedicalClause,
  transform: (text: string) => string = (text) => text,
): ClauseEvaluation {
  const fixture = loadFixture(clause);
  const rule = fixture.violations.filter((entry) => entry.by === "rule");
  const llm = fixture.violations.filter((entry) => entry.by === "llm");
  return {
    clause,
    ruleViolations: rule.length,
    llmViolations: llm.length,
    passes: fixture.passes.length,
    misses: rule
      .filter(
        (entry) =>
          !checkMedicalRules(transform(entry.text)).some(
            (finding) => finding.clause === clause,
          ),
      )
      .map((entry) => entry.text),
    falsePositives: fixture.passes.filter(
      (text) => checkMedicalRules(transform(text)).length > 0,
    ),
    mislabeled: llm
      .filter((entry) => checkMedicalRules(transform(entry.text)).length > 0)
      .map((entry) => entry.text),
  };
}

export function evaluateAll(
  transform?: (text: string) => string,
): ClauseEvaluation[] {
  return CLAUSES.map((clause) => evaluateClause(clause, transform));
}
