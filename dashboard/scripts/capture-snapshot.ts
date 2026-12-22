#!/usr/bin/env tsx
/**
 * 현재 brands/<slug>/results/dashboard/ 의 산출물을
 * brands/<slug>/results/history/<timestamp>/ 로 박제.
 *
 * 정기 보고용 — 매 감사 끝나고 실행하면 회차별 비교 데이터가 누적.
 *   tsx scripts/capture-snapshot.ts --brand example_clinic
 *   tsx scripts/capture-snapshot.ts --brand example_clinic --timestamp 20260524-180000
 *
 * audit_metadata.json 의 audit_end 시각이 있으면 그것을 timestamp로 사용 (재실행 안전).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { finalCitationsForRawResponse } from "../lib/citations/source-observations";
import { loadCitationSummary } from "../lib/citations";
import { ENGINE_ORDER } from "../lib/engines";

const DASHBOARD_FILES = [
  "category_cards.csv",
  "comp_only_brand_ranking.json",
  "comp_only_by_competitor.csv",
  "h2h_by_competitor.csv",
  "neutral_brand_ranking.json",
  "neutral_by_subcategory.csv",
  "by_prompt.csv",
  "by_prompt_type.csv",
  "summary.json",
];

interface Args {
  brand: string;
  timestamp?: string;
  force?: boolean;
}

function parseArgs(): Args {
  const args = process.argv.slice(2);
  const out: Partial<Args> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--brand") out.brand = args[++i];
    else if (a === "--timestamp") out.timestamp = args[++i];
    else if (a === "--force") out.force = true;
  }
  if (!out.brand) {
    console.error("usage: capture-snapshot --brand <slug> [--timestamp YYYYMMDD-HHMMSS] [--force]");
    process.exit(2);
  }
  return out as Args;
}

// audit_metadata.audit_end (ISO) → "YYYYMMDD-HHMMSS"
function toCompactTimestamp(iso: string | undefined): string {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return toCompactTimestamp(undefined);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

async function readJsonSafe<T = unknown>(p: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(p, "utf8")) as T;
  } catch {
    return null;
  }
}

async function copyIfExists(src: string, dst: string): Promise<boolean> {
  try {
    await fs.copyFile(src, dst);
    return true;
  } catch {
    return false;
  }
}

// CSV → records (간단 파서; PapaParse 없이 capture 전용)
async function readCardsCsv(p: string): Promise<Record<string, string>[]> {
  let text = "";
  try {
    text = await fs.readFile(p, "utf8");
  } catch {
    return [];
  }
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const header = lines[0].split(",");
  return lines.slice(1).map((line) => {
    // 단순 분리 — quoted comma는 cards/rankings에 거의 없음
    const cells = line.split(",");
    const obj: Record<string, string> = {};
    header.forEach((h, i) => {
      obj[h.trim()] = (cells[i] ?? "").trim();
    });
    return obj;
  });
}

// 회차별 도메인 인용 추이용 — raw_responses.json 에서 도메인 인용수를 집계해 박제.
// (citations 엔진을 import 하면 "@/" alias 때문에 tsx 에서 깨질 수 있어 자체 집계로 유지)
async function tallyCitedDomains(
  resultsDir: string,
  topN = 15,
): Promise<{ total: number; domains: { domain: string; count: number }[] } | null> {
  const raw = await readJsonSafe<Array<{
    observation_contract_version?: string;
    source_observations?: { url?: string; title?: string; stage?: string }[];
    citations?: { url?: string; title?: string }[];
  }>>(
    path.join(resultsDir, "raw_responses.json"),
  );
  if (!Array.isArray(raw)) return null;
  const counts = new Map<string, number>();
  let total = 0;
  for (const row of raw) {
    for (const c of finalCitationsForRawResponse(row)) {
      let host = "";
      try {
        host = new URL(c.url).hostname.toLowerCase().replace(/^m\./, "").replace(/^www\./, "");
      } catch {
        /* skip bad url */
      }
      if (!host) continue;
      total++;
      counts.set(host, (counts.get(host) ?? 0) + 1);
    }
  }
  const domains = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, topN)
    .map(([domain, count]) => ({ domain, count }));
  return { total, domains };
}

interface RankingRow {
  rank: number;
  brand: string;
  share: number;
  is_ours: boolean;
}

interface RankingFile {
  rows?: RankingRow[];
  our_brand_rank?: number | null;
}

async function buildSnapshot(brand: string, dashboardDir: string, timestamp: string) {
  const auditMeta = await readJsonSafe<Record<string, unknown>>(
    path.join(dashboardDir, "..", "audit_metadata.json"),
  );
  const summary = await readJsonSafe<Record<string, unknown>>(
    path.join(dashboardDir, "summary.json"),
  );
  const cards = await readCardsCsv(path.join(dashboardDir, "category_cards.csv"));
  const neutralRanking = await readJsonSafe<RankingFile>(
    path.join(dashboardDir, "neutral_brand_ranking.json"),
  );
  const compRanking = await readJsonSafe<RankingFile>(
    path.join(dashboardDir, "comp_only_brand_ranking.json"),
  );

  const brandName =
    (summary?.brand_name as string | undefined) ||
    (auditMeta?.brand_name as string | undefined) ||
    brand;

  const leaders: Array<{
    category_code: string;
    brand: string;
    share: number;
    is_ours: boolean;
    our_rank: number | null;
  }> = [];
  for (const [code, file] of [
    ["NEUTRAL", neutralRanking],
    ["COMP_ONLY", compRanking],
  ] as const) {
    const top = file?.rows?.[0];
    if (top) {
      leaders.push({
        category_code: code,
        brand: top.brand,
        share: top.share,
        is_ours: top.is_ours,
        our_rank: file?.our_brand_rank ?? null,
      });
    }
  }

  return {
    timestamp,
    brand_name: brandName,
    audit_metadata: auditMeta || {},
    summary: summary || {},
    category_cards: cards.map((c) => ({
      category_code: c.category_code,
      primary_metric_value: Number(c.primary_metric_value) || 0,
      primary_metric_count: Number(c.primary_metric_count) || 0,
      effective_primary_value: Number(c.effective_primary_value) || 0,
      effective_primary_count: Number(c.effective_primary_count) || 0,
      effective_denom: Number(c.effective_denom) || 0,
      secondary_metric_value: Number(c.secondary_metric_value) || 0,
      extra_metric_value: c.extra_metric_value || "",
      // W2: 패널 보정 델타의 분산 전파용 — 분모·질문-군집 유효표본을 함께 박제.
      // (구 스냅샷엔 없어서 lib/report/panel.ts 가 현재 회차 분모로 폴백)
      primary_metric_denom: Number(c.primary_metric_denom) || null,
      primary_metric_n_eff: Number(c.primary_metric_n_eff) || null,
      effective_n_eff: Number(c.effective_n_eff) || null,
    })),
    leaders,
  };
}

async function main() {
  const args = parseArgs();
  // brands 경로 — repo 루트의 brands/ 가 1차, dashboard/brands/ 가 2차 (Vercel 빌드용)
  const candidates = [
    path.resolve(__dirname, "..", "..", "brands", args.brand, "results", "dashboard"),
    path.resolve(__dirname, "..", "brands", args.brand, "results", "dashboard"),
  ];
  let dashboardDir: string | null = null;
  for (const c of candidates) {
    try {
      const st = await fs.stat(c);
      if (st.isDirectory()) {
        dashboardDir = c;
        break;
      }
    } catch {
      /* try next */
    }
  }
  if (!dashboardDir) {
    console.error(`brand not found: ${args.brand}`);
    console.error("searched:", candidates.join("\n  "));
    process.exit(1);
  }

  // timestamp 결정
  let timestamp = args.timestamp;
  if (!timestamp) {
    const meta = await readJsonSafe<{ audit_end?: string }>(
      path.join(dashboardDir, "..", "audit_metadata.json"),
    );
    timestamp = toCompactTimestamp(meta?.audit_end);
  }

  // 대상 디렉토리
  const historyRoot = path.join(dashboardDir, "..", "history");
  const targetDir = path.join(historyRoot, timestamp);
  const snapshotPath = path.join(targetDir, "snapshot.json");

  // 이미 있으면 --force 없이는 skip
  try {
    await fs.stat(snapshotPath);
    if (!args.force) {
      console.log(`already exists: ${snapshotPath} (use --force to overwrite)`);
      process.exit(0);
    }
  } catch {
    /* doesn't exist — proceed */
  }

  // self-snapshot 경고 — 현재 audit_end와 동일 timestamp 라면 다음 audit 전에는
  // dashboard에서 "직전 회차 = 현재 회차" 비교가 무의미. R3-A 의 loadHistory 가드와 짝.
  const currentMeta = await readJsonSafe<{ audit_end?: string }>(
    path.join(dashboardDir, "..", "audit_metadata.json"),
  );
  if (currentMeta?.audit_end) {
    const currentCompact = toCompactTimestamp(currentMeta.audit_end);
    if (currentCompact === timestamp) {
      console.warn(
        `⚠ self-snapshot: this snapshot's timestamp (${timestamp}) matches the current audit_end.`,
      );
      console.warn(
        `  dashboard will hide this snapshot from "직전 회차" comparison until the next audit.`,
      );
    }
  }

  await fs.mkdir(path.join(targetDir, "dashboard"), { recursive: true });

  // dashboard 산출물 복사 — snapshot picker가 history/<ts>/dashboard/ 에서 읽음
  let copied = 0;
  for (const f of DASHBOARD_FILES) {
    const ok = await copyIfExists(
      path.join(dashboardDir, f),
      path.join(targetDir, "dashboard", f),
    );
    if (ok) copied++;
  }

  // 엔진별 대시보드(dashboard_<engine>) 폴더들도 감지하여 복사
  for (const eng of ENGINE_ORDER) {
    const srcEngDir = path.join(dashboardDir, "..", `dashboard_${eng}`);
    const dstEngDir = path.join(targetDir, `dashboard_${eng}`);
    try {
      const st = await fs.stat(srcEngDir);
      if (st.isDirectory()) {
        await fs.mkdir(dstEngDir, { recursive: true });
        for (const f of DASHBOARD_FILES) {
          await copyIfExists(path.join(srcEngDir, f), path.join(dstEngDir, f));
        }
      }
    } catch {
      // 생략
    }
  }

  // snapshot.json — delta 계산용 metric 박제
  const snapshot = await buildSnapshot(args.brand, dashboardDir, timestamp);
  await fs.writeFile(snapshotPath, JSON.stringify(snapshot, null, 2), "utf8");

  // citation_trend.json — 회차별 도메인/브랜드 인용 추이용 (raw 소실 대비 카운트 박제)
  let trendInfo = "skip (no raw)";
  const tally = await tallyCitedDomains(path.join(dashboardDir, ".."));
  if (tally) {
    // 브랜드별 인용(넓은 귀속) — loadCitationSummary 재사용. 실패해도 도메인 추이는 유지.
    let brands: { brand: string; count: number }[] = [];
    try {
      const summary = await loadCitationSummary(path.join(dashboardDir, ".."));
      if (summary) brands = summary.brandCitations.map((b) => ({ brand: b.brand, count: b.count }));
    } catch {
      // 브랜드 tally 실패 — 무시
    }
    await fs.writeFile(
      path.join(targetDir, "citation_trend.json"),
      JSON.stringify({ timestamp, total: tally.total, domains: tally.domains, brands }, null, 2),
      "utf8",
    );
    trendInfo = `${tally.domains.length} domains / ${brands.length} brands / ${tally.total} citations`;
  }

  console.log(`captured ${args.brand} → ${timestamp}`);
  console.log(`  files copied: ${copied}/${DASHBOARD_FILES.length}`);
  console.log(`  snapshot:     ${snapshotPath}`);
  console.log(`  citation_trend: ${trendInfo}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
