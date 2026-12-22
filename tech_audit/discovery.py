"""블로그 감지 — Tech Audit → Blog Audit(3-C) 핸드오프.

수집기는 Blog 크롤러를 자동 스폰하지 않는다(단계 디커플링·멱등성).
여기서는 "블로그가 있는가 / 어디인가"만 결정적으로 찾아 blog_targets 로
넘긴다. 실제 실행은 사람 또는 --auto-blog 플래그가 결정한다.
"""

from __future__ import annotations

from typing import Dict, List, Optional
from urllib.parse import urlparse

from tech_audit import parsers as P
from tech_audit._config import get
from tech_audit.fetch import Fetcher, normalize_root, same_host

BLOG_HOST_SIGNATURES = get("BLOG_HOST_SIGNATURES", ["blog.naver.com", "tistory.com", "brunch.co.kr"])
BLOG_PATH_HINTS = ["/blog", "/news", "/notice", "/article", "/magazine", "/story", "/post"]
BLOG_ANCHOR_HINTS = ["블로그", "blog", "뉴스", "news", "매거진", "magazine", "스토리"]


def _platform_guess(url: str) -> str:
    host = urlparse(url if "://" in url else "https://" + url).netloc.lower()
    if "blog.naver.com" in host or "m.blog.naver.com" in host:
        return "naver_blog"
    if "tistory.com" in host:
        return "tistory"
    if "brunch.co.kr" in host:
        return "brunch"
    return "generic"


def _looks_like_blog(url: str) -> bool:
    low = (url or "").lower()
    if any(sig in low for sig in BLOG_HOST_SIGNATURES):
        return True
    path = urlparse(low if "://" in low else "https://" + low).path
    return any(hint in path for hint in BLOG_PATH_HINTS)


def detect_blog(
    root_url: str,
    fetcher: Fetcher,
    *,
    sitemap_urls: Optional[List[str]] = None,
    intake_channels: Optional[List[str]] = None,
    config_blog_url: Optional[str] = None,
    homepage_tree=None,
) -> Dict:
    """blog_discovery 블록 반환: {found, blog_targets:[{url,platform_guess,source,confidence}]}."""
    root = normalize_root(root_url)
    targets: List[Dict] = []
    seen = set()

    def add(url: str, source: str, confidence: str):
        url = (url or "").strip()
        if not url:
            return
        if "://" not in url:
            url = "https://" + url.lstrip("/")
        key = url.rstrip("/").lower()
        if key in seen:
            return
        seen.add(key)
        targets.append(
            {
                "url": url,
                "platform_guess": _platform_guess(url),
                "source": source,
                "confidence": confidence,
            }
        )

    # 1) intake channels (명시)
    for ch in intake_channels or []:
        if _looks_like_blog(ch):
            add(ch, "intake_channels", "explicit")

    # 2) brand_config site.blog_url (명시)
    if config_blog_url and config_blog_url.strip():
        add(config_blog_url, "brand_config", "explicit")

    # 3) sitemap 의 블로그 경로 (추정) — 공통 prefix 1개로 축약
    blog_sitemap_urls = [u for u in (sitemap_urls or []) if _looks_like_blog(u)]
    if blog_sitemap_urls:
        # 같은 호스트의 /blog prefix 가 다수면 그 인덱스를 타깃으로
        add(blog_sitemap_urls[0], "sitemap", "inferred")

    # 4) 홈페이지 링크 스캔 (추정)
    tree = homepage_tree
    if tree is None:
        res = fetcher.get(root)
        tree = P.html_tree(res.get("content"), res.get("text"))
    for link in P.extract_links(tree, root):
        href = link["href"]
        text = (link.get("text") or "").lower()
        if _looks_like_blog(href) or any(h in text for h in BLOG_ANCHOR_HINTS):
            # 외부 블로그 호스트(naver/tistory)거나 자사 /blog 경로
            if any(sig in href.lower() for sig in BLOG_HOST_SIGNATURES) or (
                same_host(href, root) and any(p in urlparse(href).path.lower() for p in BLOG_PATH_HINTS)
            ):
                add(href, "homepage_link", "inferred")

    return {"found": bool(targets), "blog_targets": targets}
