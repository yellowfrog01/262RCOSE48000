// 경쟁자 데이터 액세스 — 정본은 Supabase, env 미설정 시 brand_config.json 파일 폴백.
//
// Supabase 모드: competitors / dismissed_competitors 테이블 (supabase/migrations/0001).
// 파일 폴백   : brands/<slug>/brand_config.json 의 competitors[],
//              brands/<slug>/results/competitor_review.json 의 dismissed[].
//
// 중복 판정은 양쪽 모두 소문자(lower(name)) 기준으로 통일.
// 이 모듈은 data.ts(읽기 오버레이) / API route(쓰기) / scripts(동기화)가 공용으로 사용.
// data.ts 를 import 하지 않음(순환 방지) — 경로 해석을 자체 보유.
import path from "node:path";
import fs from "node:fs/promises";
import { cache as reactCache } from "react";
import { brandsRoots, isValidSlug } from "../paths";
import { supabaseEnabled, getServiceClient } from "../supabase";
import { artifactFileExists, readArtifactText } from "../runs/artifacts";
import { atomicWriteJson, withFileLock } from "../atomic-file";

function cacheForRequest<CachedFunction extends Function>(fn: CachedFunction): CachedFunction {
  return typeof reactCache === "function" ? reactCache(fn) : fn;
}

export interface Competitor {
  name: string;
  keywords: string[];
  source?: string;
  domains: string[];
}

// 도메인 1개 정규화 — 스킴/경로/공백 제거 후 호스트만 보관(빈 값이면 undefined).
function normDomain(input: unknown): string | undefined {
  const raw = String(input ?? "").trim();
  if (!raw) return undefined;
  return raw
    .replace(/^https?:\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/\/.*$/, "")
    .trim()
    .toLowerCase() || undefined;
}

// 도메인 목록 정규화 — 배열 또는 단일(레거시 domain) 모두 수용, 중복 제거.
function normDomains(input: unknown): string[] {
  const list = Array.isArray(input) ? input : input == null ? [] : [input];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const d of list) {
    const v = normDomain(d);
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

const KEYWORDS_CAP = 50;

// domain 컬럼이 아직 없는 환경(마이그레이션 0003 미적용)에서 나는 에러 식별.
function isMissingDomainColumn(error: unknown): boolean {
  const e = error as { code?: string; message?: string };
  const msg = String(e?.message ?? "").toLowerCase();
  return e?.code === "PGRST204" || (msg.includes("domain") && msg.includes("column"));
}

function normName(s: string): string {
  return s.trim().toLowerCase();
}

function cleanKeywords(input: unknown): string[] {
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

// ── 파일 경로 해석 (route.ts 와 동일 규칙, brandsRoots 스캔) ──────────────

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

async function reviewPath(slug: string): Promise<string | null> {
  for (const root of brandsRoots()) {
    const dir = path.join(root, slug, "results");
    try {
      const stat = await fs.stat(dir);
      if (stat.isDirectory()) return path.join(dir, "competitor_review.json");
    } catch {
      // try next root
    }
  }
  const remote = path.posix.join("brands", slug, "results", "competitor_review.json");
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

function configCompetitors(config: Record<string, unknown>): Competitor[] {
  const arr = Array.isArray(config.competitors) ? config.competitors : [];
  return (arr as Array<Record<string, unknown>>)
    .map((c) => ({
      name: String(c?.name ?? "").trim(),
      keywords: cleanKeywords(c?.keywords),
      domains: normDomains(c?.domains ?? c?.domain),
    }))
    .filter((c) => c.name);
}

// ── 읽기 ─────────────────────────────────────────────────────────────────

async function getCompetitorsUncached(brand: string): Promise<Competitor[]> {
  if (!isValidSlug(brand)) return [];
  if (supabaseEnabled()) {
    try {
      // select("*") — domain 컬럼이 아직 없어도(마이그레이션 전) 안전하게 동작.
      const { data, error } = await getServiceClient()
        .from("competitors")
        .select("*")
        .eq("brand_slug", brand)
        .order("created_at", { ascending: true });
      if (error) throw error;
      return (data ?? []).map((r) => ({
        name: String(r.name ?? "").trim(),
        keywords: cleanKeywords(r.keywords),
        source: r.source ? String(r.source) : undefined,
        domains: normDomains(r.domains ?? r.domain),
      })).filter((c) => c.name);
    } catch (e) {
      console.warn("[competitors] Supabase 읽기 실패, 파일 폴백:", e);
    }
  }
  const cfg = await readConfig(brand);
  return cfg ? configCompetitors(cfg.config) : [];
}

const getCompetitorsForRequest = cacheForRequest(getCompetitorsUncached);

export async function getCompetitors(brand: string): Promise<Competitor[]> {
  return getCompetitorsForRequest(brand);
}

export async function getDismissed(brand: string): Promise<string[]> {
  if (!isValidSlug(brand)) return [];
  if (supabaseEnabled()) {
    try {
      const { data, error } = await getServiceClient()
        .from("dismissed_competitors")
        .select("name")
        .eq("brand_slug", brand);
      if (error) throw error;
      return (data ?? []).map((r) => String(r.name)).filter(Boolean);
    } catch (e) {
      console.warn("[competitors] Supabase dismissed 읽기 실패, 파일 폴백:", e);
    }
  }
  const p = await reviewPath(brand);
  if (!p) return [];
  try {
    const raw = await readArtifactText(p);
    if (!raw) return [];
    const data = JSON.parse(raw);
    return Array.isArray(data?.dismissed) ? data.dismissed.map(String) : [];
  } catch {
    return [];
  }
}

// 파일에서 직접 읽기 (--import 시드용 — Supabase 가 아닌 JSON 원본을 읽어야 할 때).
export async function readCompetitorsFromFile(brand: string): Promise<Competitor[]> {
  const cfg = await readConfig(brand);
  return cfg ? configCompetitors(cfg.config) : [];
}

export async function readDismissedFromFile(brand: string): Promise<string[]> {
  const p = await reviewPath(brand);
  if (!p) return [];
  try {
    const raw = await readArtifactText(p);
    if (!raw) return [];
    const data = JSON.parse(raw);
    return Array.isArray(data?.dismissed) ? data.dismissed.map(String) : [];
  } catch {
    return [];
  }
}

// ── 쓰기: 파일 폴백 헬퍼 ──────────────────────────────────────────────────

function serializedCompetitors(competitors: Competitor[]): Array<Record<string, unknown>> {
  return competitors.map((c) =>
    c.domains.length
      ? { name: c.name, keywords: c.keywords, domains: c.domains }
      : { name: c.name, keywords: c.keywords },
  );
}

async function mutateConfigCompetitors<T>(
  slug: string,
  mutate: (current: Competitor[]) => { next: Competitor[]; result: T },
): Promise<T> {
  const p = await brandConfigPath(slug);
  if (!p) throw new Error("brand_config.json not found");
  if (!path.isAbsolute(p)) throw new Error("remote competitor artifacts are read-only; use the DB backend");
  return withFileLock(p, async () => {
    const raw = await readArtifactText(p);
    if (!raw) throw new Error("brand_config.json unreadable");
    const config = JSON.parse(raw) as Record<string, unknown>;
    const { next, result } = mutate(configCompetitors(config));
    config.competitors = serializedCompetitors(next);
    await atomicWriteJson(p, config);
    return result;
  });
}

async function writeConfigCompetitors(slug: string, competitors: Competitor[]): Promise<void> {
  await mutateConfigCompetitors(slug, () => ({ next: competitors, result: undefined }));
}

async function mutateDismissed<T>(
  slug: string,
  mutate: (current: string[]) => { next: string[]; result: T },
): Promise<T> {
  const p = await reviewPath(slug);
  if (!p) throw new Error("results dir not found");
  if (!path.isAbsolute(p)) throw new Error("remote review artifacts are read-only; use the DB backend");
  return withFileLock(p, async () => {
    let current: string[] = [];
    try {
      const raw = await readArtifactText(p);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed?.dismissed)) {
          throw new Error("competitor_review.json dismissed must be an array");
        }
        current = parsed.dismissed.map(String);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error;
    }
    const { next, result } = mutate(current);
    await atomicWriteJson(p, { dismissed: next });
    return result;
  });
}

async function writeDismissed(slug: string, names: string[]): Promise<void> {
  await mutateDismissed(slug, () => ({ next: names, result: undefined }));
}

// ── 쓰기: 경쟁자 CRUD ─────────────────────────────────────────────────────

export async function addCompetitor(
  brand: string,
  name: string,
  keywords: string[],
  source = "manual",
  domains?: string[],
): Promise<{ added: boolean }> {
  const cleanName = name.trim();
  if (!cleanName) throw new Error("missing name");
  const kws = cleanKeywords(keywords);
  const doms = normDomains(domains);

  if (supabaseEnabled()) {
    const sb = getServiceClient();
    // 중복(소문자) 체크 — unique index 가 보장하지만 added 플래그 위해 선조회.
    const { data: existing } = await sb
      .from("competitors")
      .select("id")
      .eq("brand_slug", brand)
      .ilike("name", cleanName);
    if (existing && existing.length > 0) return { added: false };
    // domains 키는 값이 있을 때만 포함 — 마이그레이션 전(컬럼 없음)에도 키워드 추가가 깨지지 않게.
    const row: Record<string, unknown> = { brand_slug: brand, name: cleanName, keywords: kws, source };
    if (doms.length) row.domains = doms;
    let { error } = await sb.from("competitors").insert(row);
    if (error && "domains" in row && isMissingDomainColumn(error)) {
      // domains 컬럼 미적용(마이그레이션 전) — domains 없이 재시도.
      delete row.domains;
      ({ error } = await sb.from("competitors").insert(row));
    }
    if (error) throw error;
    return { added: true };
  }

  // 파일 폴백
  return mutateConfigCompetitors<{ added: boolean }>(brand, (current) => {
    if (current.some((c) => normName(c.name) === normName(cleanName))) {
      return { next: current, result: { added: false } };
    }
    return {
      next: [...current, { name: cleanName, keywords: kws, domains: doms }],
      result: { added: true },
    };
  });
}

export async function updateCompetitor(
  brand: string,
  oldName: string,
  newName: string,
  keywords: string[],
  domains?: string[],
): Promise<void> {
  const cleanOld = oldName.trim();
  const cleanNew = newName.trim();
  if (!cleanOld || !cleanNew) throw new Error("missing name");
  const kws = cleanKeywords(keywords);

  if (supabaseEnabled()) {
    // domains 가 명시된 경우에만 컬럼 갱신.
    const sb = getServiceClient();
    const patch: Record<string, unknown> = { name: cleanNew, keywords: kws };
    if (domains !== undefined) patch.domains = normDomains(domains);
    let { error } = await sb
      .from("competitors")
      .update(patch)
      .eq("brand_slug", brand)
      .ilike("name", cleanOld);
    if (error && "domains" in patch && isMissingDomainColumn(error)) {
      // domains 컬럼 미적용(마이그레이션 전) — 이름/키워드만 갱신.
      delete patch.domains;
      ({ error } = await sb
        .from("competitors")
        .update(patch)
        .eq("brand_slug", brand)
        .ilike("name", cleanOld));
    }
    if (error) throw error;
    return;
  }

  await mutateConfigCompetitors(brand, (current) => ({
    next: current.map((c) =>
      normName(c.name) === normName(cleanOld)
        ? { name: cleanNew, keywords: kws, domains: domains !== undefined ? normDomains(domains) : c.domains }
        : c,
    ),
    result: undefined,
  }));
}

export async function deleteCompetitor(brand: string, name: string): Promise<void> {
  const cleanName = name.trim();
  if (!cleanName) throw new Error("missing name");

  if (supabaseEnabled()) {
    const { error } = await getServiceClient()
      .from("competitors")
      .delete()
      .eq("brand_slug", brand)
      .ilike("name", cleanName);
    if (error) throw error;
    return;
  }

  await mutateConfigCompetitors(brand, (current) => ({
    next: current.filter((c) => normName(c.name) !== normName(cleanName)),
    result: undefined,
  }));
}

export async function dismissCompetitor(brand: string, name: string): Promise<void> {
  const cleanName = name.trim();
  if (!cleanName) throw new Error("missing name");

  if (supabaseEnabled()) {
    const sb = getServiceClient();
    // 소문자 중복 체크 후 insert (unique index 는 lower(name) 기반이라 onConflict 불가).
    const { data: existing } = await sb
      .from("dismissed_competitors")
      .select("id")
      .eq("brand_slug", brand)
      .ilike("name", cleanName);
    if (existing && existing.length > 0) return;
    const { error } = await sb
      .from("dismissed_competitors")
      .insert({ brand_slug: brand, name: cleanName });
    if (error) throw error;
    return;
  }

  await mutateDismissed(brand, (dismissed) => ({
    next: dismissed.some((d) => normName(d) === normName(cleanName))
      ? dismissed
      : [...dismissed, cleanName],
    result: undefined,
  }));
}

// 정본(Supabase) → brand_config.json / competitor_review.json 으로 내보내기.
// 파이썬 파이프라인이 JSON 을 읽으므로 감사 실행 전(또는 감사 시작 시) 호출.
// dismissed 쓰기는 results 디렉토리가 없을 수 있어 best-effort.
export async function exportCompetitorsToConfig(
  brand: string,
): Promise<{ competitors: number; dismissed: number }> {
  if (!isValidSlug(brand)) throw new Error("invalid brand");
  const [competitors, dismissed] = await Promise.all([
    getCompetitors(brand),
    getDismissed(brand),
  ]);
  await writeConfigCompetitors(brand, competitors);
  try {
    await writeDismissed(brand, dismissed);
  } catch {
    // results 디렉토리 없음 — competitor_review.json 생략
  }
  return { competitors: competitors.length, dismissed: dismissed.length };
}

export async function undismissCompetitor(brand: string, name: string): Promise<void> {
  const cleanName = name.trim();
  if (!cleanName) throw new Error("missing name");

  if (supabaseEnabled()) {
    const { error } = await getServiceClient()
      .from("dismissed_competitors")
      .delete()
      .eq("brand_slug", brand)
      .ilike("name", cleanName);
    if (error) throw error;
    return;
  }

  await mutateDismissed(brand, (dismissed) => ({
    next: dismissed.filter((d) => normName(d) !== normName(cleanName)),
    result: undefined,
  }));
}
