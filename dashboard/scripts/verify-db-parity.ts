#!/usr/bin/env tsx
/**
 * files 모드와 DATA_BACKEND=db 모드의 핵심 대시보드 수치가 같은지 비교한다.
 *
 * 사용:
 *   npx tsx scripts/verify-db-parity.ts <brand>
 *
 * 과거 history/<ts>는 Phase 6 백필 전까지 DB에 없을 수 있으므로, 추이 로더는 호출 가능성과
 * 겹치는 timestamp만 비교한다. 현재 run의 카드/프롬프트/H2H/COMP 수치는 엄격 비교한다.
 */
import fs from "node:fs";
import path from "node:path";
import { loadBrandData } from "../lib/report/data";
import { loadHistory } from "../lib/report/history";
import { loadPromptTrend } from "../lib/trends/prompt";
import { loadH2HCompetitorTrends } from "../lib/trends/h2h-competitor";
import { loadCompCompetitorTrends } from "../lib/trends/comp-competitor";
import { isValidSlug } from "../lib/paths";
import type { BrandData } from "../lib/report/data";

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

type Diff = { key: string; files: unknown; db: unknown };

function fail(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function nearlyEqual(a: number, b: number, epsilon = 0.0001): boolean {
  return Math.abs(a - b) <= epsilon;
}

function cmpValue(diffs: Diff[], key: string, files: unknown, db: unknown) {
  if (typeof files === "number" && typeof db === "number") {
    if (!nearlyEqual(files, db)) diffs.push({ key, files, db });
    return;
  }
  if (files !== db) diffs.push({ key, files, db });
}

async function withBackend<T>(backend: "files" | "db", fn: () => Promise<T>): Promise<T> {
  const prev = process.env.DATA_BACKEND;
  process.env.DATA_BACKEND = backend;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.DATA_BACKEND;
    else process.env.DATA_BACKEND = prev;
  }
}

function cardMap(data: BrandData) {
  return new Map(data.categoryCards.map((card) => [card.category_code, card]));
}

function h2hTotals(data: BrandData) {
  return data.h2hByCompetitor.reduce(
    (acc, row) => ({
      wins: acc.wins + row.wins,
      draws: acc.draws + row.draws,
      losses: acc.losses + row.losses,
      total: acc.total + row.total_rows,
    }),
    { wins: 0, draws: 0, losses: 0, total: 0 },
  );
}

function compTotals(data: BrandData) {
  return data.compOnlyByCompetitor.reduce(
    (acc, row) => ({
      surfaced: acc.surfaced + row.surfaced_count,
      coMentioned: acc.coMentioned + row.co_mentioned_count,
      total: acc.total + row.total_rows,
    }),
    { surfaced: 0, coMentioned: 0, total: 0 },
  );
}

function compareCurrent(files: BrandData, db: BrandData): Diff[] {
  const diffs: Diff[] = [];
  const filesCards = cardMap(files);
  const dbCards = cardMap(db);
  cmpValue(diffs, "categoryCards.length", files.categoryCards.length, db.categoryCards.length);
  for (const [code, f] of filesCards) {
    const d = dbCards.get(code);
    if (!d) {
      diffs.push({ key: `category.${code}`, files: "present", db: "missing" });
      continue;
    }
    cmpValue(diffs, `category.${code}.primary_metric_value`, f.primary_metric_value, d.primary_metric_value);
    cmpValue(diffs, `category.${code}.primary_metric_count`, f.primary_metric_count, d.primary_metric_count);
    cmpValue(diffs, `category.${code}.effective_primary_value`, f.effective_primary_value, d.effective_primary_value);
    cmpValue(diffs, `category.${code}.effective_primary_count`, f.effective_primary_count, d.effective_primary_count);
    cmpValue(diffs, `category.${code}.effective_denom`, f.effective_denom, d.effective_denom);
  }
  cmpValue(diffs, "byPrompt.length", files.byPrompt.length, db.byPrompt.length);
  const filesPromptIds = new Set(files.byPrompt.map((row) => row.prompt_id));
  const dbPromptIds = new Set(db.byPrompt.map((row) => row.prompt_id));
  cmpValue(diffs, "byPrompt.prompt_id_count", filesPromptIds.size, dbPromptIds.size);
  for (const promptId of filesPromptIds) {
    if (!dbPromptIds.has(promptId)) diffs.push({ key: `byPrompt.${promptId}`, files: "present", db: "missing" });
  }
  const fH2H = h2hTotals(files);
  const dH2H = h2hTotals(db);
  for (const key of Object.keys(fH2H) as (keyof typeof fH2H)[]) {
    cmpValue(diffs, `h2h.${key}`, fH2H[key], dH2H[key]);
  }
  const fComp = compTotals(files);
  const dComp = compTotals(db);
  for (const key of Object.keys(fComp) as (keyof typeof fComp)[]) {
    cmpValue(diffs, `compOnly.${key}`, fComp[key], dComp[key]);
  }
  return diffs;
}

async function main() {
  const brand = process.argv[2] ?? "";
  if (!brand || !isValidSlug(brand)) {
    fail("사용법: npx tsx scripts/verify-db-parity.ts <brand>");
  }

  const files = await withBackend("files", () =>
    loadBrandData(brand, null, null, {
      includeCitationSummary: false,
      includeParsedEnrichment: true,
    }),
  );
  if (!files) fail(`files 모드 데이터 없음: ${brand}`);

  const db = await withBackend("db", () =>
    loadBrandData(brand, null, null, {
      includeCitationSummary: false,
      includeParsedEnrichment: true,
    }),
  );
  if (!db) fail(`db 모드 published run 데이터 없음: ${brand}`);

  const diffs = compareCurrent(files, db);

  const [filesHistory, dbHistory, filesPromptTrend, dbPromptTrend, filesH2H, dbH2H, filesComp, dbComp] =
    await Promise.all([
      withBackend("files", () => loadHistory(files.dir, { currentAuditEnd: files.auditMetadata?.audit_end ?? null })),
      withBackend("db", () => loadHistory(db.dir, { currentAuditEnd: db.auditMetadata?.audit_end ?? null })),
      withBackend("files", () => loadPromptTrend(files.dir)),
      withBackend("db", () => loadPromptTrend(db.dir)),
      withBackend("files", () => loadH2HCompetitorTrends(files.dir, files.h2hByCompetitor, files.auditMetadata?.audit_end ?? null)),
      withBackend("db", () => loadH2HCompetitorTrends(db.dir, db.h2hByCompetitor, db.auditMetadata?.audit_end ?? null)),
      withBackend("files", () => loadCompCompetitorTrends(files.dir, files.compOnlyByCompetitor, files.auditMetadata?.audit_end ?? null)),
      withBackend("db", () => loadCompCompetitorTrends(db.dir, db.compOnlyByCompetitor, db.auditMetadata?.audit_end ?? null)),
    ]);

  console.log(`brand=${brand}`);
  console.log(`files.dir=${files.dir}`);
  console.log(`db.dir=${db.dir}`);
  console.log(`category_cards=${files.categoryCards.length}/${db.categoryCards.length}`);
  console.log(`by_prompt=${files.byPrompt.length}/${db.byPrompt.length}`);
  console.log(`history snapshots=${filesHistory.length}/${dbHistory.length}`);
  console.log(`prompt trend series=${filesPromptTrend.size}/${dbPromptTrend.size}`);
  console.log(`h2h trend keys=${Object.keys(filesH2H).length}/${Object.keys(dbH2H).length}`);
  console.log(`comp trend keys=${Object.keys(filesComp).length}/${Object.keys(dbComp).length}`);

  if (diffs.length > 0) {
    console.error("\nDiffs:");
    for (const diff of diffs.slice(0, 50)) {
      console.error(`- ${diff.key}: files=${JSON.stringify(diff.files)} db=${JSON.stringify(diff.db)}`);
    }
    if (diffs.length > 50) console.error(`... ${diffs.length - 50} more`);
    process.exit(1);
  }

  console.log("✓ files/db current run parity OK");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
