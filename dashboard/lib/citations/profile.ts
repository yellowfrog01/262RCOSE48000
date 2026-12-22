import path from "node:path";
import type { ParsedRun, RawResponse } from "@/types";
import { readArtifactText } from "../runs/artifacts";
import { getBrandSettings } from "../brands/settings";
import { isSharedHost } from "../brands/shared-hosts";
import { parseDbRunPath } from "../runs";
import { matchesHostKeyword, type AffiliationProfile } from "./source-affiliation";
import { categoryLabelFor, collectString, hostFromMaybeUrl } from "./classify";
import { readDashboardFileText, readResultFileText } from "./io";
import type { BrandProfile, CitationContext } from "./types";

export async function readBrandProfile(resultsDir: string): Promise<BrandProfile> {
  const db = parseDbRunPath(resultsDir);
  if (db) {
    const settings = await getBrandSettings(db.brand);
    const brandKeywords = Array.from(new Set([...settings.brand_keywords, db.brand].filter(Boolean)));
    return {
      brandName: settings.brand_keywords[0] ?? db.brand,
      productCategory: "",
      brandKeywords,
      // DB 모드 경쟁사 정보는 호출부가 liveCompetitors(정본)로 병합한다.
      competitorKeywords: [],
      competitorHosts: [],
      ownedHosts: Array.from(
        new Set(
          [...(settings.domains ?? []), settings.brand_url ?? ""]
            .map(hostFromMaybeUrl)
            .filter((host) => host && !isSharedHost(host)),
        ),
      ),
      ownedUrlPrefixes: settings.owned_url_prefixes ?? [],
    };
  }

  const candidates = [
    path.join(resultsDir, "..", "brand_config.json"),
    path.join(resultsDir, "..", "..", "..", "brand_config.json"),
  ];

  let config: unknown = null;
  for (const p of candidates) {
    try {
      const raw = await readArtifactText(p);
      if (!raw) continue;
      config = JSON.parse(raw);
      break;
    } catch {
      // try next
    }
  }

  if (!config || typeof config !== "object") {
    return {
      brandName: "",
      productCategory: "",
      brandKeywords: [],
      competitorKeywords: [],
      competitorHosts: [],
      ownedHosts: [],
    };
  }

  const obj = config as Record<string, unknown>;
  const competitors = Array.isArray(obj.competitors) ? obj.competitors : [];
  const competitorKeywords = competitors.flatMap(collectString);
  const competitorHosts = Array.from(
    new Set(
      competitors
        .flatMap((competitor) => {
          const c = competitor as Record<string, unknown>;
          return [...collectString(c?.domains), ...collectString(c?.domain)];
        })
        .map(hostFromMaybeUrl)
        .filter(Boolean),
    ),
  );
  const brandName = collectString(obj.brand_name)[0] || collectString(obj.brand_name_en)[0] || "";
  const productCategory = collectString(obj.product_category)[0] || "";
  const brandKeywords = [
    ...collectString(obj.brand_name),
    ...collectString(obj.brand_name_en),
    ...collectString(obj.brand_keywords),
  ];
  const ownedHostCandidates = [
    ...collectString(obj.domain),
    ...collectString(obj.domains),
    ...collectString(obj.official_domains),
    ...collectString(obj.url),
    ...collectString(obj.website),
    ...collectString(obj.homepage),
    ...collectString((obj.outreach as Record<string, unknown> | undefined)?.domain),
    ...brandKeywords.filter((keyword) => keyword.includes(".")),
  ];
  const ownedHosts = Array.from(
    new Set(ownedHostCandidates.map(hostFromMaybeUrl).filter((host) => host && !isSharedHost(host))),
  );
  const ownedUrlPrefixes = collectString(obj.owned_url_prefixes);

  return {
    brandName,
    productCategory,
    brandKeywords,
    competitorKeywords,
    competitorHosts,
    ownedHosts,
    ownedUrlPrefixes,
  };
}

// citation_pages.json 의 콘텐츠 분류(스크랩 + LLM) 중 자사/경쟁사 판정만 —
// 상세 프롬프트·응답 검토의 제3자 URL 태그용 (도메인 소속으론 못 잡는 블로그·기사).
export async function loadPageSubjects(
  resultsDir: string,
): Promise<Record<string, { subject: "ours" | "competitor"; competitor: string | null }>> {
  try {
    const raw = await readResultFileText(resultsDir, "citation_pages.json");
    if (!raw) return {};
    const parsed = JSON.parse(raw) as {
      pages?: Record<string, { ok?: boolean; subject?: string; subjectCompetitor?: string | null }>;
    };
    const out: Record<string, { subject: "ours" | "competitor"; competitor: string | null }> = {};
    for (const [url, p] of Object.entries(parsed.pages ?? {})) {
      if (!p.ok) continue;
      if (p.subject === "ours" || p.subject === "competitor") {
        out[url] = { subject: p.subject, competitor: p.subjectCompetitor ?? null };
      }
    }
    return out;
  } catch {
    return {};
  }
}

// 상세 프롬프트·응답 검토의 출처 주체 태그가 /sources 와 동일한 판정을 쓰도록
// 하는 로더 — readBrandProfile + 라이브 경쟁사 오버레이의 공개 진입점.
export async function loadAffiliationProfile(
  resultsDir: string,
  liveCompetitors: { name: string; keywords?: string[]; domains?: string[] }[],
): Promise<AffiliationProfile> {
  const profile = overlayLiveCompetitors(await readBrandProfile(resultsDir), liveCompetitors);
  return {
    ownedHosts: profile.ownedHosts,
    ownedUrlPrefixes: profile.ownedUrlPrefixes,
    brandKeywords: profile.brandKeywords,
    competitorHosts: profile.competitorHosts,
    competitorKeywords: profile.competitorKeywords,
  };
}

// 라이브 경쟁사(정본=Supabase)의 키워드·도메인을 파일 프로필 위에 병합.
export function overlayLiveCompetitors(
  fileProfile: BrandProfile,
  liveCompetitors: { name: string; keywords?: string[]; domains?: string[] }[],
): BrandProfile {
  if (!liveCompetitors.length) return fileProfile;
  return {
    ...fileProfile,
    competitorKeywords: [
      ...fileProfile.competitorKeywords,
      ...liveCompetitors.flatMap((c) => [c.name, ...(c.keywords ?? [])]),
    ],
    competitorHosts: Array.from(
      new Set([
        ...fileProfile.competitorHosts,
        ...liveCompetitors
          .flatMap((c) => c.domains ?? [])
          .map(hostFromMaybeUrl)
          .filter(Boolean),
      ]),
    ),
  };
}

// 콘텐츠 텍스트(제목 + AI 인용 문맥)에 키워드 등장 여부 — 한글 포함 원문 매칭.
// (호스트 매칭의 normalizeAscii 와 달리 한글을 보존해 "이 콘텐츠가 누구를 다루나"를 판정)
export function mentionsKeyword(text: string, keywords: string[]): boolean {
  const t = text.toLowerCase();
  return keywords.some((k) => {
    const kw = k.trim().toLowerCase();
    return kw.length >= 2 && t.includes(kw);
  });
}

// 부분문자열 충돌 방지 — 경쟁사 매칭 전 텍스트에서 우리 브랜드명을 제거한다.
// 예: 경쟁사 "닥터케이" ⊂ 우리 "예시병원케이" → 우리 페이지가 경쟁사로 오인식되는 것 차단.
// 긴 키워드부터 제거해야 "예시병원케이"가 "예시병원"보다 먼저 지워진다.
export function stripKeywords(text: string, keywords: string[]): string {
  let t = text.toLowerCase();
  const sorted = keywords
    .map((k) => k.trim().toLowerCase())
    .filter((k) => k.length >= 2)
    .sort((a, b) => b.length - a.length);
  for (const kw of sorted) t = t.split(kw).join(" ");
  return t;
}

export function contextFor(row: RawResponse, parsed: ParsedRun | undefined): CitationContext {
  const categoryCode = (row.category_code || parsed?.category_code || "").toUpperCase();
  return {
    promptId: row.prompt_id,
    runNumber: row.run_number,
    categoryCode,
    categoryLabel: row.category || parsed?.category || categoryLabelFor(categoryCode),
    subcategory: row.subcategory || parsed?.subcategory || "",
    targetCompetitor: row.target_competitor || parsed?.target_competitor || "",
    promptText: row.prompt_text || "",
  };
}

// AI가 응답에서 언급한 브랜드명(랭킹 기준) — 도메인이 이 브랜드 것이면 공식·1차로.
// (경쟁사 등록 여부와 무관하게 "브랜드 자기 도메인 = 1차 출처"를 인식하기 위함)
export async function loadDetectedBrandNames(resultsDir: string): Promise<string[]> {
  const names = new Set<string>();
  for (const f of ["neutral_brand_ranking.json", "comp_only_brand_ranking.json"]) {
    try {
      const raw = await readDashboardFileText(resultsDir, f);
      if (!raw) continue;
      const j = JSON.parse(raw) as {
        rows?: { brand?: string; aliases?: string[] }[];
      };
      for (const row of j.rows ?? []) {
        if (typeof row.brand === "string") names.add(row.brand);
        for (const a of row.aliases ?? []) if (typeof a === "string") names.add(a);
      }
    } catch {
      // 랭킹 파일 없으면 skip
    }
  }
  return Array.from(names);
}

export interface BrandGroup {
  brand: string;
  aliases: string[];
  isOurs: boolean;
}

// 브랜드셋(이름+별칭) — 중립/COMP 랭킹에서. isOurs = 우리 브랜드 키워드와 겹치는 그룹.
// (브랜드 식별은 추후 별도 모듈로 교체 예정 — 지금은 AI 감지 브랜드를 그대로 사용)
export async function loadBrandGroups(
  resultsDir: string,
  ourBrandName: string,
  ourKeywords: string[],
  liveCompetitors: { name: string; keywords?: string[]; domains?: string[] }[],
): Promise<BrandGroup[]> {
  const map = new Map<string, Set<string>>();
  const addGroup = (brand: string, aliases: string[]) => {
    const cleanAliases = Array.from(new Set([brand, ...aliases].map((value) => value.trim()).filter(Boolean)));
    if (!brand.trim() || cleanAliases.length === 0) return;
    const tokens = new Set(cleanAliases.map((value) => value.toLowerCase()));
    const existing = Array.from(map).find(([, values]) =>
      Array.from(values).some((value) => tokens.has(value.toLowerCase())),
    );
    const target = existing?.[0] ?? brand.trim();
    const values = map.get(target) ?? new Set<string>();
    for (const alias of cleanAliases) values.add(alias);
    map.set(target, values);
  };
  addGroup(ourBrandName, ourKeywords);
  for (const competitor of liveCompetitors) {
    // 도메인도 별칭으로 — 경쟁사 공식 사이트 인용이 그 경쟁사로 귀속되게 한다
    // (attributeBrands 의 호스트 매칭 경로).
    addGroup(competitor.name, [...(competitor.keywords ?? []), ...(competitor.domains ?? [])]);
  }
  for (const f of ["neutral_brand_ranking.json", "comp_only_brand_ranking.json"]) {
    try {
      const raw = await readDashboardFileText(resultsDir, f);
      if (!raw) continue;
      const j = JSON.parse(raw) as {
        rows?: { brand?: string; aliases?: string[] }[];
      };
      for (const row of j.rows ?? []) {
        const b = typeof row.brand === "string" ? row.brand.trim() : "";
        if (!b) continue;
        addGroup(
          b,
          (row.aliases ?? []).filter((alias): alias is string => typeof alias === "string"),
        );
      }
    } catch {
      // skip
    }
  }
  return Array.from(map, ([brand, aliases]) => {
    const al = Array.from(aliases);
    return { brand, aliases: al, isOurs: mentionsKeyword(al.join(" "), ourKeywords) };
  });
}

// 한 인용이 다루는 브랜드 집합(넓은 귀속). 긴 별칭부터 소비 → 부분문자열 오매칭(닥터케이⊂예시병원케이) 차단.
export function attributeBrands(
  text: string,
  host: string,
  aliasEntries: { brand: string; alias: string }[],
  groups: BrandGroup[],
): Set<string> {
  const hit = new Set<string>();
  let t = text.toLowerCase();
  for (const e of aliasEntries) {
    if (!t.includes(e.alias)) continue;
    hit.add(e.brand);
    t = t.split(e.alias).join(" ");
  }
  for (const g of groups) if (matchesHostKeyword(host, g.aliases)) hit.add(g.brand);
  return hit;
}
