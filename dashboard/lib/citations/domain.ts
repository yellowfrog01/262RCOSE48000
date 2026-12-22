import { RawResponseSchema } from "@/types";
import { finalCitationsForRawResponse } from "./source-observations";
import { cleanHostname, sourceAffiliation } from "./source-affiliation";
import { canonicalCitationUrl, inferContentForm } from "./classify";
import { readResultFileText } from "./io";
import { mentionsKeyword, overlayLiveCompetitors, readBrandProfile, stripKeywords } from "./profile";
import { groupingHost, hostnameOf } from "./rules";
import type { CitationSubject, DomainCitationDetail } from "./types";

export async function loadDomainCitations(
  resultsDir: string,
  domain: string,
  // 라이브 경쟁사(정본=Supabase) — brand_config.json 파일이 stale 일 수 있어 주입받아 우선 병합.
  liveCompetitors: { name: string; keywords?: string[]; domains?: string[] }[] = [],
  // 도메인 순위(요약)와 같은 스코프의 raw 를 읽어야 한다. 요약이 전체(raw_all)로
  // 집계되는데 상세가 primary(raw_responses)만 읽으면, 보조 엔진만 인용한
  // 도메인이 전부 "인용된 페이지 없음"으로 보인다.
  rawFileName = "",
  selectedEngines: readonly string[] = [],
): Promise<DomainCitationDetail | null> {
  let parsed: unknown = null;
  const rawCandidates = rawFileName
    ? [rawFileName]
    : ["raw_all.json", "raw_responses.json"];
  for (const name of rawCandidates) {
    try {
      const raw = await readResultFileText(resultsDir, name);
      if (!raw) continue;
      parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) break;
      parsed = null;
    } catch {
      // 다음 후보
    }
  }
  if (!Array.isArray(parsed)) return null;
  const filterByEngine = selectedEngines.length > 0 && selectedEngines.length < 4;
  const selectedEngineSet = new Set(selectedEngines.map((e) => e.toLowerCase()));
  const matchesSelectedEngine = (engine = "") => {
    if (!filterByEngine) return true;
    const key = engine.trim().toLowerCase();
    return !key || selectedEngineSet.has(key);
  };
  // 멀티테넌트 플랫폼은 루트로 묶어 매칭 (tistory.com 클릭 → 모든 *.tistory.com 페이지)
  const target = groupingHost(cleanHostname(domain.toLowerCase()));

  // 주체(우리/경쟁사/중립) 판정 자료 — 메인 요약과 동일 로직.
  const fileProfile = await readBrandProfile(resultsDir);
  const profile = overlayLiveCompetitors(fileProfile, liveCompetitors);
  const affiliation = sourceAffiliation(target, profile);
  type Scraped = {
    aboutOurs: boolean;
    aboutCompetitor: boolean;
    subject?: "ours" | "competitor" | "neutral";
    form?: { key: string; label: string };
  };
  const scraped = new Map<string, Scraped>();
  try {
    const raw = await readResultFileText(resultsDir, "citation_pages.json");
    if (!raw) throw new Error("citation_pages.json not found");
    const rawPages = JSON.parse(raw) as {
      pages?: Record<
        string,
        {
          ok?: boolean;
          aboutOurs?: boolean;
          aboutCompetitor?: boolean;
          subject?: "ours" | "competitor" | "neutral";
          form?: { key: string; label: string };
        }
      >;
    };
    for (const [url, p] of Object.entries(rawPages.pages ?? {})) {
      if (p.ok) {
        scraped.set(url, {
          aboutOurs: !!p.aboutOurs,
          aboutCompetitor: !!p.aboutCompetitor,
          subject: p.subject,
          form: p.form,
        });
      }
    }
  } catch {
    // 스크랩 캐시 없으면 제목 proxy 만 사용
  }
  const subjectOf = (url: string, title: string): CitationSubject => {
    if (affiliation === "owned" || sourceAffiliation(target, profile, url) === "owned") return "ours";
    if (affiliation === "competitor") return "competitor";
    const page = scraped.get(url);
    // 스크랩 LLM 분류 우선 — 단, 그라운딩 가드: ours/competitor 는 본문에 실제 브랜드명이
    // 등장(aboutOurs/aboutCompetitor)할 때만 신뢰한다(카테고리 유사성 기반 환각 차단).
    if (page?.subject) {
      if (page.subject === "ours") return page.aboutOurs ? "ours" : "none";
      if (page.subject === "competitor") return page.aboutCompetitor ? "competitor" : "none";
      return "none"; // neutral
    }
    const aboutOurs = mentionsKeyword(title, profile.brandKeywords) || page?.aboutOurs === true;
    const aboutCompetitor =
      mentionsKeyword(stripKeywords(title, profile.brandKeywords), profile.competitorKeywords) ||
      page?.aboutCompetitor === true;
    if (aboutOurs) return "ours";
    if (aboutCompetitor) return "competitor";
    return "none";
  };
  const formOf = (url: string, title: string): { key: string; label: string } =>
    scraped.get(url)?.form ?? inferContentForm(url, title, "");

  const byUrl = new Map<string, { url: string; title: string; count: number; prompts: Set<string> }>();
  let total = 0;
  for (const item of parsed) {
    const row = RawResponseSchema.safeParse(item);
    if (!row.success) continue;
    if (!matchesSelectedEngine(row.data.engine)) continue;
    for (const c of finalCitationsForRawResponse(row.data)) {
      const host = groupingHost(cleanHostname(hostnameOf(c.url)));
      if (!host || host !== target) continue;
      const url = canonicalCitationUrl(c.url);
      total++;
      let e = byUrl.get(url);
      if (!e) {
        e = { url, title: c.title.trim(), count: 0, prompts: new Set<string>() };
        byUrl.set(url, e);
      }
      e.count++;
      if (!e.title && c.title) e.title = c.title.trim();
      if (row.data.prompt_text) e.prompts.add(row.data.prompt_text.trim());
    }
  }
  if (total === 0) return null;
  const pages = Array.from(byUrl.values())
    .sort((a, b) => b.count - a.count || a.url.localeCompare(b.url))
    .map((p) => ({
      url: p.url,
      title: p.title,
      count: p.count,
      promptCount: p.prompts.size,
      subject: subjectOf(p.url, p.title),
      form: formOf(p.url, p.title),
      prompts: Array.from(p.prompts).slice(0, 3),
    }));
  return { domain: target, totalCitations: total, uniqueUrls: pages.length, pages };
}
