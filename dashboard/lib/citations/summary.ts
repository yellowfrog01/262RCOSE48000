import { z } from "zod";
import { RawResponseSchema, type RawResponse } from "@/types";
import { finalCitationsForRawResponse } from "./source-observations";
import { cleanHostname, matchesHostKeyword, sourceAffiliation } from "./source-affiliation";
import { buildActionPlan, domainAdvice, evidenceRowsFrom, priorityLabel, priorityScore, sourceTraitsFrom, urlRowsFrom } from "./action-plan";
import { addCount, canonicalCitationUrl, categoryLabelFor, evidenceMetaFor, extractCitationClaims, facetsFrom, fallbackCitationClaim, hostFromMaybeUrl, inferContentForm, inferEvidencePoints, inferTopic, pushUniqueExample, topCountRows } from "./classify";
import { citationSummaryCache, readParsedRows, readResultFileText, resultFileSignature, sameSignature } from "./io";
import { attributeBrands, contextFor, loadBrandGroups, loadDetectedBrandNames, mentionsKeyword, overlayLiveCompetitors, readBrandProfile, stripKeywords } from "./profile";
import { FORM_META, TOPIC_RULES, bucketFor, groupingHost, heuristicBucket, hostnameOf } from "./rules";
import type { BrandProfile, CitationActionPlan, CitationAxisStat, CitationBrandRow, CitationBucket, CitationDomainRow, CitationOpportunity, CitationPattern, CitationSummary, CitationTopic, CitationUrlRow, CitationUsageExample, DomainAccumulator, EvidencePointAccumulator, PatternAccumulator, TopicAccumulator, UrlAccumulator } from "./types";

export const CitationTrendAggregateSchema = z.object({
  total: z.number().nonnegative().default(0),
  domains: z.array(
    z.object({
      domain: z.string().min(1),
      count: z.number().nonnegative(),
    }),
  ).default([]),
});

export async function loadCitationSummaryFromTrend(
  resultsDir: string,
  liveCompetitors: { name: string; keywords?: string[]; domains?: string[] }[],
): Promise<CitationSummary | null> {
  try {
    const raw = await readResultFileText(resultsDir, "citation_trend.json");
    if (!raw) return null;
    const parsed = CitationTrendAggregateSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.total <= 0 || parsed.data.domains.length === 0) return null;

    const fileProfile = await readBrandProfile(resultsDir);
    const profile: BrandProfile = {
      ...fileProfile,
      competitorKeywords: [
        ...fileProfile.competitorKeywords,
        ...liveCompetitors.flatMap((competitor) => [
          competitor.name,
          ...(competitor.keywords ?? []),
        ]),
      ],
      competitorHosts: Array.from(
        new Set([
          ...fileProfile.competitorHosts,
          ...liveCompetitors
            .flatMap((competitor) => competitor.domains ?? [])
            .map(hostFromMaybeUrl)
            .filter(Boolean),
        ]),
      ),
    };
    const bucketStats = new Map<string, {
      label: string;
      count: number;
      owned: number;
      competitor: number;
      thirdParty: number;
      topDomains: { domain: string; count: number }[];
    }>();
    let ownedCitationCount = 0;
    let competitorCitationCount = 0;

    const topDomains: CitationDomainRow[] = parsed.data.domains
      .filter((row) => row.count > 0)
      .map((row) => {
        const domain = cleanHostname(row.domain);
        const affiliation = sourceAffiliation(domain, profile);
        let bucket = bucketFor(domain);
        if (bucket.key === "etc" && affiliation !== "third_party") {
          bucket = { key: "official", label: "공식·1차" };
        } else if (bucket.key === "etc") {
          bucket = heuristicBucket(domain, `https://${domain}`, domain) ?? bucket;
        }
        if (affiliation === "owned") ownedCitationCount += row.count;
        if (affiliation === "competitor") competitorCitationCount += row.count;

        const bucketRow = bucketStats.get(bucket.key) ?? {
          label: bucket.label,
          count: 0,
          owned: 0,
          competitor: 0,
          thirdParty: 0,
          topDomains: [],
        };
        bucketRow.count += row.count;
        if (affiliation === "owned") bucketRow.owned += row.count;
        else if (affiliation === "competitor") bucketRow.competitor += row.count;
        else bucketRow.thirdParty += row.count;
        bucketRow.topDomains.push({ domain, count: row.count });
        bucketStats.set(bucket.key, bucketRow);

        return {
          domain,
          count: row.count,
          pct: (row.count / parsed.data.total) * 100,
          responseCount: 0,
          uniqueUrls: 0,
          oursCount: affiliation === "owned" ? row.count : 0,
          noneCount: affiliation === "third_party" ? row.count : 0,
          competitorCount: affiliation === "competitor" ? row.count : 0,
          brandCounts: {},
          bucketKey: bucket.key,
          bucketLabel: bucket.label,
          affiliation,
          categoryMix: [],
          evidencePoints: [],
          usageExamples: [],
          topUrls: [],
          topForms: [],
          topTopics: [],
          priorityScore: row.count,
          targetReason: "최신 감사의 도메인별 인용 집계에서 반복 관측된 출처입니다.",
          targetAction: "원문 인용 아티팩트가 수집되는 다음 감사에서 페이지 단위 전략을 보강합니다.",
        };
      })
      .sort((a, b) => b.count - a.count);

    const preservedDomainTotal = topDomains.reduce((sum, row) => sum + row.count, 0);
    const unlistedCount = Math.max(0, parsed.data.total - preservedDomainTotal);
    if (unlistedCount > 0) {
      const row = bucketStats.get("etc") ?? {
        label: "기타 정보 사이트",
        count: 0,
        owned: 0,
        competitor: 0,
        thirdParty: 0,
        topDomains: [],
      };
      row.count += unlistedCount;
      row.thirdParty += unlistedCount;
      bucketStats.set("etc", row);
    }

    const buckets: CitationBucket[] = Array.from(bucketStats, ([key, row]) => ({
      key,
      label: row.label,
      count: row.count,
      pct: (row.count / parsed.data.total) * 100,
      ownedCount: row.owned,
      competitorCount: row.competitor,
      thirdPartyCount: row.thirdParty,
      subjectOursCount: row.owned,
      subjectCompetitorCount: row.competitor,
      subjectNoneCount: row.thirdParty,
      brandCounts: {},
      topDomains: row.topDomains.sort((a, b) => b.count - a.count).slice(0, 5),
    })).sort((a, b) => b.count - a.count);

    const ownBrand = profile.brandName || profile.brandKeywords[0] || "";
    const emptyActionPlan: CitationActionPlan = {
      headline: "최신 감사의 인용 출처 집계를 복구했습니다.",
      diagnosis: "도메인별 집계만 보존된 회차여서 페이지·문맥 기반 실행안은 다음 원문 수집 후 제공됩니다.",
      sourceTraits: [],
      usageExamples: [],
      concreteMoves: [],
      nextActions: [],
      contentBriefs: [],
      pageFixes: [],
      sourceTactics: [],
    };

    return {
      totalCitations: parsed.data.total,
      responsesWithCitation: 0,
      totalResponses: 0,
      uniqueDomains: topDomains.length,
      pagesAnalyzed: 0,
      ownedCitationCount,
      ownedUndercounted: (profile.ownedUrlPrefixes?.length ?? 0) > 0,
      ownedShare: (ownedCitationCount / parsed.data.total) * 100,
      competitorCitationCount,
      competitorShare: (competitorCitationCount / parsed.data.total) * 100,
      evidenceContextCount: 0,
      evidencePoints: [],
      sourceTraits: [],
      usageExamples: [],
      buckets,
      topDomains,
      topUrls: [],
      patterns: [{
        key: "unclassified",
        label: "유형 미분류",
        count: parsed.data.total,
        pct: 100,
        byBucket: Object.fromEntries(buckets.map((bucket) => [bucket.key, bucket.count])),
        topDomains: topDomains.slice(0, 4).map(({ domain, count }) => ({ domain, count })),
        sampleTitles: [],
        why: "이 회차에는 도메인 집계만 보존되어 콘텐츠 유형을 판별할 원문이 없습니다.",
        playbook: "다음 감사에서 원문 인용 아티팩트를 함께 저장하면 유형별 분석이 자동 복구됩니다.",
      }],
      topics: [],
      brandCitations: ownBrand && ownedCitationCount > 0
        ? [{ brand: ownBrand, count: ownedCitationCount, isOurs: true }]
        : [],
      opportunities: [],
      actionPlan: emptyActionPlan,
    };
  } catch {
    return null;
  }
}

export async function loadCitationSummary(
  resultsDir: string,
  // 라이브 경쟁사(정본=Supabase) — brand_config.json 파일이 stale 일 수 있어 주입받아 우선 병합.
  liveCompetitors: { name: string; keywords?: string[]; domains?: string[] }[] = [],
  rawFileName = "raw_responses.json",
  parsedFileName = "parsed_results.csv",
  selectedEngines: readonly string[] = [],
  // 질문(prompt_id)→가치 축 id 맵 (by_prompt의 value_axis). 주입 시 축별 인용 전장(axisStats) 집계.
  promptAxes?: ReadonlyMap<string, string>,
): Promise<CitationSummary | null> {
  const [rawSig, parsedSig, pagesSig] = await Promise.all([
    resultFileSignature(resultsDir, rawFileName),
    resultFileSignature(resultsDir, parsedFileName),
    resultFileSignature(resultsDir, "citation_pages.json"),
  ]);
  const competitorKey = liveCompetitors
    .map((c) => [c.name, ...(c.keywords ?? []), ...(c.domains ?? [])].join("|").toLowerCase())
    .sort()
    .join(";");
  // promptAxes는 by_prompt 파일에서 나오므로 파일 시그니처 캐시가 못 잡는다 — 내용을 키에 포함.
  const axesKey = promptAxes
    ? Array.from(promptAxes, ([id, axis]) => `${id}:${axis}`).sort().join(",")
    : "";
  const cacheKey = [
    resultsDir,
    rawFileName,
    parsedFileName,
    selectedEngines.map((e) => e.toLowerCase()).sort().join(","),
    competitorKey,
    axesKey,
  ].join("::");
  const cached = citationSummaryCache.get(cacheKey);
  if (
    cached &&
    sameSignature(cached.raw, rawSig) &&
    sameSignature(cached.parsed, parsedSig) &&
    sameSignature(cached.pages, pagesSig)
  ) {
    return cached.value;
  }

  let parsed: unknown;
  try {
    const txt = await readResultFileText(resultsDir, rawFileName);
    if (!txt) return loadCitationSummaryFromTrend(resultsDir, liveCompetitors);
    parsed = JSON.parse(txt);
  } catch {
    return loadCitationSummaryFromTrend(resultsDir, liveCompetitors);
  }
  if (!Array.isArray(parsed)) return loadCitationSummaryFromTrend(resultsDir, liveCompetitors);

  const filterByEngine = selectedEngines.length > 0 && selectedEngines.length < 4;
  const selected = new Set(selectedEngines.map((e) => e.toLowerCase()));
  const matchesEngine = (engine = "") => {
    if (!filterByEngine) return true;
    const key = engine.trim().toLowerCase();
    return !key || selected.has(key);
  };
  const runKey = (row: { engine?: string; prompt_id: string; run_number: number }) =>
    `${row.engine || "primary"}::${row.prompt_id}::${row.run_number}`;

  const rows: RawResponse[] = parsed
    .map((x) => RawResponseSchema.safeParse(x))
    .filter((r): r is z.SafeParseSuccess<RawResponse> => r.success)
    .map((r) => r.data)
    .filter((r) => matchesEngine(r.engine));
  if (rows.length === 0) return loadCitationSummaryFromTrend(resultsDir, liveCompetitors);

  const fileProfile = await readBrandProfile(resultsDir);
  const profile = overlayLiveCompetitors(fileProfile, liveCompetitors);
  const [parsedRows, detectedBrandNames, brandGroups] = await Promise.all([
    readParsedRows(resultsDir, parsedFileName).then((x) =>
      (x ?? []).filter((row) => matchesEngine(row.engine)),
    ),
    loadDetectedBrandNames(resultsDir),
    loadBrandGroups(resultsDir, profile.brandName, profile.brandKeywords, liveCompetitors),
  ]);
  const parsedByRun = new Map(
    parsedRows.map((row) => [runKey(row), row] as const),
  );
  // 브랜드 귀속용 — 별칭을 길이 내림차순으로 평탄화(긴 것부터 소비) + 카운터.
  const brandAliasEntries = brandGroups
    .flatMap((g) => g.aliases.map((a) => ({ brand: g.brand, alias: a.toLowerCase().trim() })))
    .filter((e) => e.alias.length >= 2)
    .sort((a, b) => b.alias.length - a.alias.length);
  const brandIsOurs = new Map(brandGroups.map((g) => [g.brand, g.isOurs] as const));
  const brandCounts = new Map<string, number>();

  // 스크래핑 캐시 — citation_pages.json (scrape-citations 스크립트가 생성).
  // 고도화 분류(subject/form, LLM)가 있으면 우선 사용, 없으면 substring 플래그/제목 proxy.
  type ScrapedPage = {
    aboutOurs: boolean;
    aboutCompetitor: boolean;
    // 본문 스캔 결과 — 페이지 콘텐츠에 실제 등장한 자사/경쟁사 키워드(좁은 귀속용).
    matchedOurs: string[];
    matchedCompetitor: string[];
    subject?: "ours" | "competitor" | "neutral";
    subjectCompetitor?: string | null;
    form?: { key: string; label: string };
  };
  const scrapedPages = new Map<string, ScrapedPage>();
  try {
    const rawPages = await readResultFileText(resultsDir, "citation_pages.json");
    if (!rawPages) throw new Error("citation_pages.json not found");
    const parsedPages = JSON.parse(rawPages) as {
      pages?: Record<
        string,
        {
          ok?: boolean;
          aboutOurs?: boolean;
          aboutCompetitor?: boolean;
          matchedOurs?: string[];
          matchedCompetitor?: string[];
          subject?: "ours" | "competitor" | "neutral";
          subjectCompetitor?: string | null;
          form?: { key: string; label: string };
        }
      >;
    };
    for (const [url, p] of Object.entries(parsedPages.pages ?? {})) {
      if (p.ok) {
        scrapedPages.set(url, {
          aboutOurs: !!p.aboutOurs,
          aboutCompetitor: !!p.aboutCompetitor,
          matchedOurs: p.matchedOurs ?? [],
          matchedCompetitor: p.matchedCompetitor ?? [],
          subject: p.subject,
          subjectCompetitor: p.subjectCompetitor,
          form: p.form,
        });
      }
    }
  } catch {
    // 캐시 없음 — proxy(제목+문맥)만 사용
  }
  let scrapedHitCount = 0;

  const buckets = new Map<
    string,
    {
      label: string;
      count: number;
      owned: number;
      competitor: number;
      third: number;
      subjOurs: number; // 콘텐츠가 우리를 다룸 (제목/문맥에 자사 등장)
      subjComp: number; // 콘텐츠가 경쟁사를 다룸
      subjNone: number; // 둘 다 미등장
      domains: Map<string, number>;
      brands: Map<string, number>; // 채널 × 브랜드(넓은 귀속)
    }
  >();
  const domainStats = new Map<string, DomainAccumulator>();
  const axisAccum = new Map<
    string,
    { n: number; ours: number; competitor: number; neutral: number; unclassified: number; forms: Map<string, number> }
  >();
  const urlStats = new Map<string, UrlAccumulator>();
  const patternStats = new Map<string, PatternAccumulator>();
  const topicStats = new Map<string, TopicAccumulator>();
  const evidenceStats = new Map<string, EvidencePointAccumulator>();
  const allUsageExamples: CitationUsageExample[] = [];
  const uniq = new Set<string>();
  let total = 0;
  let evidenceContextCount = 0;
  let respWith = 0;
  let ownedCitationCount = 0;
  let competitorCitationCount = 0;

  for (const row of rows) {
    const citations = finalCitationsForRawResponse(row)
      .map((citation) => ({
        rawUrl: citation.url.trim(),
        url: canonicalCitationUrl(citation.url),
        title: citation.title.trim(),
      }))
      .filter((citation) => citation.url);
    if (citations.length > 0) respWith++;

    const parsedRun = parsedByRun.get(runKey(row));
    const context = contextFor(row, parsedRun);
    const responseKey = runKey(row);
    const categoryKey = context.categoryCode || "UNKNOWN";

    for (const citation of citations) {
      const host = hostnameOf(citation.url);
      if (!host) continue;
      const cleanHost = cleanHostname(host);
      // 도메인 집계 키 — 멀티테넌트 블로그 플랫폼은 루트로 묶음(tistory 등). 분류는 실제 호스트 기준.
      const groupHost = groupingHost(cleanHost);
      let bucket = bucketFor(cleanHost);
      const affiliation = sourceAffiliation(cleanHost, profile, citation.url);
      // 1) 브랜드 자기 도메인(자사/경쟁사/AI가 언급한 브랜드)이면 공식·1차 — 1차 출처가 경로보다 우선.
      //    (자사 공식몰의 /product 페이지를 '커머스'로 오분류하지 않도록 휴리스틱보다 앞에 둔다.)
      //    기관(.go.kr 등)은 공식이 아니라 레퍼런스로 — 아래 heuristicBucket 에서 처리.
      if (
        bucket.key === "etc" &&
        (affiliation === "owned" ||
          affiliation === "competitor" ||
          // AI가 언급한 브랜드의 자기 도메인 → 1차 출처(공식). 경쟁사 등록 불필요.
          matchesHostKeyword(cleanHost, detectedBrandNames))
      ) {
        bucket = { key: "official", label: "공식·1차" };
      }
      // 2) 그래도 미분류(=제3자 롱테일)면 URL/호스트 패턴으로 추정 분류.
      if (bucket.key === "etc") {
        const guessed = heuristicBucket(cleanHost, citation.url, citation.title);
        if (guessed) bucket = guessed;
      }
      // 콘텐츠 유형 — 스크랩 분류(LLM/구조화) 우선, 없으면 url+title 휴리스틱.
      const scrapedForm = scrapedPages.get(citation.url)?.form;
      const form = scrapedForm ?? inferContentForm(citation.url, citation.title, bucket.key);
      const topic = inferTopic(citation.url, citation.title, context.promptText);
      const claims = extractCitationClaims(
        row.response,
        citation.rawUrl,
        citation.url,
        citation.title,
      );
      const basisClaims = claims.length > 0
        ? claims
        : [fallbackCitationClaim(citation.title, context.promptText)];
      // 브랜드별 인용(넓은 귀속) — 제목 + AI 문맥에서 다뤄진 모든 브랜드 + 공식 도메인. 다중 허용.
      const attributedBrands = attributeBrands(
        `${citation.title} ${basisClaims.join(" ")}`,
        cleanHost,
        brandAliasEntries,
        brandGroups,
      );
      for (const b of attributedBrands) addCount(brandCounts, b);
      const evidencePoints = inferEvidencePoints(
        basisClaims.join(" "),
        citation.title,
        context.promptText,
        topic.key,
      );
      const primaryEvidence = evidencePoints[0] ?? {
        key: "general_info",
        label: evidenceMetaFor("general_info").label,
      };
      const urlKey = citation.url;

      // 콘텐츠 주체 — "이 출처가 누구를 다루나".
      // 자사/경쟁사 공식 도메인이면 소속이 곧 주체 (우리 공식 페이지는 본문의 부수적 타사 언급에 흔들리지 않음).
      // 제3자 출처만 내용(제목 + 스크랩 본문) 기반으로 판정. basisClaims(AI 응답 문맥)는 모든 브랜드를 언급하므로 제외.
      const subjectText = citation.title || "";
      const page = scrapedPages.get(citation.url);
      if (page) scrapedHitCount++;
      let aboutOurs: boolean;
      let aboutCompetitor: boolean;
      if (affiliation === "owned") {
        aboutOurs = true;
        aboutCompetitor = false;
      } else if (affiliation === "competitor") {
        aboutOurs = false;
        aboutCompetitor = true;
      } else if (page?.subject) {
        // 스크랩 LLM 분류 우선 — "이 페이지가 주로 누구를 다루나".
        // 단, 그라운딩 가드: 본문에 실제 브랜드명이 등장(aboutOurs/aboutCompetitor)할 때만 신뢰한다.
        // (LLM이 같은 카테고리 유사 제품을 보고 ours/competitor 로 환각하는 것을 차단.)
        aboutOurs = page.subject === "ours" && page.aboutOurs;
        aboutCompetitor = page.subject === "competitor" && page.aboutCompetitor;
      } else {
        aboutOurs = mentionsKeyword(subjectText, profile.brandKeywords) || page?.aboutOurs === true;
        // 경쟁사 매칭 전 우리 브랜드명 제거 — 부분문자열 충돌(닥터케이 ⊂ 예시병원케이) 차단.
        aboutCompetitor =
          mentionsKeyword(stripKeywords(subjectText, profile.brandKeywords), profile.competitorKeywords) ||
          page?.aboutCompetitor === true;
      }

      uniq.add(groupHost);
      total++;
      if (affiliation === "owned") ownedCitationCount++;
      if (affiliation === "competitor") competitorCitationCount++;

      // 축별 인용 전장 — 발생 횟수 기준. 주체 판정 근거가 전혀 없는 인용(스크랩 실패 +
      // 소속/키워드 미매칭)은 "중립"으로 오인 집계하지 않고 unclassified 로 분리한다.
      const axisId = (promptAxes?.get(row.prompt_id) ?? "").trim();
      if (axisId) {
        let axisRow = axisAccum.get(axisId);
        if (!axisRow) {
          axisRow = { n: 0, ours: 0, competitor: 0, neutral: 0, unclassified: 0, forms: new Map() };
          axisAccum.set(axisId, axisRow);
        }
        const subjectKnown =
          affiliation !== "third_party" || Boolean(page) || aboutOurs || aboutCompetitor;
        if (!subjectKnown) {
          axisRow.unclassified++;
        } else {
          axisRow.n++;
          if (aboutOurs) axisRow.ours++;
          else if (aboutCompetitor) axisRow.competitor++;
          else axisRow.neutral++;
          addCount(axisRow.forms, form.key);
        }
      }

      let bucketRow = buckets.get(bucket.key);
      if (!bucketRow) {
        bucketRow = {
          label: bucket.label,
          count: 0,
          owned: 0,
          competitor: 0,
          third: 0,
          subjOurs: 0,
          subjComp: 0,
          subjNone: 0,
          domains: new Map(),
          brands: new Map(),
        };
        buckets.set(bucket.key, bucketRow);
      }
      bucketRow.count++;
      if (affiliation === "owned") bucketRow.owned++;
      else if (affiliation === "competitor") bucketRow.competitor++;
      else bucketRow.third++;
      if (aboutOurs) bucketRow.subjOurs++;
      if (aboutCompetitor) bucketRow.subjComp++;
      if (!aboutOurs && !aboutCompetitor) bucketRow.subjNone++;
      // 히트맵/도메인 필터의 경쟁사별 카운트 — "좁은 귀속".
      // 넓은 귀속(attributedBrands = 제목 + AI 응답 문맥)은 한 답변이 여러 상품을 추천할 때
      // 다른 상품용 인용까지 그 답변에 언급된 브랜드 전부에 잡혀 과대집계됨.
      // 여기선 제목 + "페이지 본문에 실제 등장한 브랜드 키워드"(스크래퍼가 본문 훑어 기록)만 사용.
      const groundedText = [
        subjectText,
        ...(page?.matchedOurs ?? []),
        ...(page?.subject === "competitor" && page.subjectCompetitor
          ? [page.subjectCompetitor]
          : page?.matchedCompetitor ?? []),
      ].join(" ");
      const groundedBrands = attributeBrands(groundedText, cleanHost, brandAliasEntries, brandGroups);
      // 단순 등장과 페이지의 주된 주체를 혼동하지 않는다. 예를 들어 자사 PDP 하단에
      // 경쟁사가 한 번 언급돼도 그 PDP의 모든 인용을 경쟁사 점유로 계산하면 안 된다.
      const subjectBrands = new Set(
        Array.from(groundedBrands).filter((brand) => {
          const isOurs = brandIsOurs.get(brand) ?? false;
          return (aboutOurs && isOurs) || (aboutCompetitor && !isOurs);
        }),
      );
      for (const b of subjectBrands) addCount(bucketRow.brands, b);
      addCount(bucketRow.domains, groupHost);

      let domain = domainStats.get(groupHost);
      if (!domain) {
        domain = {
          domain: groupHost,
          count: 0,
          responseKeys: new Set(),
          urls: new Map(),
          categories: new Map(),
          forms: new Map(),
          topics: new Map(),
          evidencePoints: new Map(),
          usageExamples: [],
          bucketKey: bucket.key,
          bucketLabel: bucket.label,
          affiliation,
          subjOurs: 0,
          subjComp: 0,
          subjNone: 0,
          brands: new Map(),
        };
        domainStats.set(groupHost, domain);
      }
      domain.count++;
      if (aboutOurs) domain.subjOurs++;
      if (aboutCompetitor) domain.subjComp++;
      if (!aboutOurs && !aboutCompetitor) domain.subjNone++;
      for (const b of subjectBrands) addCount(domain.brands, b);
      domain.responseKeys.add(responseKey);
      addCount(domain.urls, urlKey);
      addCount(domain.categories, categoryKey);
      addCount(domain.forms, form.key);
      addCount(domain.topics, topic.key);
      addCount(domain.evidencePoints, primaryEvidence.key);

      let url = urlStats.get(urlKey);
      if (!url) {
        url = {
          url: urlKey,
          title: citation.title,
          domain: cleanHost,
          count: 0,
          categories: new Map(),
          evidencePoints: new Map(),
          usageExamples: [],
          promptExamples: [],
          bucketKey: bucket.key,
          bucketLabel: bucket.label,
          formKey: form.key,
          formLabel: form.label,
          topicKey: topic.key,
          topicLabel: topic.label,
          affiliation,
        };
        urlStats.set(urlKey, url);
      }
      url.count++;
      if (!url.title && citation.title) url.title = citation.title;
      addCount(url.categories, categoryKey);
      addCount(url.evidencePoints, primaryEvidence.key);
      if (
        context.promptText &&
        !url.promptExamples.some((example) => example.promptId === context.promptId)
      ) {
        url.promptExamples.push({
          promptId: context.promptId,
          promptText: context.promptText,
          categoryLabel: context.categoryLabel,
        });
      }

      for (const claim of basisClaims) {
        const claimEvidence = inferEvidencePoints(
          claim,
          citation.title,
          context.promptText,
          topic.key,
        )[0] ?? primaryEvidence;
        const example: CitationUsageExample = {
          claim,
          evidencePointKey: claimEvidence.key,
          evidencePointLabel: claimEvidence.label,
          sourceTitle: citation.title || cleanHost,
          sourceUrl: citation.url,
          promptText: context.promptText,
          categoryLabel: context.categoryLabel,
        };
        evidenceContextCount++;
        pushUniqueExample(url.usageExamples, example, 5);
        pushUniqueExample(domain.usageExamples, example, 6);
        pushUniqueExample(allUsageExamples, example, 16);

        let evidenceRow = evidenceStats.get(claimEvidence.key);
        if (!evidenceRow) {
          evidenceRow = {
            key: claimEvidence.key,
            label: claimEvidence.label,
            count: 0,
            domains: new Map(),
            claims: new Map(),
            examples: [],
          };
          evidenceStats.set(claimEvidence.key, evidenceRow);
        }
        evidenceRow.count++;
        addCount(evidenceRow.domains, cleanHost);
        addCount(evidenceRow.claims, claim);
        pushUniqueExample(evidenceRow.examples, example, 5);
      }

      let pattern = patternStats.get(form.key);
      if (!pattern) {
        pattern = {
          key: form.key,
          label: form.label,
          count: 0,
          domains: new Map(),
          titles: new Map(),
          buckets: new Map(),
        };
        patternStats.set(form.key, pattern);
      }
      pattern.count++;
      addCount(pattern.domains, cleanHost);
      addCount(pattern.titles, citation.title || cleanHost);
      addCount(pattern.buckets, bucket.key);

      let topicRow = topicStats.get(topic.key);
      if (!topicRow) {
        topicRow = {
          key: topic.key,
          label: topic.label,
          count: 0,
          domains: new Map(),
          titles: new Map(),
        };
        topicStats.set(topic.key, topicRow);
      }
      topicRow.count++;
      addCount(topicRow.domains, cleanHost);
      addCount(topicRow.titles, citation.title || cleanHost);
    }
  }
  if (total === 0) return null;

  const allUrlRows = urlRowsFrom(urlStats, total);
  const urlRowByUrl = new Map(allUrlRows.map((row) => [row.url, row]));

  const bucketsArr: CitationBucket[] = Array.from(buckets.entries())
    .map(([key, v]) => ({
      key,
      label: v.label,
      count: v.count,
      pct: (v.count / total) * 100,
      ownedCount: v.owned,
      competitorCount: v.competitor,
      thirdPartyCount: v.third,
      subjectOursCount: v.subjOurs,
      subjectCompetitorCount: v.subjComp,
      subjectNoneCount: v.subjNone,
      brandCounts: Object.fromEntries(v.brands),
      topDomains: topCountRows(v.domains, 5).map(({ key: domain, count }) => ({ domain, count })),
    }))
    .sort((a, b) => {
      if (a.key === "etc" && b.key !== "etc") return 1;
      if (b.key === "etc" && a.key !== "etc") return -1;
      return b.count - a.count;
    });

  const domainRows: CitationDomainRow[] = Array.from(domainStats.values())
    .map((stat) => {
      const topForms = facetsFrom(stat.forms, stat.count, (key) => FORM_META[key]?.label ?? key, 3);
      const topTopics = facetsFrom(
        stat.topics,
        stat.count,
        (key) => TOPIC_RULES.find((rule) => rule.key === key)?.label ?? "일반 정보",
        3,
      );
      const advice = domainAdvice(stat, topForms, topTopics);
      return {
        domain: stat.domain,
        count: stat.count,
        pct: (stat.count / total) * 100,
        responseCount: stat.responseKeys.size,
        uniqueUrls: stat.urls.size,
        oursCount: stat.subjOurs,
        noneCount: stat.subjNone,
        competitorCount: stat.subjComp,
        brandCounts: Object.fromEntries(stat.brands),
        bucketKey: stat.bucketKey,
        bucketLabel: stat.bucketLabel,
        affiliation: stat.affiliation,
        categoryMix: facetsFrom(stat.categories, stat.count, categoryLabelFor, 4),
        evidencePoints: facetsFrom(stat.evidencePoints, stat.count, (key) => evidenceMetaFor(key).label, 4),
        usageExamples: stat.usageExamples.slice(0, 4),
        topUrls: topCountRows(stat.urls, 3)
          .map(({ key }) => urlRowByUrl.get(key))
          .filter((row): row is CitationUrlRow => Boolean(row)),
        topForms,
        topTopics,
        priorityScore: priorityScore(stat),
        targetReason: advice.reason,
        targetAction: advice.action,
      };
    })
    .sort((a, b) => b.priorityScore - a.priorityScore || b.count - a.count);

  const patterns: CitationPattern[] = Array.from(patternStats.values())
    .map((pattern) => {
      const meta = FORM_META[pattern.key] ?? FORM_META.etc;
      return {
        key: pattern.key,
        label: pattern.label,
        count: pattern.count,
        pct: (pattern.count / total) * 100,
        byBucket: Object.fromEntries(pattern.buckets),
        topDomains: topCountRows(pattern.domains, 4).map(({ key: domain, count }) => ({
          domain,
          count,
        })),
        sampleTitles: topCountRows(pattern.titles, 3).map(({ key }) => key),
        why: meta.why,
        playbook: meta.playbook,
      };
    })
    .sort((a, b) => b.count - a.count);

  const topics: CitationTopic[] = Array.from(topicStats.values())
    .map((topic) => ({
      key: topic.key,
      label: topic.label,
      count: topic.count,
      pct: (topic.count / total) * 100,
      topDomains: topCountRows(topic.domains, 4).map(({ key: domain, count }) => ({
        domain,
        count,
      })),
      sampleTitles: topCountRows(topic.titles, 3).map(({ key }) => key),
    }))
    .sort((a, b) => b.count - a.count);

  const opportunities = domainRows.slice(0, 8).map((domain, index): CitationOpportunity => ({
    domain: domain.domain,
    bucketLabel: domain.bucketLabel,
    affiliation: domain.affiliation,
    count: domain.count,
    pct: domain.pct,
    priority: priorityLabel(index),
    targetReason: domain.targetReason,
    targetAction: domain.targetAction,
    topForms: domain.topForms,
    topTopics: domain.topTopics,
    exampleTitle: domain.topUrls[0]?.title ?? domain.domain,
  }));
  const evidencePoints = evidenceRowsFrom(
    evidenceStats,
    Math.max(1, evidenceContextCount),
  );
  const sourceTraits = sourceTraitsFrom(evidencePoints);
  const actionPlan = buildActionPlan({
    total,
    ownedCitationCount,
    competitorCitationCount,
    buckets: bucketsArr,
    domainRows,
    patterns,
    topics,
    opportunities,
    sourceTraits,
    usageExamples: allUsageExamples,
    profile,
  });

  const brandCitations: CitationBrandRow[] = Array.from(brandCounts, ([brand, count]) => ({
    brand,
    count,
    isOurs: brandIsOurs.get(brand) ?? false,
  }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 12);

  const axisStats: CitationAxisStat[] | null =
    promptAxes && axisAccum.size > 0
      ? Array.from(axisAccum, ([axisId, v]) => ({
          axisId,
          n: v.n,
          ours: v.ours,
          competitor: v.competitor,
          neutral: v.neutral,
          unclassified: v.unclassified,
          forms: topCountRows(v.forms, 6).map(({ key, count }) => ({
            key,
            label: FORM_META[key]?.label ?? key,
            count,
          })),
        }))
      : null;

  const summary: CitationSummary = {
    totalCitations: total,
    responsesWithCitation: respWith,
    totalResponses: rows.length,
    uniqueDomains: uniq.size,
    pagesAnalyzed: scrapedHitCount,
    brandCitations,
    ownedCitationCount,
    ownedShare: (ownedCitationCount / total) * 100,
    competitorCitationCount,
    competitorShare: (competitorCitationCount / total) * 100,
    evidenceContextCount,
    evidencePoints: evidencePoints.slice(0, 8),
    sourceTraits,
    usageExamples: allUsageExamples.slice(0, 12),
    buckets: bucketsArr,
    topDomains: domainRows.slice(0, 50),
    topUrls: allUrlRows.slice(0, 12),
    patterns: patterns.slice(0, 8),
    topics: topics.slice(0, 8),
    opportunities,
    actionPlan,
    axisStats,
  };
  citationSummaryCache.set(cacheKey, {
    raw: rawSig,
    parsed: parsedSig,
    pages: pagesSig,
    value: summary,
  });
  return summary;
}
