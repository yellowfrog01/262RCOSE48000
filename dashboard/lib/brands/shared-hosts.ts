/**
 * 여러 사람이 함께 쓰는 호스트. 호스트만 보고 자사로 판정하면 남의 글까지 자사가 된다.
 * 이런 곳에서는 "호스트/첫 경로"(예: blog.naver.com/clinic) 접두사로만 소유를 판정한다.
 * 클라이언트에서도 쓰는 순수 모듈. common/shared_hosts.py 와 같아야 한다.
 */
export const SHARED_HOSTS = [
  "blog.naver.com",
  "cafe.naver.com",
  "post.naver.com",
  "smartstore.naver.com",
  "brunch.co.kr",
  "instagram.com",
  "facebook.com",
  "youtube.com",
  "pf.kakao.com",
  "linktr.ee",
];

const SHARED = new Set(SHARED_HOSTS);
const NAVER_POST_PAGE = /^\/(?:PostView|PostList)\.(?:naver|nhn)$/i;

const cleanHost = (host: string) => host.trim().toLowerCase().replace(/^(?:www|m)\./, "");

export function isSharedHost(host: string): boolean {
  return SHARED.has(cleanHost(host));
}

function urlKey(value: string): { host: string; path: string } | null {
  const raw = value.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw.includes("://") ? raw : `https://${raw}`);
    const host = cleanHost(url.hostname);
    if (!host) return null;
    let path = url.pathname;
    if (host === "blog.naver.com" && NAVER_POST_PAGE.test(path)) {
      const blogId = url.searchParams.get("blogId");
      if (blogId) path = `/${blogId}`;
    }
    return { host, path: path.replace(/\/+$/, "").toLowerCase() };
  } catch {
    return null;
  }
}

/** 공유 호스트 주소면 "호스트/첫 경로". 공유 호스트가 아니거나 경로가 없으면 null. */
export function ownedPrefixFromUrl(url: string): string | null {
  const key = urlKey(url);
  if (!key || !SHARED.has(key.host)) return null;
  const segment = key.path.replace(/^\/+/, "").split("/")[0];
  return segment ? `${key.host}/${segment}` : null;
}

export function urlMatchesPrefix(url: string, prefix: string): boolean {
  const key = urlKey(url);
  const want = prefix.trim().toLowerCase().replace(/\/+$/, "");
  if (!key || !want) return false;
  const full = `${key.host}${key.path}`;
  return full === want || full.startsWith(`${want}/`);
}
