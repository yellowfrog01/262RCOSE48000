// 프롬프트 단위 집계 — 한 프롬프트의 모든 run 에서 "인용 사이트"와 "언급 브랜드"를 모은다.
// 사이트: provider가 공식으로 알려준 인용만 (stage-aware 최종 citation, 레거시는 citations 봉투).
//        파서 추정(cited_domains)·본문 정규식 추출은 부정확해 표시하지 않는다 — 호출추적과 동일 원칙.
// 브랜드: brand_ranking alias 사전 텍스트 매칭 + parsed all_mentioned_brands/brands_in_response union.
import type { PromptRunRow } from "../report/data";
import type { NeutralBrandRow } from "@/types";
import { finalCitationsForRawResponse } from "../citations/source-observations";
import { sourceAffiliation, type AffiliationProfile } from "../citations/source-affiliation";
import {
  isPlausibleUnregisteredBrandName,
  isTrustedBrandRow,
  normalizeBrandEntityKey,
} from "../brands/entities";

// URL → 호스트명 (실패 시 원문 그대로, www. 제거)
export function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

export interface Site {
  label: string; // 호스트명
  url: string;
  title: string; // hover 용 (기사 제목 또는 원본 URL)
}

function dedupeByLabel(sites: Site[]): Site[] {
  const seen = new Set<string>();
  return sites.filter((s) => {
    if (!s.label || seen.has(s.label)) return false;
    seen.add(s.label);
    return true;
  });
}

// 한 run 의 인용 사이트 — provider 공식 인용만 (호스트명 dedupe).
export function runSites(run: PromptRunRow): Site[] {
  const r = run.raw;
  const citations = r ? finalCitationsForRawResponse(r) : [];
  return dedupeByLabel(
    citations.map((c) => ({ url: c.url, label: hostnameOf(c.url), title: c.title || c.url })),
  );
}

// 한 run 의 관측 검색 후보 — provider가 공개한 search_result stage 만.
// 최종 citation과 절대 섞지 않는다 (호출추적과 동일 원칙).
export function runRetrievalSites(run: PromptRunRow): Site[] {
  const observations = run.raw?.source_observations ?? [];
  return dedupeByLabel(
    observations
      .filter((s) => String(s.stage ?? "").trim() === "search_result")
      .map((s) => ({
        url: String(s.url ?? "").trim(),
        label: hostnameOf(String(s.url ?? "").trim()),
        title: String(s.title ?? "").trim() || String(s.url ?? "").trim(),
      }))
      .filter((s) => s.url),
  );
}

// 호스트 ↔ 등록 도메인 매칭 — 호스트 일치 또는 서브도메인 (경쟁사 이름 툴팁용).
function hostMatchesDomain(host: string, rawDomain: string): boolean {
  const trimmed = String(rawDomain ?? "").trim().toLowerCase();
  if (!trimmed) return false;
  const domain = hostnameOf(trimmed.includes("://") ? trimmed : `https://${trimmed}`)
    .toLowerCase()
    .split("/", 1)[0];
  return Boolean(domain) && (host === domain || host.endsWith(`.${domain}`));
}

// 출처 주체 분류 — /sources 탭과 동일한 정본 판정(sourceAffiliation: 등록 도메인
// + 호스트 키워드)을 그대로 쓰고, 제3자 URL 은 scrape-citations 의 콘텐츠 분류
// (citation_pages.json, LLM)로 보강한다. 경쟁사 이름은 확인된 경우에만 표시.
export interface CompetitorDomains {
  name: string;
  domains: string[];
}

// scrape-citations 의 canonical() 과 동일 규칙 — citation_pages.json 키 조회용.
export function canonicalPageUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    for (const k of Array.from(u.searchParams.keys())) {
      if (k.toLowerCase().startsWith("utm_") || ["fbclid", "gclid", "yclid"].includes(k.toLowerCase()))
        u.searchParams.delete(k);
    }
    u.hash = "";
    return u.toString();
  } catch {
    return rawUrl.trim();
  }
}

export type PageSubjectMap = Record<
  string,
  { subject: "ours" | "competitor"; competitor: string | null }
>;

export interface SiteSubjectTag {
  kind: BrandKind;
  name?: string;
  // true = 도메인 소속이 아니라 페이지 콘텐츠 분류(LLM)로 판정 (예: 경쟁사를 다룬 블로그 글)
  inferred?: boolean;
}

export function siteSubject(
  url: string,
  profile: AffiliationProfile,
  competitors: CompetitorDomains[],
  pageSubjects?: PageSubjectMap,
): SiteSubjectTag {
  const host = hostnameOf(url).toLowerCase();
  if (!host) return { kind: "other" };
  const affiliation = sourceAffiliation(host, profile, url);
  if (affiliation === "owned") return { kind: "ours" };
  if (affiliation === "competitor") {
    const matched = competitors.find((c) =>
      (c.domains ?? []).some((d) => hostMatchesDomain(host, d)),
    );
    return { kind: "competitor", name: matched?.name };
  }
  // 제3자 도메인 — 콘텐츠 분류(스크랩 + LLM)가 있으면 그걸로 태그
  const page = pageSubjects?.[canonicalPageUrl(url)] ?? pageSubjects?.[url.trim()];
  if (page?.subject === "ours") return { kind: "ours", inferred: true };
  if (page?.subject === "competitor") {
    return { kind: "competitor", name: page.competitor ?? undefined, inferred: true };
  }
  return { kind: "other" };
}

// 공식 인용이 0개일 때 "인용 없음"과 "기록 없음(관측 불가)"을 구분하기 위한 상태.
// observed: 공식 인용 있음 / none_observed: 관측했는데 0개 / unavailable: 인용 기록 자체가 없는 run.
export type CitationObservability = "observed" | "none_observed" | "unavailable";

export function runCitationObservability(run: PromptRunRow): CitationObservability {
  const r = run.raw;
  if (!r) return "unavailable";
  if (runSites(run).length > 0) return "observed";
  const stageAware =
    Boolean(r.observation_contract_version?.trim()) || (r.source_observations ?? []).length > 0;
  if (stageAware) return "none_observed";
  // 레거시 run — citations 봉투가 비어 있으면 "안 한 것"이 아니라 "기록이 없는 것"이다.
  return (r.citations ?? []).length > 0 ? "none_observed" : "unavailable";
}

// 프롬프트 전체(모든 run) 인용 사이트 합집합.
export function promptSites(runs: PromptRunRow[]): Site[] {
  return dedupeByLabel(runs.flatMap(runSites));
}

export type BrandKind = "ours" | "competitor" | "other";
export interface BrandTag {
  name: string;
  kind: BrandKind;
}

function normalizeBrandKey(value: string): string {
  return normalizeBrandEntityKey(value);
}

function splitBrandList(value: string | null | undefined): string[] {
  return (value ?? "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

function brandKind(row: NeutralBrandRow): BrandKind {
  return row.is_ours ? "ours" : row.is_known_competitor ? "competitor" : "other";
}

function findRankingMatch(name: string, rankingRows: NeutralBrandRow[]): NeutralBrandRow | null {
  const key = normalizeBrandKey(name);
  if (!key) return null;
  for (const row of rankingRows) {
    if (!isTrustedBrandRow(row)) continue;
    const aliases = [row.brand, ...(row.aliases && row.aliases.length ? row.aliases : [])]
      .map((a) => normalizeBrandKey(a))
      .filter(Boolean);
    if (aliases.some((a) => a === key || (a.length >= 3 && key.includes(a)) || (key.length >= 3 && a.includes(key)))) {
      return row;
    }
  }
  return null;
}

function addBrand(out: Map<string, BrandTag>, name: string, rankingRows: NeutralBrandRow[]) {
  const raw = name.trim();
  if (!raw) return;
  const matched = findRankingMatch(raw, rankingRows);
  if (!matched && !isPlausibleUnregisteredBrandName(raw)) return;
  const tag: BrandTag = matched
    ? { name: matched.brand, kind: brandKind(matched) }
    : { name: raw, kind: "other" };
  const key = normalizeBrandKey(tag.name);
  if (!key) return;
  const existing = out.get(key);
  if (!existing) {
    out.set(key, tag);
    return;
  }
  const order: Record<BrandKind, number> = { ours: 0, competitor: 1, other: 2 };
  if (order[tag.kind] < order[existing.kind]) out.set(key, tag);
}

function addTag(out: Map<string, BrandTag>, tag: BrandTag) {
  const key = normalizeBrandKey(tag.name);
  if (!key) return;
  const existing = out.get(key);
  if (!existing) {
    out.set(key, tag);
    return;
  }
  const order: Record<BrandKind, number> = { ours: 0, competitor: 1, other: 2 };
  if (order[tag.kind] < order[existing.kind]) out.set(key, tag);
}

function rankingTextMatches(text: string, rankingRows: NeutralBrandRow[]): BrandTag[] {
  const lower = text.toLowerCase();
  const compact = normalizeBrandKey(text);
  const out: BrandTag[] = [];
  for (const row of rankingRows) {
    if (!isTrustedBrandRow(row)) continue;
    const aliases = (row.aliases && row.aliases.length ? row.aliases : [row.brand])
      .map((a) => a.trim())
      .filter((a) => a.length >= 2);
    const present = aliases.some((a) => {
      const lowerAlias = a.toLowerCase();
      const compactAlias = normalizeBrandKey(a);
      return (
        (lowerAlias.length >= 3 && lower.includes(lowerAlias)) ||
        (compactAlias.length >= 3 && compact.includes(compactAlias))
      );
    });
    if (present) out.push({ name: row.brand, kind: brandKind(row) });
  }
  return out;
}

function sortBrands(tags: BrandTag[]): BrandTag[] {
  const order: Record<BrandKind, number> = { ours: 0, competitor: 1, other: 2 };
  return tags.sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name, "ko"));
}

// 이 프롬프트의 응답들에 등장한 브랜드.
// 1) brand_ranking alias 사전 텍스트 매칭 2) parsed all_mentioned_brands ∪ brands_in_response.
// rankingRows 가 비면 호출부에서 우리/경쟁사 이름만으로 최소 목록을 넘긴다.
export function promptBrands(runs: PromptRunRow[], rankingRows: NeutralBrandRow[]): BrandTag[] {
  const out = new Map<string, BrandTag>();
  for (const run of runs) {
    for (const tag of runBrands(run, rankingRows)) {
      addTag(out, tag);
    }
  }
  return sortBrands([...out.values()]);
}

export function runBrands(run: PromptRunRow, rankingRows: NeutralBrandRow[]): BrandTag[] {
  const out = new Map<string, BrandTag>();
  for (const tag of rankingTextMatches(run.raw?.response ?? "", rankingRows)) {
    addBrand(out, tag.name, rankingRows);
  }
  for (const name of [
    ...splitBrandList(run.parsed?.all_mentioned_brands),
    ...splitBrandList(run.parsed?.brands_in_response),
  ]) {
    addBrand(out, name, rankingRows);
  }
  return sortBrands([...out.values()]);
}
