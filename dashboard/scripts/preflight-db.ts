#!/usr/bin/env tsx
/**
 * DATA_BACKEND=db 전환 전 점검.
 *
 *   tsx scripts/preflight-db.ts --brand sparta_club
 *   tsx scripts/preflight-db.ts --brand all [--include-archived]
 *   tsx scripts/preflight-db.ts sparta_club
 */
import fs from "node:fs";
import path from "node:path";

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

import { isValidSlug } from "../lib/paths";
import { getServiceClient, supabaseEnabled } from "../lib/supabase";

type BrandRow = {
  slug: string;
  status: string | null;
  brand_url: string | null;
  brand_keywords: string[] | null;
  latest_published_run_id: string | null;
};

function fail(msg: string): never {
  console.error("✗", msg);
  process.exit(1);
}

function parseTarget(argv: string[]): string {
  const brandIdx = argv.indexOf("--brand");
  if (brandIdx >= 0) return argv[brandIdx + 1] ?? "";
  if (argv.includes("--all")) return "all";
  return argv[0] ?? "";
}

async function listDbBrands(includeArchived: boolean): Promise<string[]> {
  let query = getServiceClient()
    .from("brands")
    .select("slug,status")
    .order("slug", { ascending: true });
  if (!includeArchived) query = query.eq("status", "active");
  const { data, error } = await query;
  if (error) throw error;
  return (data ?? [])
    .map((row: any) => String(row.slug ?? "").trim())
    .filter((slug) => isValidSlug(slug));
}

async function scalarCount(table: string, filters: Record<string, string>): Promise<number> {
  let query = getServiceClient().from(table).select("id", { count: "exact", head: true });
  for (const [column, value] of Object.entries(filters)) {
    query = query.eq(column, value);
  }
  const { count, error } = await query;
  if (error) throw error;
  return count ?? 0;
}

async function metricScopes(runId: string): Promise<string[]> {
  const { data, error } = await getServiceClient()
    .from("run_metrics")
    .select("scope")
    .eq("run_id", runId)
    .order("scope");
  if (error) throw error;
  return (data ?? []).map((row: any) => String(row.scope));
}

async function historyCount(slug: string): Promise<number> {
  const { count, error } = await getServiceClient()
    .from("audit_runs")
    .select("run_id", { count: "exact", head: true })
    .eq("brand_slug", slug)
    .eq("status", "published");
  if (error) throw error;
  return count ?? 0;
}

async function checkBrand(slug: string): Promise<boolean> {
  const { data, error } = await getServiceClient()
    .from("brands")
    .select("slug,status,brand_url,brand_keywords,latest_published_run_id")
    .eq("slug", slug)
    .maybeSingle();
  if (error) throw error;
  const row = data as BrandRow | null;
  const latest = row?.latest_published_run_id ?? null;
  const scopes = latest ? await metricScopes(latest) : [];
  const competitors = await scalarCount("competitors", { brand_slug: slug });
  const runs = await historyCount(slug);
  const okLatest = Boolean(latest);
  const okMetrics = scopes.length > 0;
  const okUrl = Boolean(row?.brand_url);
  const okKeywords = Array.isArray(row?.brand_keywords) && row.brand_keywords.length > 0;
  const okCompetitors = competitors > 0;
  const ok = okLatest && okMetrics && okUrl && okKeywords && okCompetitors;
  console.log(
    [
      (ok ? "GREEN" : "CHECK").padEnd(5),
      slug.padEnd(28),
      `status=${row?.status ?? "-"}`,
      `latest=${latest ?? "-"}`,
      `scopes=${scopes.join(",") || "-"}`,
      `runs=${runs}`,
      `url=${okUrl ? "ok" : "missing"}`,
      `kw=${row?.brand_keywords?.length ?? 0}`,
      `competitors=${competitors}`,
    ].join(" | "),
  );
  return ok;
}

async function main() {
  const argv = process.argv.slice(2);
  const target = parseTarget(argv);
  const includeArchived = argv.includes("--include-archived");
  if (!target) fail("사용법: tsx scripts/preflight-db.ts [--brand] <brand|all>");
  if (!supabaseEnabled()) fail("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 미설정");
  if (target !== "all" && !isValidSlug(target)) fail(`invalid brand slug: ${target}`);
  const brands = target === "all" ? await listDbBrands(includeArchived) : [target];
  if (!brands.length) fail("대상 브랜드 없음");
  let green = 0;
  for (const brand of brands) {
    try {
      if (await checkBrand(brand)) green++;
    } catch (e) {
      console.error(`ERROR | ${brand} | ${e instanceof Error ? e.message : e}`);
    }
  }
  console.log(`preflight green=${green}/${brands.length}`);
  // Deployment gate: one healthy brand must not hide failures in the rest.
  if (green !== brands.length) process.exitCode = 1;
}

main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
