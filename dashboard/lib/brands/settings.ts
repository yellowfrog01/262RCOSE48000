// 자사 브랜드 설정(도메인 + 추적 키워드) 데이터 액세스.
// 정본은 Supabase brands 테이블, env 미설정 시 brand_config.json 폴백.
//
// competitors.ts 와 동일한 구조: data.ts(읽기 오버레이) / config API(쓰기) / scripts(동기화) 공용.
// brand_name / brand_name_en / product_category 등도 db 모드에서는 brands 행을 정본으로 본다.
// 이 모듈은 brand_url + brand_keywords 읽기/쓰기를 담당한다.
import path from "node:path";
import fs from "node:fs/promises";
import { cache as reactCache } from "react";
import { brandsRoots, isValidSlug } from "../paths";
import { ownedPrefixFromUrl } from "./shared-hosts";
import { supabaseEnabled, getServiceClient } from "../supabase";
import { artifactFileExists, readArtifactText } from "../runs/artifacts";
import { atomicWriteJson, withFileLock } from "../atomic-file";

function cacheForRequest<CachedFunction extends Function>(fn: CachedFunction): CachedFunction {
  return typeof reactCache === "function" ? reactCache(fn) : fn;
}

export interface BrandSettings {
  brand_url?: string;
  // 공유 호스트(블로그) 위의 자사 위치. 예: blog.naver.com/clinic
  owned_url_prefixes?: string[];
  brand_keywords: string[];
  // 자사 공식 도메인 정본(brands.domains) — 인용 소속(owned) 판정에 사용.
  domains?: string[];
}

const KEYWORDS_CAP = 50;

// brands 테이블/컬럼이 아직 없는 환경(마이그레이션 0006/0008 미적용) 식별.
function isMissingBrandsStorage(error: unknown): boolean {
  const e = error as { code?: string; message?: string };
  const msg = String(e?.message ?? "").toLowerCase();
  // 42P01: undefined_table, PGRST205: schema cache 에 테이블 없음, PGRST204: 컬럼 없음.
  return (
    e?.code === "42P01" ||
    e?.code === "PGRST205" ||
    e?.code === "PGRST204" ||
    (msg.includes("brands") && (msg.includes("does not exist") || msg.includes("schema cache"))) ||
    (msg.includes("brand_url") && msg.includes("column")) ||
    (msg.includes("brand_keywords") && msg.includes("column"))
  );
}

export function normDomain(input: unknown): string | undefined {
  const raw = String(input ?? "").trim();
  if (!raw) return undefined;
  return (
    raw
      .replace(/^https?:\/\//i, "")
      .replace(/^www\./i, "")
      .replace(/\/.*$/, "")
      .trim()
      .toLowerCase() || undefined
  );
}

export function cleanKeywords(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of input) {
    const s = String(k).trim();
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    out.push(s);
    if (out.length >= KEYWORDS_CAP) break;
  }
  return out;
}

function cleanTextList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of input) {
    const text = String(value ?? "").trim();
    if (!text || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    out.push(text);
  }
  return out;
}

function domainList(input: unknown): string[] {
  const values = Array.isArray(input) ? input : input == null ? [] : [input];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const dom = normDomain(value);
    if (!dom || seen.has(dom)) continue;
    seen.add(dom);
    out.push(dom);
  }
  return out;
}

// ── 파일 경로 / 읽기 ───────────────────────────────────────────────────────

async function brandConfigPath(slug: string): Promise<string | null> {
  for (const root of brandsRoots()) {
    const candidate = path.join(root, slug, "brand_config.json");
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // try next root
    }
  }
  const remote = path.posix.join("brands", slug, "brand_config.json");
  if (await artifactFileExists(remote)) return remote;
  return null;
}

async function readConfig(slug: string): Promise<{ p: string; config: Record<string, unknown> } | null> {
  const p = await brandConfigPath(slug);
  if (!p) return null;
  try {
    const raw = await readArtifactText(p);
    if (!raw) return null;
    const config = JSON.parse(raw) as Record<string, unknown>;
    return { p, config };
  } catch {
    return null;
  }
}

function fileSettings(config: Record<string, unknown>): BrandSettings {
  const prefixes = cleanTextList(Array.isArray(config.owned_url_prefixes) ? config.owned_url_prefixes : []);
  return {
    ...(prefixes.length ? { owned_url_prefixes: prefixes } : {}),
    // brand_url 정본, 없으면 brand_config.json 의 기존 url 키로 폴백.
    brand_url: normDomain(config.brand_url) ?? normDomain(config.url),
    brand_keywords: cleanKeywords(config.brand_keywords),
    domains: domainList([
      ...(Array.isArray(config.domains) ? config.domains : []),
      ...(Array.isArray(config.official_domains) ? config.official_domains : []),
    ]),
  };
}

function brandSeedFromFile(
  slug: string,
  config: Record<string, unknown> | null,
  settings: BrandSettings,
): Record<string, unknown> {
  const name = String(config?.brand_name ?? config?.name ?? slug).trim() || slug;
  const variants = cleanTextList([
    config?.brand_name,
    config?.brand_name_en,
    ...settings.brand_keywords,
  ]);
  const domains = domainList([
    settings.brand_url,
    config?.brand_url,
    config?.url,
    ...(Array.isArray(config?.domains) ? config?.domains : []),
  ]);
  const category = String(config?.product_category ?? config?.category ?? "").trim();
  return {
    slug,
    name,
    name_variants: variants,
    domains,
    category: category || null,
    brand_url: settings.brand_url ?? null,
    brand_keywords: settings.brand_keywords,
    status: "active",
  };
}

export async function readBrandSettingsFromFile(brand: string): Promise<BrandSettings> {
  const cfg = await readConfig(brand);
  return cfg ? fileSettings(cfg.config) : { brand_keywords: [] };
}

// Supabase(있으면) 또는 파일에서 자사 설정 읽기. Supabase 행이 없으면 파일 폴백.
async function getBrandSettingsUncached(brand: string): Promise<BrandSettings> {
  if (!isValidSlug(brand)) return { brand_keywords: [] };
  if (supabaseEnabled()) {
    try {
      const { data, error } = await getServiceClient()
        .from("brands")
        .select("brand_url, brand_keywords, domains")
        .eq("slug", brand)
        .maybeSingle();
      if (error) throw error;
      if (data) {
        const ownedPrefix = data.brand_url ? ownedPrefixFromUrl(String(data.brand_url)) : null;
        return {
          ...(ownedPrefix ? { owned_url_prefixes: [ownedPrefix] } : {}),
          brand_url: normDomain(data.brand_url),
          brand_keywords: cleanKeywords(data.brand_keywords),
          domains: domainList(Array.isArray(data.domains) ? data.domains : []),
        };
      }
      // 행 없음 — 아직 시드 전. 파일 폴백.
    } catch (e) {
      if (isMissingBrandsStorage(e)) {
        console.warn("[brand-settings] brands 설정 컬럼 없음, 파일 폴백:", e);
      } else {
        console.warn("[brand-settings] Supabase 읽기 실패, 파일 폴백:", e);
      }
    }
  }
  return readBrandSettingsFromFile(brand);
}

const getBrandSettingsForRequest = cacheForRequest(getBrandSettingsUncached);

export async function getBrandSettings(brand: string): Promise<BrandSettings> {
  return getBrandSettingsForRequest(brand);
}

// ── 쓰기 ───────────────────────────────────────────────────────────────────

async function writeFileSettings(slug: string, patch: Partial<BrandSettings>): Promise<void> {
  const p = await brandConfigPath(slug);
  if (!p) throw new Error("brand_config.json not found");
  if (!path.isAbsolute(p)) throw new Error("remote brand artifacts are read-only; use the DB backend");
  await withFileLock(p, async () => {
    const raw = await readArtifactText(p);
    if (!raw) throw new Error("brand_config.json unreadable");
    const config = JSON.parse(raw) as Record<string, unknown>;
    if ("brand_url" in patch) {
      const dom = normDomain(patch.brand_url);
      if (dom) config.brand_url = dom;
      else delete config.brand_url;
    }
    if (patch.brand_keywords) {
      config.brand_keywords = cleanKeywords(patch.brand_keywords);
    }
    await atomicWriteJson(p, config);
  });
}

// 자사 설정 갱신. brand_url 은 키가 있을 때만 변경("" → 초기화), brand_keywords 는 배열일 때만.
export async function updateBrandSettings(
  brand: string,
  patch: { brand_url?: string; brand_keywords?: string[] },
): Promise<BrandSettings> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");

  if (supabaseEnabled()) {
    const sb = getServiceClient();
    const { data: existing, error: readError } = await sb
      .from("brands")
      .select("slug, brand_url, brand_keywords")
      .eq("slug", brand)
      .maybeSingle();
    if (readError) {
      if (isMissingBrandsStorage(readError)) {
        console.warn("[brand-settings] brands 설정 컬럼 없음, 파일 폴백:", readError);
        await writeFileSettings(brand, patch);
        return readBrandSettingsFromFile(brand);
      }
      throw readError;
    }
    // 기존 행과 병합. 행이 없으면 파일 설정을 seed로 삼아 brands에 생성한다.
    const current = existing
      ? {
          brand_url: normDomain(existing.brand_url),
          brand_keywords: cleanKeywords(existing.brand_keywords),
        }
      : await readBrandSettingsFromFile(brand);
    const next: BrandSettings = {
      brand_url: "brand_url" in patch ? normDomain(patch.brand_url) : current.brand_url,
      brand_keywords: "brand_keywords" in patch ? cleanKeywords(patch.brand_keywords) : current.brand_keywords,
    };

    if (existing) {
      const { error } = await sb
        .from("brands")
        .update({
          brand_url: next.brand_url ?? null,
          brand_keywords: next.brand_keywords,
        })
        .eq("slug", brand);
      if (error) throw error;
      return next;
    }

    const cfg = await readConfig(brand);
    const { error } = await sb.from("brands").upsert(
      {
        ...brandSeedFromFile(brand, cfg?.config ?? null, next),
        brand_url: next.brand_url ?? null,
        brand_keywords: next.brand_keywords,
      },
      { onConflict: "slug" },
    );
    if (error) {
      if (isMissingBrandsStorage(error)) {
        console.warn("[brand-settings] brands 설정 컬럼 없음, 파일 폴백:", error);
        await writeFileSettings(brand, patch);
        return readBrandSettingsFromFile(brand);
      }
      throw error;
    }
    return next;
  }

  await writeFileSettings(brand, patch);
  return readBrandSettingsFromFile(brand);
}

// 정본(Supabase) → brand_config.json 으로 내보내기 (파이썬 파이프라인이 읽기 전 호출).
export async function exportBrandSettingsToConfig(
  brand: string,
): Promise<{ brand_url: string | null; brand_keywords: number }> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
  const s = await getBrandSettings(brand);
  await writeFileSettings(brand, { brand_url: s.brand_url ?? "", brand_keywords: s.brand_keywords });
  return { brand_url: s.brand_url ?? null, brand_keywords: s.brand_keywords.length };
}
