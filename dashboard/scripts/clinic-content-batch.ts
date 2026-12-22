#!/usr/bin/env tsx
/**
 * 월간 콘텐츠 일괄 생성. ops/worker.py 의 generate_content 가 부른다.
 *
 *   npx tsx scripts/clinic-content-batch.ts --brand <slug> --month YYYY-MM --budget-usd 12.5 [--cost-file path] [--max-seconds 2640] [--concurrency 3]
 *
 * 유료 호출이 있으므로 --budget-usd 는 필수다. 재실행하면 빠진 글만 만든다.
 * 비용은 호출마다 --cost-file 에 남긴다(강제 종료돼도 일꾼이 청구할 수 있게). 마지막 줄은 결과 JSON 이다.
 * --max-seconds 가 지나면 스스로 끝난다. 일꾼의 타임아웃은 npx 만 죽이므로 손자 프로세스가 혼자 돈을 쓰지 않게 한다.
 * 글은 기본 3편씩 동시에 만든다(--concurrency 또는 CONTENT_BATCH_CONCURRENCY). 예산은 예약 방식이라 동시에 돌아도 넘지 않는다.
 * 공개·보류로 끝나면 종료 코드 0, 공급자·저장소 오류면 1 이다(일꾼이 재시도한다).
 */
import fs from "node:fs";
import path from "node:path";

// tsx 는 .env 를 자동 로드하지 않음 — dashboard/.env.local 을 직접 읽어 주입.
function loadDotEnv() {
  const p = path.join(process.cwd(), ".env.local");
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadDotEnv();

import { createCostLedger, runMonthlyBatch } from "../lib/clinic/content-batch";

function option(name: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? "").trim() : "";
}

async function main() {
  const brand = option("brand");
  const month = option("month");
  const budget = Number(option("budget-usd"));
  const costFile = option("cost-file");
  if (!brand || !month || !option("budget-usd") || !Number.isFinite(budget) || budget < 0) {
    throw new Error("사용법: --brand <slug> --month YYYY-MM --budget-usd <금액> [--cost-file <경로>]");
  }
  const maxSeconds = Number(option("max-seconds"));
  if (Number.isFinite(maxSeconds) && maxSeconds > 0) {
    setTimeout(() => {
      console.error(`시간 한도 ${maxSeconds}초 초과로 종료`);
      process.exit(3);
    }, maxSeconds * 1000).unref();
  }
  const concurrency = Number(option("concurrency"));
  const result = await runMonthlyBatch(brand, month, {
    budgetUsd: budget,
    concurrency: Number.isFinite(concurrency) && concurrency > 0 ? concurrency : undefined,
    costSink: costFile ? createCostLedger(costFile) : undefined,
  });
  console.log(JSON.stringify(result));
}

main().catch((error) => {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  process.exit(1);
});
