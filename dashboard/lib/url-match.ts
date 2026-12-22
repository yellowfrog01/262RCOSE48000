/**
 * 발행 URL ↔ 인용 URL 동일성 판정.
 *
 * 인용 데이터의 URL 표기는 수집 경로에 따라 흔들린다(스킴, www/m 서브도메인,
 * trailing slash, 추적 파라미터, 네이버 블로그의 PostView 표기 등). 여기서는
 * 한 URL을 비교용 키 집합으로 펼치고, 교집합이 있으면 같은 문서로 본다.
 *
 * 쿼리스트링은 보존한다 — PostView.naver?blogId=..&logNo=.. 처럼 쿼리가 곧
 * 문서 식별자인 사이트가 있어, 쿼리를 통째로 버리면 다른 글끼리 오탐한다.
 * 추적 파라미터(utm_* 등)만 제거한다.
 */

const TRACKING_PARAMS = new Set(["fbclid", "gclid", "yclid", "igshid", "ref"]);

function strippedSearch(url: URL): string {
  const params = Array.from(url.searchParams.entries())
    .filter(
      ([key]) =>
        !key.toLowerCase().startsWith("utm_") &&
        !TRACKING_PARAMS.has(key.toLowerCase()),
    )
    .sort(([a], [b]) => a.localeCompare(b));
  if (params.length === 0) return "";
  return `?${params.map(([key, value]) => `${key}=${value}`).join("&")}`;
}

function baseKey(host: string, pathname: string, search: string): string {
  const path = pathname.replace(/\/+$/, "") || "/";
  return `${host}${path}${search}`;
}

/** 네이버 블로그의 표기 변형을 하나의 키로 접는다. */
function naverBlogKey(url: URL): string | null {
  const host = url.hostname.toLowerCase().replace(/^m\./, "");
  if (host !== "blog.naver.com") return null;
  const postView = /^\/postview\.(naver|nhn)$/i.test(url.pathname);
  if (postView) {
    const blogId = url.searchParams.get("blogId")?.trim().toLowerCase();
    const logNo = url.searchParams.get("logNo")?.trim();
    return blogId && logNo ? `naverblog:${blogId}:${logNo}` : null;
  }
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length === 2 && /^\d+$/.test(segments[1])) {
    return `naverblog:${segments[0].toLowerCase()}:${segments[1]}`;
  }
  return null;
}

export function urlMatchKeys(rawUrl: string): string[] {
  const trimmed = rawUrl.trim();
  if (!trimmed) return [];
  let url: URL;
  try {
    url = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
  } catch {
    return [trimmed.toLowerCase()];
  }
  const keys = new Set<string>();
  const search = strippedSearch(url);
  const host = url.hostname.toLowerCase();
  keys.add(baseKey(host, url.pathname, search));
  keys.add(baseKey(host.replace(/^(www|m)\./, ""), url.pathname, search));
  const naver = naverBlogKey(url);
  if (naver) keys.add(naver);
  return Array.from(keys);
}

export function urlsMatch(left: string, right: string): boolean {
  const rightKeys = new Set(urlMatchKeys(right));
  return urlMatchKeys(left).some((key) => rightKeys.has(key));
}

/** 여러 후보 URL 중 published URL과 같은 문서가 있는지. */
export function anyUrlMatches(target: string, candidates: Iterable<string>): boolean {
  const targetKeys = new Set(urlMatchKeys(target));
  if (targetKeys.size === 0) return false;
  for (const candidate of candidates) {
    if (urlMatchKeys(candidate).some((key) => targetKeys.has(key))) return true;
  }
  return false;
}

export function urlHost(rawUrl: string): string {
  try {
    const url = new URL(rawUrl.includes("://") ? rawUrl : `https://${rawUrl}`);
    return url.hostname.toLowerCase().replace(/^(www|m)\./, "");
  } catch {
    return "";
  }
}

/** cited_domains 류의 도메인 목록과 발행 URL 호스트의 일치 여부. */
export function hostMatchesDomains(
  rawUrl: string,
  domains: Iterable<string>,
): boolean {
  const host = urlHost(rawUrl);
  if (!host) return false;
  for (const raw of domains) {
    const domain = String(raw ?? "")
      .trim()
      .toLowerCase()
      .replace(/^(www|m)\./, "");
    if (!domain) continue;
    if (host === domain || host.endsWith(`.${domain}`) || domain.endsWith(`.${host}`)) {
      return true;
    }
  }
  return false;
}
