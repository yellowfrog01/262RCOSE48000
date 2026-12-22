#!/usr/bin/env tsx
/**
 * brand_config.json -> Supabase brands 기본 정보 시드.
 *
 *   tsx scripts/brands-seed.ts --import all --dry-run
 *   tsx scripts/brands-seed.ts --import example_clinic
 *   tsx scripts/brands-seed.ts --verify all
 *   tsx scripts/brands-seed.ts --archive-inactive --dry-run
 *   tsx scripts/brands-seed.ts --archive-inactive --confirm-archive slug_a,slug_b
 *
 * 기본 all 대상은 brands/<slug>/results/가 있는 브랜드만이다.
 * 비어 있지 않은 DB 컬럼은 덮지 않는다.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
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

import { brandsRoots, isValidSlug } from "../lib/paths";
import { getServiceClient, supabaseEnabled } from "../lib/supabase";
import { cleanKeywords, normDomain } from "../lib/brands/settings";
import { readCompetitorsFromFile } from "../lib/brands/competitors";

type BrandSeed = {
  slug: string;
  name: string;
  name_variants: string[];
  domains: string[];
  category: string | null;
  brand_url: string | null;
  brand_keywords: string[];
  file_path: string;
};

type BrandRow = {
  slug?: string | null;
  name?: string | null;
  name_variants?: string[] | null;
  domains?: string[] | null;
  category?: string | null;
  brand_url?: string | null;
  brand_keywords?: string[] | null;
  status?: string | null;
  latest_published_run_id?: string | null;
};

function fail(msg: string): never {
  console.error("✗", msg);
  process.exit(1);
}

function nonEmptyText(value: unknown): boolean {
  return String(value ?? "").trim().length > 0;
}

function nonEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

function uniqueText(values: unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values.flatMap((v) => (Array.isArray(v) ? v : [v]))) {
    const text = String(value ?? "").trim();
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

function domainsFrom(values: unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values.flatMap((v) => (Array.isArray(v) ? v : [v]))) {
    const domain = normDomain(value);
    if (!domain || seen.has(domain)) continue;
    seen.add(domain);
    out.push(domain);
  }
  return out;
}

async function brandConfigPath(slug: string): Promise<string | null> {
  for (const root of brandsRoots()) {
    const candidate = path.join(root, slug, "brand_config.json");
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

async function readJson(p: string): Promise<Record<string, unknown>> {
  return JSON.parse(await fsp.readFile(p, "utf8")) as Record<string, unknown>;
}

async function listBrandsWithResults(): Promise<string[]> {
  for (const root of brandsRoots()) {
    if (!fs.existsSync(root)) continue;
    const entries = await fsp.readdir(root, { withFileTypes: true });
    const slugs: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidSlug(entry.name)) continue;
      if (
        fs.existsSync(path.join(root, entry.name, "brand_config.json")) &&
        fs.existsSync(path.join(root, entry.name, "results"))
      ) {
        slugs.push(entry.name);
      }
    }
    if (slugs.length) return slugs.sort();
  }
  return [];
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
    .map((row) => String(row.slug ?? "").trim())
    .filter((slug) => isValidSlug(slug));
}

async function seedFromFile(slug: string): Promise<BrandSeed> {
  const p = await brandConfigPath(slug);
  if (!p) throw new Error(`brand_config.json not found: ${slug}`);
  const cfg = await readJson(p);
  const brandUrl = normDomain(cfg.brand_url) ?? normDomain(cfg.url) ?? null;
  const keywords = cleanKeywords(cfg.brand_keywords);
  const name = String(cfg.brand_name ?? cfg.name ?? slug).trim() || slug;
  return {
    slug,
    name,
    name_variants: uniqueText([cfg.brand_name, cfg.brand_name_en, keywords]),
    domains: domainsFrom([brandUrl, cfg.brand_url, cfg.url, cfg.domains, cfg.official_domains]),
    category: String(cfg.product_category ?? cfg.category ?? "").trim() || null,
    brand_url: brandUrl,
    brand_keywords: keywords,
    file_path: p,
  };
}

function buildPatch(existing: BrandRow | null, seed: BrandSeed): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (!existing || !nonEmptyText(existing.name)) patch.name = seed.name;
  if (!existing || !nonEmptyArray(existing.name_variants)) patch.name_variants = seed.name_variants;
  if (!existing || !nonEmptyArray(existing.domains)) patch.domains = seed.domains;
  if (!existing || !nonEmptyText(existing.category)) patch.category = seed.category;
  if (!existing || !nonEmptyText(existing.brand_url)) patch.brand_url = seed.brand_url;
  if (!existing || !nonEmptyArray(existing.brand_keywords)) patch.brand_keywords = seed.brand_keywords;
  if (!existing) {
    patch.slug = seed.slug;
    patch.status = "active";
  }
  return patch;
}

async function readBrandRow(slug: string): Promise<BrandRow | null> {
  const { data, error } = await getServiceClient()
    .from("brands")
    .select("slug,name,name_variants,domains,category,brand_url,brand_keywords,status,latest_published_run_id")
    .eq("slug", slug)
    .maybeSingle();
  if (error) throw error;
  return data as BrandRow | null;
}

async function auditRunCount(slug: string): Promise<number> {
  const { count, error } = await getServiceClient()
    .from("audit_runs")
    .select("run_id", { count: "exact", head: true })
    .eq("brand_slug", slug);
  if (error) throw error;
  return count ?? 0;
}

async function archiveInactiveBrands(dryRun: boolean, confirmed: string[]): Promise<void> {
  const { data, error } = await getServiceClient()
    .from("brands")
    .select("slug,status,latest_published_run_id")
    .order("slug", { ascending: true });
  if (error) throw error;

  const targets: string[] = [];
  for (const row of data ?? []) {
    const slug = String(row.slug ?? "").trim();
    if (!isValidSlug(slug)) continue;
    if (String(row.status ?? "") === "archived") continue;
    if (row.latest_published_run_id) continue;
    if ((await auditRunCount(slug)) === 0) targets.push(slug);
  }

  console.log(`▶ archive-inactive${dryRun ? " dry-run" : ""}: ${targets.length}개`);
  if (targets.length) {
    for (const slug of targets) console.log(`  - ${slug}`);
  }
  if (dryRun || targets.length === 0) return;

  const expected = [...targets].sort();
  const confirmation = Array.from(new Set(confirmed)).sort();
  if (
    confirmation.length !== expected.length ||
    confirmation.some((slug, index) => slug !== expected[index])
  ) {
    fail(
      "archive 대상이 dry-run 결과와 정확히 일치해야 합니다. " +
        `--confirm-archive ${expected.join(",")}`,
    );
  }

  const { error: updateError } = await getServiceClient()
    .from("brands")
    .update({ status: "archived" })
    .in("slug", targets);
  if (updateError) throw updateError;
  console.log(`archived: ${targets.length}`);
}

async function importBrand(slug: string, dryRun: boolean) {
  const seed = await seedFromFile(slug);
  const existing = await readBrandRow(slug);
  const patch = buildPatch(existing, seed);
  const changed = Object.keys(patch).filter((key) => key !== "slug" && key !== "status");
  if (dryRun) {
    console.log(`  ${slug}: ${changed.length ? changed.join(",") : "no-op"} (dry-run)`);
    return;
  }
  if (!changed.length && existing) {
    console.log(`  ${slug}: no-op`);
    return;
  }
  const { error } = existing
    ? await getServiceClient().from("brands").update(patch).eq("slug", slug)
    : await getServiceClient().from("brands").insert({
        slug,
        name: seed.name,
        name_variants: seed.name_variants,
        domains: seed.domains,
        category: seed.category,
        brand_url: seed.brand_url,
        brand_keywords: seed.brand_keywords,
        status: "active",
      });
  if (error) throw error;
  console.log(`  ${slug}: seeded ${changed.join(",") || "new row"}`);
}

async function dbCompetitorCount(slug: string): Promise<number> {
  const { count, error } = await getServiceClient()
    .from("competitors")
    .select("id", { count: "exact", head: true })
    .eq("brand_slug", slug);
  if (error) throw error;
  return count ?? 0;
}

function countMismatch(a: unknown, b: unknown): boolean {
  return Number(a) !== Number(b);
}

async function verifyBrand(slug: string): Promise<boolean> {
  const seed = await seedFromFile(slug);
  const db = await readBrandRow(slug);
  const fileCompetitors = await readCompetitorsFromFile(slug);
  const dbCompetitors = await dbCompetitorCount(slug);
  const dbKeywords = Array.isArray(db?.brand_keywords) ? db.brand_keywords : [];
  const dbUrl = normDomain(db?.brand_url);
  const urlOk = (seed.brand_url ?? "") === (dbUrl ?? "");
  const kwOk = seed.brand_keywords.length === dbKeywords.length;
  const compOk = fileCompetitors.length === dbCompetitors;
  const ok = urlOk && kwOk && compOk;
  const mark = ok ? "OK" : "DIFF";
  console.log(
    [
      mark.padEnd(4),
      slug.padEnd(28),
      `url ${seed.brand_url ?? "-"} -> ${dbUrl ?? "-"}`,
      `kw ${seed.brand_keywords.length}/${dbKeywords.length}`,
      `comp ${fileCompetitors.length}/${dbCompetitors}`,
      countMismatch(seed.brand_keywords.length, dbKeywords.length) ? "keywords" : "",
      countMismatch(fileCompetitors.length, dbCompetitors) ? "competitors" : "",
    ].filter(Boolean).join(" | "),
  );
  return ok;
}

async function main() {
  const argv = process.argv.slice(2);
  const importIdx = argv.indexOf("--import");
  const verifyIdx = argv.indexOf("--verify");
  const archiveMode = argv.includes("--archive-inactive");
  const dryRun = argv.includes("--dry-run");
  const confirmIdx = argv.indexOf("--confirm-archive");
  const confirmedArchives = confirmIdx >= 0
    ? String(argv[confirmIdx + 1] ?? "").split(",").map((slug) => slug.trim()).filter(Boolean)
    : [];
  const includeArchived = argv.includes("--include-archived");
  const mode = archiveMode ? "archive" : importIdx >= 0 ? "import" : verifyIdx >= 0 ? "verify" : null;
  const target = (importIdx >= 0 ? argv[importIdx + 1] : argv[verifyIdx + 1]) ?? "";

  if (!supabaseEnabled()) fail("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 미설정");
  if (mode === "archive") {
    await archiveInactiveBrands(dryRun, confirmedArchives);
    return;
  }
  if (!mode || !target) {
    fail("사용법: --import <brand|all> [--dry-run] | --verify <brand|all> [--include-archived] | --archive-inactive --dry-run | --archive-inactive --confirm-archive <slug,...>");
  }
  if (target !== "all" && !isValidSlug(target)) fail(`invalid brand slug: ${target}`);

  const brands = target === "all"
    ? mode === "verify"
      ? await listDbBrands(includeArchived)
      : await listBrandsWithResults()
    : [target];
  if (!brands.length) fail("대상 브랜드 없음");

  console.log(`▶ brands ${mode}${dryRun ? " dry-run" : ""}: ${brands.length}개`);
  let okCount = 0;
  for (const brand of brands) {
    try {
      if (mode === "import") {
        await importBrand(brand, dryRun);
      } else if (await verifyBrand(brand)) {
        okCount++;
      }
    } catch (e) {
      console.error(`  ✗ ${brand}: ${e instanceof Error ? e.message : JSON.stringify(e)}`);
    }
  }
  if (mode === "verify") {
    console.log(`verify: ${okCount}/${brands.length} OK`);
    if (okCount !== brands.length) process.exitCode = 1;
  }
}

main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
