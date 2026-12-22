"""블로그 플랫폼 핑거프린트 + 플랫폼별 피드/목록 URL 패턴.

naver_blog / tistory / wordpress / generic 을 호스트 + DOM 노드로 판별한다
(거대 regex 금지 — 노드/문자열 토큰 검사).
"""

from __future__ import annotations

from typing import List, Optional
from urllib.parse import urlparse

from tech_audit.fetch import normalize_root


def fingerprint(blog_url: str, tree=None) -> str:
    """블로그 플랫폼 추정."""
    host = urlparse(blog_url if "://" in blog_url else "https://" + blog_url).netloc.lower()
    if "blog.naver.com" in host or "m.blog.naver.com" in host or "rss.blog.naver.com" in host:
        return "naver_blog"
    if "tistory.com" in host:
        return "tistory"
    if "brunch.co.kr" in host:
        return "brunch"
    # DOM 마커로 wordpress 판별
    if tree is not None:
        try:
            gen = tree.xpath("//meta[@name='generator']/@content")
            if gen and "wordpress" in " ".join(gen).lower():
                return "wordpress"
            if tree.xpath("//link[contains(@href,'/wp-content/')]") or tree.xpath(
                "//script[contains(@src,'/wp-includes/')]"
            ):
                return "wordpress"
        except Exception:
            pass
    return "generic"


def naver_blog_id(blog_url: str) -> Optional[str]:
    """blog.naver.com/<id> 또는 ?blogId=<id> 에서 blogId 추출."""
    p = urlparse(blog_url if "://" in blog_url else "https://" + blog_url)
    # path 첫 세그먼트
    segs = [s for s in (p.path or "").split("/") if s]
    if segs and segs[0] not in ("PostView.naver", "PostList.naver"):
        return segs[0]
    # query blogId
    for kv in (p.query or "").split("&"):
        if kv.startswith("blogId="):
            return kv.split("=", 1)[1]
    return None


def feed_candidates(blog_url: str, platform: str, tree=None) -> List[str]:
    """시도할 피드 URL 후보 목록(우선순위 순)."""
    root = normalize_root(blog_url)
    cands: List[str] = []

    # DOM 의 명시적 피드 링크 우선
    if tree is not None:
        try:
            for href in tree.xpath(
                "//link[@rel='alternate'][contains(@type,'rss') or contains(@type,'atom') or contains(@type,'xml')]/@href"
            ):
                if href:
                    cands.append(href if "://" in href else root.rstrip("/") + "/" + href.lstrip("/"))
        except Exception:
            pass

    if platform == "naver_blog":
        bid = naver_blog_id(blog_url)
        if bid:
            cands.append(f"https://rss.blog.naver.com/{bid}.xml")
    elif platform == "tistory":
        cands.append(root.rstrip("/") + "/rss")
    elif platform == "wordpress":
        cands.append(root.rstrip("/") + "/feed/")
    else:
        cands += [root.rstrip("/") + "/rss", root.rstrip("/") + "/feed/", root.rstrip("/") + "/rss.xml"]

    # 중복 제거(순서 유지)
    seen, out = set(), []
    for c in cands:
        if c not in seen:
            seen.add(c)
            out.append(c)
    return out


def wp_api_url(blog_url: str, per_page: int, page: int = 1) -> str:
    root = normalize_root(blog_url)
    return f"{root.rstrip('/')}/wp-json/wp/v2/posts?per_page={per_page}&page={page}"
