import { categoryLabelFor, evidenceMetaFor, facetsFrom, topCountRows } from "./classify";
import type { BrandProfile, CitationActionItem, CitationActionPlan, CitationBucket, CitationConcreteMove, CitationContentBrief, CitationDomainRow, CitationEvidencePoint, CitationFacet, CitationOpportunity, CitationPageFix, CitationPattern, CitationSourceTactic, CitationSourceTrait, CitationTopic, CitationUrlRow, CitationUsageExample, DomainAccumulator, EvidencePointAccumulator, UrlAccumulator } from "./types";

export function domainAdvice(
  stat: DomainAccumulator,
  topForms: CitationFacet[],
  topTopics: CitationFacet[],
): { reason: string; action: string } {
  const mainForm = topForms[0]?.label ?? "정보성 페이지";
  const mainTopic = topTopics[0]?.label ?? "일반 정보";
  if (stat.affiliation === "owned") {
    return {
      reason: `자사 도메인이 ${mainForm} 형태로 ${mainTopic} 질문의 근거가 되고 있습니다.`,
      action: "이미 잡힌 페이지를 중심으로 비교표, FAQ, 소재/가격/사용 상황 문장을 더 촘촘히 보강하세요.",
    };
  }
  if (stat.affiliation === "competitor") {
    return {
      reason: `경쟁사 공식 출처가 ${mainTopic} 판단 근거를 가져가고 있습니다.`,
      action: "같은 질문 의도에 답하는 자사 비교/대체 콘텐츠를 만들고, 경쟁사명 포함 FAQ를 별도 섹션으로 두세요.",
    };
  }
  if (stat.bucketKey === "news" || stat.bucketKey === "fashion_media") {
    return {
      reason: `AI가 제3자 매체의 ${mainForm}를 신뢰 근거로 사용합니다.`,
      action: "전문 매체나 보도자료에 카테고리 포지셔닝, 차별점, 대표 제품명이 함께 남도록 공략하세요.",
    };
  }
  if (["naver_blog", "tistory", "other_blog"].includes(stat.bucketKey)) {
    return {
      reason: `블로그/가이드형 글이 ${mainTopic} 선택 기준을 대신 설명하고 있습니다.`,
      action: "비교형 가이드, 구매 전 체크리스트, 장단점 정리 글을 외부 블로그와 자사 매거진에 함께 발행하세요.",
    };
  }
  if (["community", "naver_cafe", "naver_kin"].includes(stat.bucketKey)) {
    return {
      reason: `커뮤니티형 질문/후기가 ${mainTopic} 불안을 설명하는 근거로 쓰입니다.`,
      action: "반복 질문을 FAQ와 후기 요약으로 흡수하고, 실제 사용 맥락별 답변 페이지를 만드세요.",
    };
  }
  return {
    reason: `${stat.bucketLabel} 출처가 ${mainTopic} 질문에서 반복 인용됩니다.`,
    action: "반복 인용되는 제목과 URL 구조를 기준으로 같은 주제의 공식 콘텐츠와 외부 레퍼런스를 동시에 확보하세요.",
  };
}

export function priorityScore(stat: DomainAccumulator): number {
  const affiliationBoost =
    stat.affiliation === "competitor" ? 1.35 : stat.affiliation === "third_party" ? 1.15 : 1;
  return stat.count * affiliationBoost + stat.urls.size * 0.35 + stat.categories.size * 0.75;
}

export function priorityLabel(index: number): CitationOpportunity["priority"] {
  if (index < 2) return "최우선";
  if (index < 5) return "높음";
  return "중간";
}

export function urlRowsFrom(
  urlStats: Map<string, UrlAccumulator>,
  total: number,
): CitationUrlRow[] {
  return Array.from(urlStats.values())
    .map((v) => ({
      url: v.url,
      title: v.title || v.domain,
      domain: v.domain,
      count: v.count,
      pct: (v.count / total) * 100,
      bucketKey: v.bucketKey,
      bucketLabel: v.bucketLabel,
      formKey: v.formKey,
      formLabel: v.formLabel,
      topicKey: v.topicKey,
      topicLabel: v.topicLabel,
      affiliation: v.affiliation,
      categoryMix: facetsFrom(v.categories, v.count, categoryLabelFor, 4),
      evidencePoints: facetsFrom(v.evidencePoints, Math.max(1, v.count), (key) => evidenceMetaFor(key).label, 4),
      usageExamples: v.usageExamples.slice(0, 3),
      promptExamples: v.promptExamples.slice(0, 2),
    }))
    .sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));
}

export function evidenceLabel(domain: CitationDomainRow | CitationOpportunity): string {
  const topic = domain.topTopics[0]?.label;
  const form = domain.topForms[0]?.label;
  const detail = [form, topic].filter(Boolean).join(" · ");
  return `${domain.domain} ${domain.count}건${detail ? ` (${detail})` : ""}`;
}

export function topicSections(topicKey: string): string[] {
  if (topicKey === "material_quality") {
    return [
      "핵심 소재/성분/기술을 표로 정리",
      "민감한 사용자가 확인할 주의점",
      "경쟁 제품과 다른 검증 포인트",
      "자주 묻는 품질 질문 5개",
    ];
  }
  if (topicKey === "price_value") {
    return [
      "가격대별 추천 기준",
      "정가/할인가/구성품 기준 비교",
      "비싸게 느껴지는 이유와 납득 근거",
      "예산별 대안 선택표",
    ];
  }
  if (topicKey === "style_fit") {
    return [
      "체형/상황별 맞는 핏",
      "실패하기 쉬운 실루엣",
      "색상과 기본 조합 예시",
      "비슷한 무드의 경쟁 브랜드와 차이",
    ];
  }
  if (topicKey === "review_trust") {
    return [
      "만족 후기와 불만 후기를 함께 요약",
      "3개월/6개월/1년 뒤 체크 포인트",
      "후회가 생기는 조건",
      "구매 전 확인할 실제 질문",
    ];
  }
  if (topicKey === "usage_context") {
    return [
      "사용자 상황별 추천/비추천",
      "처음 쓰는 사람을 위한 선택 기준",
      "선물/가족/직장인 등 페르소나별 답변",
      "상황별 FAQ",
    ];
  }
  if (topicKey === "brand_story") {
    return [
      "브랜드 정체성과 대표 라인",
      "공식 판매처/입점/매장 정보",
      "대표 제품과 가격대",
      "언론/인증/수상 같은 신뢰 근거",
    ];
  }
  return [
    "구매자가 실제로 묻는 질문",
    "선택 기준과 제외 기준",
    "대표 제품/대안 비교",
    "마지막에 바로 답하는 요약 FAQ",
  ];
}

export function contentTitleFor(topic: CitationTopic): string {
  if (topic.key === "material_quality") return "소재·품질 검증 가이드";
  if (topic.key === "price_value") return "가격대별 선택 기준과 가성비 비교";
  if (topic.key === "style_fit") return "핏·스타일 선택 가이드";
  if (topic.key === "review_trust") return "장기 사용 후기와 후회 포인트 정리";
  if (topic.key === "usage_context") return "상황별 추천/비추천 가이드";
  if (topic.key === "brand_story") return "브랜드 공식 정보와 대표 라인 정리";
  if (topic.key === "ranking_alternative") return "대안 브랜드 비교표";
  return `${topic.label} 질문 대응 가이드`;
}

export function distributionTargets(pattern: CitationPattern | undefined, topBucket: CitationBucket | undefined): string[] {
  const targets = ["자사 매거진/블로그", "관련 PDP FAQ"];
  if (!pattern) return targets;
  if (pattern.key === "article") targets.push("보도자료/전문 매체 피칭");
  if (pattern.key === "blog_guide") targets.push("네이버 블로그/외부 리뷰");
  if (pattern.key === "review") targets.push("후기 모음 페이지");
  if (pattern.key === "product") targets.push("카테고리 랜딩 페이지");
  if (topBucket && ["news", "fashion_media"].includes(topBucket.key)) targets.push(topBucket.label);
  return Array.from(new Set(targets));
}

export function sourceTacticFor(domain: CitationDomainRow): CitationSourceTactic {
  const form = domain.topForms[0]?.label ?? "정보성 페이지";
  const topic = domain.topTopics[0]?.label ?? "반복 질문";
  const evidence = `${domain.domain}에서 ${domain.count}건 인용 · ${form} · ${topic}`;

  if (domain.affiliation === "owned") {
    return {
      source: domain.domain,
      channel: domain.bucketLabel,
      tactic: "이미 인용되는 자사 페이지를 기준 페이지로 확장",
      pitch: "상단 요약, 비교표, FAQ, 최신 가격/라인업 문장을 추가해서 같은 질문에서 더 자주 인용되게 만듭니다.",
      evidence,
    };
  }
  if (domain.affiliation === "competitor") {
    return {
      source: domain.domain,
      channel: domain.bucketLabel,
      tactic: "경쟁사 공식 출처를 대체할 비교 페이지 제작",
      pitch: "경쟁사명과 상황 키워드를 포함한 대체/비교 콘텐츠를 만들고 자사 장점이 먼저 읽히게 구성합니다.",
      evidence,
    };
  }
  if (["news", "fashion_media"].includes(domain.bucketKey)) {
    return {
      source: domain.domain,
      channel: domain.bucketLabel,
      tactic: "전문 매체/보도자료 피칭",
      pitch: "카테고리 정의, 대표 제품, 차별점, 가격대, 인증/성과가 한 문단에 들어가는 기사 소재를 제공합니다.",
      evidence,
    };
  }
  if (["naver_blog", "tistory", "other_blog"].includes(domain.bucketKey)) {
    return {
      source: domain.domain,
      channel: domain.bucketLabel,
      tactic: "외부 가이드/리뷰 원고 공략",
      pitch: "AI가 가져가는 선택 기준 문장을 그대로 포함한 비교형 리뷰나 구매 전 체크리스트를 발행합니다.",
      evidence,
    };
  }
  if (["community", "naver_cafe", "naver_kin"].includes(domain.bucketKey)) {
    return {
      source: domain.domain,
      channel: domain.bucketLabel,
      tactic: "커뮤니티 질문을 공식 FAQ로 회수",
      pitch: "반복되는 불안과 질문을 자사 FAQ/후기 요약으로 답해 커뮤니티 출처 의존도를 낮춥니다.",
      evidence,
    };
  }
  return {
    source: domain.domain,
    channel: domain.bucketLabel,
    tactic: "반복 인용되는 페이지 구조 복제",
    pitch: "제목, 목차, 비교 기준, 근거 문장을 분석해 같은 질문 의도를 더 명확히 답하는 공식 콘텐츠를 만듭니다.",
    evidence,
  };
}

export function sourceRoleFor(domain: CitationDomainRow): string {
  if (domain.affiliation === "owned") return "이미 인용되는 자사 근거";
  if (domain.affiliation === "competitor") return "AI가 참고한 경쟁사 공식 근거";
  if (["news", "fashion_media"].includes(domain.bucketKey)) return "외부 신뢰 매체";
  if (["naver_blog", "tistory", "other_blog"].includes(domain.bucketKey)) return "외부 가이드/리뷰 채널";
  if (["community", "naver_cafe", "naver_kin"].includes(domain.bucketKey)) return "사용자 질문/후기 채널";
  if (domain.bucketKey === "shop") return "쇼핑/상품 정보 채널";
  return "반복 인용 외부 출처";
}

export function actionTypeFor(domain: CitationDomainRow): string {
  if (domain.affiliation === "owned") return "자사 페이지 보강";
  if (domain.affiliation === "competitor") return "비교 콘텐츠로 탈취";
  if (["news", "fashion_media"].includes(domain.bucketKey)) return "보도자료/기고 피칭";
  if (["naver_blog", "tistory", "other_blog"].includes(domain.bucketKey)) return "외부 리뷰/가이드 발행";
  if (["community", "naver_cafe", "naver_kin"].includes(domain.bucketKey)) return "공식 FAQ로 회수";
  if (domain.bucketKey === "shop") return "상품 정보 구조화";
  return "동일 의도 콘텐츠 제작";
}

export function titleKeyword(profile: BrandProfile): string {
  return profile.brandName || profile.brandKeywords[0] || "우리 브랜드";
}

export function categoryKeyword(profile: BrandProfile): string {
  return profile.productCategory || "해당 카테고리";
}

export function concreteAssetTitle(domain: CitationDomainRow, profile: BrandProfile): string {
  const brand = titleKeyword(profile);
  const category = categoryKeyword(profile);
  const topic = domain.topTopics[0]?.label ?? "선택 기준";

  if (domain.affiliation === "competitor") {
    return `${brand} vs 경쟁 브랜드: ${topic} 기준으로 무엇을 고를까`;
  }
  if (domain.affiliation === "owned") {
    return `${brand} ${category} 공식 ${topic} 가이드`;
  }
  if (["news", "fashion_media"].includes(domain.bucketKey)) {
    return `${brand}, ${category} ${topic} 선택 기준을 제시하다`;
  }
  if (["naver_blog", "tistory", "other_blog"].includes(domain.bucketKey)) {
    return `${brand} 구매 전 확인할 ${topic} 체크리스트`;
  }
  if (["community", "naver_cafe", "naver_kin"].includes(domain.bucketKey)) {
    return `${brand} ${topic} 자주 묻는 질문과 솔직한 답변`;
  }
  return `${brand} ${category} ${topic} 비교 가이드`;
}

export function concreteAngle(domain: CitationDomainRow, citedUrl: CitationUrlRow | undefined): string {
  const topic = domain.topTopics[0]?.label ?? citedUrl?.topicLabel ?? "선택 기준";
  const form = domain.topForms[0]?.label ?? citedUrl?.formLabel ?? "정보성 페이지";
  const evidencePoint = domain.evidencePoints[0]?.label ?? citedUrl?.evidencePoints[0]?.label;
  const question = citedUrl?.promptExamples[0]?.promptText;
  if (evidencePoint && citedUrl?.usageExamples[0]?.claim) {
    return `AI는 이 출처를 '${evidencePoint}' 근거로 붙였습니다. 같은 질문에서 자사 관점의 ${topic} 답변을 더 명확히 만들어야 합니다.`;
  }
  if (question) {
    return `AI가 '${question}' 같은 질문에서 ${form}를 근거로 삼으므로, 같은 질문에 자사 관점의 ${topic} 답변을 제공합니다.`;
  }
  return `AI가 ${form} 형태의 출처를 ${topic} 판단 근거로 삼으므로, 같은 구조의 자사/외부 근거를 만듭니다.`;
}

export function mustIncludeFor(domain: CitationDomainRow, profile: BrandProfile): string[] {
  const brand = titleKeyword(profile);
  const category = categoryKeyword(profile);
  const topic = domain.topTopics[0]?.label ?? "선택 기준";
  const base = [
    `${brand}와 ${category}를 첫 문단에 함께 표기`,
    `${topic} 기준을 표로 정리`,
    "추천 대상과 비추천 대상을 모두 명시",
  ];
  if (domain.affiliation === "competitor") {
    base.push("경쟁사명 포함 비교 문장", "가격/품질/사용 상황별 선택 기준");
  } else if (["news", "fashion_media"].includes(domain.bucketKey)) {
    base.push("대표 제품명, 출시/운영 맥락, 숫자로 말할 수 있는 근거");
  } else if (["naver_blog", "tistory", "other_blog"].includes(domain.bucketKey)) {
    base.push("실사용 장단점, 구매 전 체크리스트, 대안 비교");
  } else if (["community", "naver_cafe", "naver_kin"].includes(domain.bucketKey)) {
    base.push("불만/후회 조건에 대한 직접 답변", "짧은 FAQ 5개 이상");
  } else {
    base.push("FAQ schema에 넣을 수 있는 질문형 문장");
  }
  return Array.from(new Set(base)).slice(0, 6);
}

export function publishWhereFor(domain: CitationDomainRow): string[] {
  if (domain.affiliation === "owned") return [`자사 ${domain.domain}`, "PDP FAQ", "카테고리 랜딩"];
  if (domain.affiliation === "competitor") return ["자사 비교 허브", "PDP 하단 비교 FAQ", "네이버 블로그 비교 글"];
  if (["news", "fashion_media"].includes(domain.bucketKey)) return [domain.domain, "동종 전문 매체", "자사 뉴스룸"];
  if (["naver_blog", "tistory", "other_blog"].includes(domain.bucketKey)) return [domain.domain, "네이버 블로그", "자사 매거진"];
  if (["community", "naver_cafe", "naver_kin"].includes(domain.bucketKey)) return ["자사 FAQ", "후기 요약 페이지", "네이버 블로그 Q&A"];
  return [domain.domain, "자사 매거진", "관련 PDP"];
}

export function pageToFixFor(domain: CitationDomainRow): string {
  if (domain.affiliation === "owned") return `${domain.domain}에서 이미 인용된 URL의 상단 요약/FAQ`;
  if (domain.affiliation === "competitor") return "자사 비교/대안 허브";
  if (domain.topForms.some((form) => form.key === "product")) return "PDP와 카테고리 페이지";
  if (domain.topForms.some((form) => form.key === "review")) return "후기/리뷰 요약 페이지";
  if (domain.topTopics.some((topic) => topic.key === "brand_story")) return "About/브랜드 소개 페이지";
  return "자사 매거진 또는 FAQ 허브";
}

export function buildConcreteMoves(
  domainRows: CitationDomainRow[],
  profile: BrandProfile,
): CitationConcreteMove[] {
  return domainRows.slice(0, 5).map((domain, index): CitationConcreteMove => {
    const citedUrl = domain.topUrls[0];
    const observedQuestion = citedUrl?.promptExamples[0]?.promptText || "해당 출처가 반복 인용된 질문군";
    const topicKey = domain.topTopics[0]?.key ?? citedUrl?.topicKey ?? "general";
    const basisClaims = [
      ...(citedUrl?.usageExamples.map((example) => example.claim) ?? []),
      ...domain.usageExamples.map((example) => example.claim),
    ].filter((claim, claimIndex, arr) => claim && arr.indexOf(claim) === claimIndex).slice(0, 3);
    const sourceTraits = domain.evidencePoints
      .slice(0, 3)
      .map((point) => `${point.label} ${point.pct.toFixed(0)}%`);
    return {
      priority: index === 0 ? "1순위" : index < 3 ? "2순위" : "3순위",
      source: domain.domain,
      sourceRole: sourceRoleFor(domain),
      citedPageTitle: citedUrl?.title || domain.domain,
      citedPageUrl: citedUrl?.url || "",
      observedQuestion,
      insight: concreteAngle(domain, citedUrl),
      basisClaims,
      sourceTraits,
      actionType: actionTypeFor(domain),
      assetTitle: concreteAssetTitle(domain, profile),
      assetAngle: `인용된 ${domain.bucketLabel} 문법을 따라가되, ${titleKeyword(profile)}가 답의 기준이 되도록 재작성합니다.`,
      mustInclude: mustIncludeFor(domain, profile),
      outline: topicSections(topicKey),
      publishWhere: publishWhereFor(domain),
      pageToFix: pageToFixFor(domain),
      successMetric: `${domain.domain} 의존도를 낮추고 다음 감사에서 자사/브랜드명 포함 URL 인용을 1건 이상 확보`,
    };
  });
}

export function evidenceRowsFrom(
  evidenceStats: Map<string, EvidencePointAccumulator>,
  evidenceTotal: number,
): CitationEvidencePoint[] {
  if (evidenceTotal <= 0) return [];
  return Array.from(evidenceStats.values())
    .map((item) => ({
      key: item.key,
      label: item.label,
      count: item.count,
      pct: (item.count / evidenceTotal) * 100,
      topDomains: topCountRows(item.domains, 4).map(({ key: domain, count }) => ({
        domain,
        count,
      })),
      sampleClaims: topCountRows(item.claims, 3).map(({ key }) => key),
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

export function sourceTraitsFrom(evidencePoints: CitationEvidencePoint[]): CitationSourceTrait[] {
  return evidencePoints.slice(0, 6).map((point) => {
    const meta = evidenceMetaFor(point.key);
    return {
      trait: point.label,
      count: point.count,
      pct: point.pct,
      whyItGetsCited: meta.whyItGetsCited,
      howToReplicate: meta.howToReplicate,
      sampleClaims: point.sampleClaims,
      topDomains: point.topDomains,
    };
  });
}

export function buildActionPlan({
  total,
  ownedCitationCount,
  competitorCitationCount,
  buckets,
  domainRows,
  patterns,
  topics,
  opportunities,
  sourceTraits,
  usageExamples,
  profile,
}: {
  total: number;
  ownedCitationCount: number;
  competitorCitationCount: number;
  buckets: CitationBucket[];
  domainRows: CitationDomainRow[];
  patterns: CitationPattern[];
  topics: CitationTopic[];
  opportunities: CitationOpportunity[];
  sourceTraits: CitationSourceTrait[];
  usageExamples: CitationUsageExample[];
  profile: BrandProfile;
}): CitationActionPlan {
  const ownedShare = total > 0 ? (ownedCitationCount / total) * 100 : 0;
  const competitorShare = total > 0 ? (competitorCitationCount / total) * 100 : 0;
  const topPattern = patterns[0];
  const topTopic = topics[0];
  const topBucket = buckets[0];
  const topTrait = sourceTraits[0];
  const topExternal = domainRows.find((row) => row.affiliation === "third_party");
  const topCompetitor = domainRows.find((row) => row.affiliation === "competitor");
  const topOwned = domainRows.find((row) => row.affiliation === "owned");
  const externalEvidence = opportunities.filter((o) => o.affiliation === "third_party").slice(0, 3);
  const concreteMoves = buildConcreteMoves(domainRows, profile);
  const firstExternalMove = concreteMoves.find((move) =>
    domainRows.find((row) => row.domain === move.source)?.affiliation === "third_party",
  );

  const headline =
    ownedShare < 20
      ? "자사 페이지보다 외부 자료가 AI의 근거를 가져가고 있습니다."
      : "자사 인용은 잡혔고, 이제 같은 문법으로 인용 면적을 넓혀야 합니다.";
  const diagnosis = [
    topPattern ? `가장 잘 먹히는 글 형태는 '${topPattern.label}'입니다` : "",
    topTopic ? `핵심 주제는 '${topTopic.label}'입니다` : "",
    topTrait ? `실제 인용 문맥에서 가장 많이 쓰인 근거는 '${topTrait.trait}'입니다` : "",
    topBucket ? `주요 채널은 '${topBucket.label}'입니다` : "",
  ]
    .filter(Boolean)
    .join(". ");

  const nextActions: CitationActionItem[] = [
    {
      priority: "이번 주",
      title:
        ownedShare < 20
          ? "자사 공식 근거 페이지를 1개 새로 만드세요"
          : "이미 인용되는 자사 페이지를 기준 페이지로 키우세요",
      why:
        ownedShare < 20
          ? `현재 자사 인용 점유가 ${ownedShare.toFixed(0)}%라서 AI가 판단할 때 외부 출처에 더 기대고 있습니다.`
          : `자사 인용 점유가 ${ownedShare.toFixed(0)}%라서 이미 잡힌 페이지를 확장하면 효율이 좋습니다.`,
      doNow: [
        `${topTopic?.label ?? "핵심 구매 질문"}에 답하는 랜딩/FAQ를 만듭니다.`,
        `${topPattern?.label ?? "반복 인용 글"}의 목차를 참고해 요약, 비교표, 체크리스트를 넣습니다.`,
        topTrait?.howToReplicate ?? "제품명, 경쟁사명, 가격대, 사용 상황을 한 문단 안에 함께 넣습니다.",
      ],
      evidence: [topOwned ? evidenceLabel(topOwned) : "자사 인용이 약하거나 없음"],
      successMetric: "다음 감사에서 자사 인용 점유 +10%p 또는 자사 도메인 인용 3건 이상 증가",
    },
    {
      priority: "이번 주",
      title: firstExternalMove
        ? `${firstExternalMove.source} 성격의 글을 '${firstExternalMove.assetTitle}' 각도로 심으세요`
        : "외부에서 이미 인용되는 채널에 같은 주제의 글을 심으세요",
      why: externalEvidence.length
        ? `AI가 ${externalEvidence.map((x) => x.domain).join(", ")} 같은 외부 출처를 근거로 사용합니다.`
        : "AI가 자사 밖의 신뢰 신호를 함께 확인하고 있습니다.",
      doNow: [
        firstExternalMove
          ? `우선 ${firstExternalMove.publishWhere.join(" · ")}에 배포합니다.`
          : "상위 외부 도메인 2~3곳을 골라 보도자료, 리뷰, 가이드 원고 중 하나로 접근합니다.",
        firstExternalMove
          ? `제목/각도는 '${firstExternalMove.assetTitle}'로 잡습니다.`
          : "원고에는 '누가/언제/왜 이 제품을 선택해야 하는지'를 답하는 문장을 넣습니다.",
        firstExternalMove
          ? `본문에 ${firstExternalMove.mustInclude.slice(0, 3).join(", ")}를 반드시 넣습니다.`
          : "본문 초반에 브랜드명과 카테고리명을 같이 노출합니다.",
      ],
      evidence: externalEvidence.length ? externalEvidence.map(evidenceLabel) : ["반복 인용 외부 도메인 없음"],
      successMetric: "외부 제3자 도메인에서 브랜드명 포함 신규 인용 URL 2개 확보",
    },
  ];

  if (topCompetitor || competitorShare > 0) {
    nextActions.push({
      priority: "이번 주",
      title: "경쟁사 공식 출처를 뺏어올 비교 콘텐츠를 만드세요",
      why: `경쟁사 공식 출처 점유가 ${competitorShare.toFixed(0)}%입니다. 비교 질문에서 AI는 공식 페이지를 강하게 참고합니다.`,
      doNow: [
        "경쟁사명 포함 H2H 페이지를 만듭니다.",
        "가격, 소재/성분, 사용 상황, 추천/비추천 대상을 표로 비교합니다.",
        "경쟁사를 깎기보다 '어떤 경우에는 우리 브랜드가 더 맞는지'를 명확히 씁니다.",
      ],
      evidence: topCompetitor ? [evidenceLabel(topCompetitor)] : ["경쟁사 공식 출처 인용 발생"],
      successMetric: "H2H/COMP_ONLY 질문에서 경쟁사 도메인 인용률 감소와 자사 비교 페이지 인용 발생",
    });
  }

  nextActions.push({
    priority: "다음",
    title: "AI가 쓰는 표현을 자사 문장으로 흡수하세요",
    why: topTopic
      ? `'${topTopic.label}' 주제가 반복됩니다. 이 주제의 판단 기준을 자사가 먼저 정의해야 합니다.`
      : "반복되는 질문 의도를 자사 페이지에서 먼저 답해야 합니다.",
    doNow: [
      "상위 인용 URL 제목에서 반복되는 단어를 뽑아 H2/FAQ 질문으로 바꿉니다.",
      "답변은 짧은 결론, 조건, 예외, 추천 대상 순서로 씁니다.",
      "각 FAQ 답변에 제품명과 카테고리명을 자연스럽게 포함합니다.",
    ],
    evidence: topics.slice(0, 3).map((topic) => `${topic.label} ${topic.count}건`),
    successMetric: "다음 감사에서 해당 주제 질문의 자사 언급/추천률 상승",
  });

  const contentBriefs: CitationContentBrief[] = topics.slice(0, 3).map((topic, index) => {
    const pattern = patterns[index] ?? topPattern;
    return {
      title: contentTitleFor(topic),
      intent: `AI가 '${topic.label}' 질문에 답할 때 인용할 공식 근거를 만듭니다.`,
      format: pattern?.label ?? "가이드/FAQ",
      targetTopic: topic.label,
      sourcePattern: pattern?.label ?? "반복 인용 글",
      sections: topicSections(topic.key),
      distributeTo: distributionTargets(pattern, topBucket),
    };
  });

  const pageFixes: CitationPageFix[] = [
    {
      target: "PDP/카테고리 페이지",
      change: "상단 요약, 가격대, 소재/성분, 사용 상황, 추천/비추천 대상을 표와 FAQ로 추가",
      reason: "상품 상세와 정보성 페이지는 AI가 바로 근거로 인용하기 쉬운 구조입니다.",
      checklist: [
        "첫 화면에 제품명 + 카테고리명 + 핵심 차별점 노출",
        "경쟁사/대안과 비교되는 기준 3개 이상",
        "FAQ 5개 이상과 Product/FAQ schema",
      ],
    },
    {
      target: "브랜드 소개/About 페이지",
      change: "브랜드 정체성, 대표 라인, 공식 판매처, 언론/인증/수상 근거를 한 페이지에 정리",
      reason: "AI는 브랜드 정체성이나 공식성을 확인할 때 About/stockist류 페이지를 자주 씁니다.",
      checklist: [
        "브랜드명 한글/영문/별칭 모두 표기",
        "대표 제품과 카테고리 문장화",
        "공식 판매처와 최신 업데이트 날짜 표기",
      ],
    },
    {
      target: "비교/대안 허브",
      change: "경쟁사명·대안명별 비교 페이지를 만들고 내부 링크로 묶기",
      reason: "COMP_ONLY/H2H 질문에서는 '누구 대신 무엇을 살까'에 대한 직접 답변이 필요합니다.",
      checklist: [
        "경쟁사명 포함 제목과 H1",
        "가격/품질/사용 상황/추천 대상 비교표",
        "중립적인 단점과 예외 조건 포함",
      ],
    },
  ];

  if (patterns.some((pattern) => pattern.key === "review") || topics.some((topic) => topic.key === "review_trust")) {
    pageFixes.push({
      target: "후기/리뷰 요약 페이지",
      change: "장기 사용 후기, 불만, 후회 조건, 만족 조건을 요약한 페이지 추가",
      reason: "후기성 출처가 인용될 때는 AI가 구매 불안을 해소할 근거를 찾고 있다는 뜻입니다.",
      checklist: [
        "3개월/6개월/1년 사용 후 변화",
        "좋은 후기와 나쁜 후기를 모두 요약",
        "구매 전 확인 질문을 FAQ로 전환",
      ],
    });
  }

  const sourceTactics = domainRows.slice(0, 6).map(sourceTacticFor);

  return {
    headline,
    diagnosis: diagnosis || "반복 인용되는 출처를 기준으로 공식 근거와 외부 신뢰 신호를 함께 보강해야 합니다.",
    sourceTraits,
    usageExamples: usageExamples.slice(0, 8),
    concreteMoves,
    nextActions: nextActions.slice(0, 4),
    contentBriefs,
    pageFixes,
    sourceTactics,
  };
}
