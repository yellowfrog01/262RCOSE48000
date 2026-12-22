#!/usr/bin/env tsx
/**
 * 월간 콘텐츠 일괄 생성을 DB 에 쓰지 않고 돌려 본다. 통과율·원장 확인 표시 수를 재는 시험 경로다.
 * 운영 경로(scripts/clinic-content-batch.ts, 일꾼이 부름)와 따로 있고, 그쪽 옵션·동작은 건드리지 않는다.
 *
 *   # 할 일만 보기(유료 호출 없음)
 *   npx tsx scripts/clinic-content-dryrun.ts --brand <slug> --month 2026-12 --budget-usd 6 --items 4
 *   # 입력만 읽어 저장(유료 호출 없음). 경로를 빼면 OS 임시 폴더(레포 밖)
 *   npx tsx scripts/clinic-content-dryrun.ts --brand <slug> --month 2026-12 --budget-usd 6 --inputs-out /tmp/in.json
 *   # 저장한 입력으로 실제 생성(유료). 메모리 저장소만 바뀐다
 *   npx tsx scripts/clinic-content-dryrun.ts --brand <slug> --month 2026-12 --budget-usd 6 --items 4 --inputs-in /tmp/in.json --confirm-paid
 *   # 이미 DB 에 있는 달의 기준선(읽기만)
 *   npx tsx scripts/clinic-content-dryrun.ts --brand <slug> --month 2026-11 --baseline
 *
 * 표는 stderr, 마지막 줄 JSON 은 stdout 이다.
 */
import fs from "node:fs";
import path from "node:path";

// tsx 는 .env 를 자동 로드하지 않음 — dashboard/.env.local 을 직접 읽어 주입(운영 스크립트와 같은 방식).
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

import { formatQualityReport } from "../lib/clinic/content-quality";
import { guardFetch, loadStoredQuality, parseDryRunArgs, runContentDryRun } from "../lib/clinic/content-dryrun";
import { getServiceClient } from "../lib/supabase";

async function main() {
  const options = parseDryRunArgs(process.argv.slice(2));
  if (options.baseline) {
    // 기준선은 select 만 한다. 혹시 모를 쓰기는 fetch 방어가 막는다.
    globalThis.fetch = guardFetch(globalThis.fetch, { allowPaid: false });
    const report = await loadStoredQuality(getServiceClient(), options.brand, options.month);
    console.error(formatQualityReport(report.summary, report.perItem));
    console.error("(비용은 생성 run 합계이며 판정 비용은 빠져 있습니다. 저장된 통과 글은 시도 횟수 기록이 없습니다.)");
    console.log(JSON.stringify(report));
    return;
  }
  const report = await runContentDryRun(options);
  console.log(JSON.stringify(report));
}

main().catch((error) => {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  process.exit(1);
});
