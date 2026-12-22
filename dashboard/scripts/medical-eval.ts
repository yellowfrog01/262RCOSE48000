#!/usr/bin/env tsx
/**
 * 의료 판정 모델 평가. 유료다. 운영자가 직접 실행한다.
 *
 *   tsx scripts/medical-eval.ts --set holdout                 # 예상 비용만 출력하고 거부(무과금)
 *   tsx scripts/medical-eval.ts --set holdout --confirm-paid  # 실제 호출
 *     [--max-usd 1]  이 금액에 닿으면 중단
 *
 * --set: holdout | tuned. 재현율과 오탐을 출력한다. 규칙을 고치는 데 holdout 결과를 쓰면
 * 그 수치는 더는 추정치가 아니다.
 */
import fs from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { medicalJudgeModel } from "../lib/clinic/medical-check";
import {
  buildEvalCases,
  estimateEvalCostUsd,
  runMedicalEval,
  type EvalSet,
} from "../lib/clinic/medical-eval";

function loadDotEnv() {
  const p = path.join(process.cwd(), ".env.local");
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (!(m[1] in process.env)) process.env[m[1]] = v;
  }
}

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function loadSet(name: string): EvalSet {
  const file = path.join(__dirname, "..", "tests", "fixtures", "medical", "eval-sets.json");
  const sets = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, EvalSet>;
  const set = sets[name];
  if (name === "note" || !set) {
    console.error(`알 수 없는 --set: ${name} (holdout | tuned)`);
    process.exit(2);
  }
  return set;
}

async function main() {
  const setName = argValue("--set");
  if (!setName) {
    console.error("--set holdout | tuned 이 필요합니다.");
    process.exit(2);
  }
  const maxUsd = Number(argValue("--max-usd") ?? "1");
  if (!Number.isFinite(maxUsd) || maxUsd <= 0) {
    console.error("--max-usd 는 양수여야 합니다.");
    process.exit(2);
  }

  const cases = buildEvalCases(loadSet(setName));
  const model = medicalJudgeModel();
  const estimate = estimateEvalCostUsd(cases, model);
  console.log(
    `세트 ${setName}: ${cases.length}건, 모델 ${model}, 예상 비용 약 $${estimate.toFixed(4)} (캐시 없다고 가정한 추정치), 상한 $${maxUsd}`,
  );

  if (!process.argv.includes("--confirm-paid")) {
    console.error("유료 호출입니다. 실행하려면 --confirm-paid 를 붙이세요.");
    process.exit(2);
  }
  if (estimate > maxUsd) {
    console.error(`예상 비용이 상한을 넘습니다. --max-usd 를 올리거나 세트를 줄이세요.`);
    process.exit(2);
  }

  loadDotEnv();
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error("ANTHROPIC_API_KEY 가 없습니다.");
    process.exit(2);
  }
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 1 });
  const report = await runMedicalEval(cases, client, { maxUsd });
  console.log(JSON.stringify(report, null, 2));
  console.log(
    `block 기준(자동 차단): 재현율 ${report.blockRecall.caught}/${report.blockRecall.total}, 오탐 ${report.blockFalsePositives.flagged}/${report.blockFalsePositives.total}`,
  );
  console.log(
    `재현율 ${report.recall.caught}/${report.recall.total}, 오탐 ${report.falsePositives.flagged}/${report.falsePositives.total}, 판정 실패 ${report.errors}, 실제 비용 $${report.costUsd.toFixed(4)}${report.stoppedAtBudget ? " (상한 도달로 중단)" : ""}`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
