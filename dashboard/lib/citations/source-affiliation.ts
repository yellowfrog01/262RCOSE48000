// 출처 소속(자사/경쟁사/제3자) 판정 — /sources 탭과 프롬프트 상세·응답 검토가
// 공유하는 정본 로직. 클라이언트 컴포넌트에서도 쓰므로 순수 모듈로 유지한다
// (fs·서버 의존 금지 — 서버 전용 로더는 citations.ts 의 loadAffiliationProfile).
import { isSharedHost, urlMatchesPrefix } from "../brands/shared-hosts";

export type SourceAffiliation = "owned" | "competitor" | "third_party";

export interface AffiliationProfile {
  ownedHosts: string[];
  /** 공유 호스트 위의 자사 위치(예: blog.naver.com/clinic). 페이지 URL 이 있을 때만 판정에 쓴다. */
  ownedUrlPrefixes?: string[];
  brandKeywords: string[];
  competitorHosts: string[];
  competitorKeywords: string[];
}

export const EMPTY_AFFILIATION_PROFILE: AffiliationProfile = {
  ownedHosts: [],
  brandKeywords: [],
  competitorHosts: [],
  competitorKeywords: [],
};

export function cleanHostname(host: string): string {
  return host.toLowerCase().replace(/^m\./, "").replace(/^www\./, "");
}

function normalizeAscii(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function matchesHostKeyword(host: string, keywords: string[]): boolean {
  const normalizedHost = normalizeAscii(host);
  return keywords
    .map(normalizeAscii)
    .filter((keyword) => keyword.length >= 5)
    .some((keyword) => normalizedHost.includes(keyword));
}

export function sourceAffiliation(
  host: string,
  profile: AffiliationProfile,
  url?: string,
): SourceAffiliation {
  if (url && profile.ownedUrlPrefixes?.some((prefix) => urlMatchesPrefix(url, prefix))) return "owned";
  const cleanHost = cleanHostname(host);
  // 공유 호스트는 등록돼 있어도 호스트 전체의 소속 근거가 되지 못한다.
  const hostMatches = (registered: string) =>
    !isSharedHost(registered) &&
    (cleanHost === registered || cleanHost.endsWith("." + registered));
  if (
    profile.ownedHosts.some(hostMatches) ||
    matchesHostKeyword(cleanHost, profile.brandKeywords)
  ) {
    return "owned";
  }
  // 등록 도메인(정본)이 키워드 추정보다 우선 — 서브도메인 포함 suffix 매칭.
  if (profile.competitorHosts.some(hostMatches)) return "competitor";
  if (matchesHostKeyword(cleanHost, profile.competitorKeywords)) return "competitor";
  return "third_party";
}
