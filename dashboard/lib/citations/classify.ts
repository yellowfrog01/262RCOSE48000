import { cleanHostname } from "./source-affiliation";
import { CATEGORY_LABELS, EVIDENCE_POINT_RULES, FORM_META, TOPIC_RULES, bucketFor, heuristicBucket, hostnameOf, isInstitutionalHost, safeDecodedUrlText } from "./rules";
import type { CitationFacet, CitationUsageExample } from "./types";

export function canonicalCitationUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    for (const key of Array.from(u.searchParams.keys())) {
      if (
        key.toLowerCase().startsWith("utm_") ||
        ["fbclid", "gclid", "yclid"].includes(key.toLowerCase())
      ) {
        u.searchParams.delete(key);
      }
    }
    u.hash = "";
    return u.toString();
  } catch {
    return rawUrl.trim();
  }
}

/**
 * Reuse the citation explorer's channel/form taxonomy for call-linked
 * opportunity aggregation. `official` is supplied only after registered
 * owned/competitor domain matching; it is never inferred from a legacy stage.
 */
export function classifyCitationContentType(
  url: string,
  title: string,
  options: {
    official?: boolean;
    cachedForm?: { key: string; label: string } | null;
  } = {},
): {
  channelKey: string;
  channelLabel: string;
  formKey: string;
  formLabel: string;
} {
  const host = cleanHostname(hostnameOf(url));
  let channel = bucketFor(host);
  if (channel.key === "etc" && (options.official || isInstitutionalHost(host))) {
    channel = { key: "official", label: "공식·1차" };
  }
  if (channel.key === "etc") {
    channel = heuristicBucket(host, url, title) ?? channel;
  }
  const form = options.cachedForm ?? inferContentForm(url, title, channel.key);
  return {
    channelKey: channel.key,
    channelLabel: channel.label,
    formKey: form.key,
    formLabel: form.label,
  };
}

export function addCount(map: Map<string, number>, key: string, amount = 1) {
  map.set(key, (map.get(key) ?? 0) + amount);
}

export function topCountRows(map: Map<string, number>, limit: number): { key: string; count: number }[] {
  return Array.from(map.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key, count]) => ({ key, count }));
}

export function facetsFrom(
  map: Map<string, number>,
  total: number,
  labelFor: (key: string) => string,
  limit = 5,
): CitationFacet[] {
  if (total <= 0) return [];
  return topCountRows(map, limit).map(({ key, count }) => ({
    key,
    label: labelFor(key),
    count,
    pct: (count / total) * 100,
  }));
}

export function categoryLabelFor(key: string): string {
  return CATEGORY_LABELS[key] ?? (key || "기타");
}

// 콘텐츠 유형 추정 — 우선순위 단일 라벨(MECE). 제목 + URL 경로 기반.
export function inferContentForm(
  url: string,
  title: string,
  bucketKey: string,
): { key: string; label: string } {
  const F = (k: string) => ({ key: k, label: FORM_META[k].label });
  let path = "";
  try {
    path = new URL(url).pathname.toLowerCase();
  } catch {
    /* keep empty */
  }
  const text = `${safeDecodedUrlText(url)} ${title}`.toLowerCase();
  const isRoot = path === "" || path === "/";

  // 1) 랭킹·추천 리스트
  if (/(베스트|순위|랭킹|\d\s*선|top\s?\d|\bbest\b|ranking|추천템|추천\s*(리스트|순위|모음|\d))/.test(text)) return F("ranked_list");
  // 2) 비교
  if (/(\bvs\b|\b비교\b|compare|comparison|대결|차이점|어떤게|뭐가\s*좋)/.test(text)) return F("comparison");
  // 3) 가격·구매처
  if (/(최저가|가격비교|할인가|특가|쿠폰|\/pricing|\bprice\b|modelno|pcode|\bdeal\b)/.test(text)) return F("pricing");
  // 4) 상품 상세(PDP)
  if (/(\/product|\/products|\/goods|product_no|goods_no|\/dp\/|\/vp\/products|\/item|item\.php|it_id)/.test(text)) return F("detail");
  // 5) 카탈로그·목록
  if (/(\/category|\/categories|\/collection|\/collections|\/catalog|\/list(\/|\?|$))/.test(text)) return F("catalog");
  // 6) 가이드·문서
  if (/(\.pdf|heyzine|사용법|\bguide\b|가이드|매뉴얼|manual|how-?to|튜토리얼|tutorial|\/docs|꿀팁|총정리|하는\s?법|\b방법\b)/.test(text)) return F("guide");
  // 7) 브랜드 홈
  if (isRoot || /(\/about|\/company|회사소개|brand-?story|브랜드소개)/.test(text)) return F("homepage");
  // 8) 에디토리얼 (기사·리뷰·블로그·커뮤니티·포털)
  if (
    bucketKey === "news" || bucketKey === "blog" || bucketKey === "portal" || bucketKey === "review" || bucketKey === "community" ||
    /(\/article|\/news|\/entry|\/post|기사|뉴스|칼럼|인터뷰|리뷰|후기|review)/.test(text)
  ) return F("editorial");
  // 9) 기타
  return F("etc");
}

export function inferTopic(
  url: string,
  title: string,
  promptText: string,
): { key: string; label: string } {
  const text = `${safeDecodedUrlText(url)} ${title} ${promptText}`.toLowerCase();
  let best = { key: "general", label: "일반 정보", score: 0 };
  for (const rule of TOPIC_RULES) {
    const score = rule.keywords.reduce((sum, keyword) => {
      return text.includes(keyword.toLowerCase()) ? sum + 1 : sum;
    }, 0);
    if (score > best.score) best = { key: rule.key, label: rule.label, score };
  }
  return { key: best.key, label: best.label };
}

export function evidenceMetaFor(key: string) {
  return EVIDENCE_POINT_RULES.find((rule) => rule.key === key) ?? EVIDENCE_POINT_RULES[EVIDENCE_POINT_RULES.length - 1];
}

export function evidenceKeyFromTopic(topicKey: string): string {
  if (topicKey === "material_quality") return "material_quality";
  if (topicKey === "price_value") return "price_value";
  if (topicKey === "style_fit") return "style_fit";
  if (topicKey === "review_trust") return "review_trust";
  if (topicKey === "usage_context") return "usage_context";
  if (topicKey === "brand_story") return "brand_authority";
  if (topicKey === "ranking_alternative") return "comparison_decision";
  return "general_info";
}

export function inferEvidencePoints(
  claim: string,
  title: string,
  promptText: string,
  topicKey: string,
): { key: string; label: string }[] {
  const text = `${claim} ${title} ${promptText}`.toLowerCase();
  const scored = EVIDENCE_POINT_RULES.filter((rule) => rule.key !== "general_info")
    .map((rule) => ({
      rule,
      score: rule.keywords.reduce((sum, keyword) => {
        return text.includes(keyword.toLowerCase()) ? sum + 1 : sum;
      }, 0),
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.rule.label.localeCompare(b.rule.label));

  const picked = scored.slice(0, 2).map(({ rule }) => ({
    key: rule.key,
    label: rule.label,
  }));
  if (picked.length > 0) return picked;

  const fallback = evidenceMetaFor(evidenceKeyFromTopic(topicKey));
  return [{ key: fallback.key, label: fallback.label }];
}

export function stripMarkdownNoise(value: string): string {
  return value
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1")
    .replace(/[*_`>#]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[-•\d.)\s]+/, "")
    .trim();
}

export function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength - 1).trim()}…`;
}

export function normalizeUrlForCompare(value: string): string {
  return canonicalCitationUrl(value.replace(/[.,;]+$/g, "").trim());
}

export function contextSnippetAround(response: string, start: number, end: number): string {
  const lineStart = Math.max(0, response.lastIndexOf("\n", start) + 1);
  const nextLine = response.indexOf("\n", end);
  const lineEnd = nextLine === -1 ? response.length : nextLine;
  const line = stripMarkdownNoise(response.slice(lineStart, lineEnd));
  if (line.length >= 24) return truncateText(line, 260);

  const paraStart = Math.max(0, response.lastIndexOf("\n\n", start) + 2);
  const nextPara = response.indexOf("\n\n", end);
  const paraEnd = nextPara === -1 ? response.length : nextPara;
  const paragraph = stripMarkdownNoise(response.slice(paraStart, paraEnd));
  if (paragraph.length >= 24) return truncateText(paragraph, 260);

  return truncateText(stripMarkdownNoise(response.slice(Math.max(0, start - 140), Math.min(response.length, end + 140))), 260);
}

export function extractCitationClaims(
  response: string,
  rawUrl: string,
  canonicalUrl: string,
  title: string,
): string[] {
  const claims = new Set<string>();
  const target = normalizeUrlForCompare(canonicalUrl);
  const rawTarget = normalizeUrlForCompare(rawUrl);
  const linkRe = /\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g;
  let match: RegExpExecArray | null;

  while ((match = linkRe.exec(response)) !== null) {
    const linkUrl = normalizeUrlForCompare(match[2] ?? "");
    if (linkUrl === target || linkUrl === rawTarget) {
      const snippet = contextSnippetAround(response, match.index, match.index + match[0].length);
      if (snippet) claims.add(snippet);
    }
  }

  if (claims.size === 0) {
    for (const needle of [rawUrl, canonicalUrl]) {
      if (!needle) continue;
      const idx = response.indexOf(needle);
      if (idx >= 0) {
        const snippet = contextSnippetAround(response, idx, idx + needle.length);
        if (snippet) claims.add(snippet);
      }
    }
  }

  if (claims.size === 0 && title) {
    const titleHead = title.slice(0, 40);
    const idx = titleHead ? response.indexOf(titleHead) : -1;
    if (idx >= 0) {
      const snippet = contextSnippetAround(response, idx, idx + titleHead.length);
      if (snippet) claims.add(snippet);
    }
  }

  return Array.from(claims).slice(0, 3);
}

export function fallbackCitationClaim(title: string, promptText: string): string {
  const titlePart = title ? `인용 제목: ${title}` : "인용 제목 정보 없음";
  const promptPart = promptText ? `질문: ${promptText}` : "질문 문맥 정보 없음";
  return `${titlePart} / ${promptPart}`;
}

export function pushUniqueExample(
  list: CitationUsageExample[],
  example: CitationUsageExample,
  limit: number,
) {
  if (list.some((item) => item.claim === example.claim && item.sourceUrl === example.sourceUrl)) {
    return;
  }
  if (list.length < limit) list.push(example);
}

export function collectString(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(collectString);
  if (value && typeof value === "object") return Object.values(value).flatMap(collectString);
  return [];
}

export function hostFromMaybeUrl(value: string): string {
  const raw = value.trim();
  if (!raw) return "";
  try {
    return cleanHostname(new URL(raw.includes("://") ? raw : `https://${raw}`).hostname);
  } catch {
    return "";
  }
}
