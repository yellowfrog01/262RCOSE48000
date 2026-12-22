"""여러 사람이 함께 쓰는 호스트. 호스트만 보고 자사로 판정하면 남의 글까지 자사가 된다.

이런 곳에서는 "호스트/첫 경로"(예: blog.naver.com/clinic) 접두사로만 소유를 판정한다.
dashboard/lib/brands/shared-hosts.ts 와 같아야 한다(tests/test_clinic_fix_round1.py 가 강제).
"""
from __future__ import annotations

import re
from typing import Optional, Tuple
from urllib.parse import parse_qs, urlparse

SHARED_HOSTS = frozenset({
    "blog.naver.com", "cafe.naver.com", "post.naver.com", "smartstore.naver.com",
    "brunch.co.kr", "instagram.com", "facebook.com", "youtube.com", "pf.kakao.com", "linktr.ee",
})

_NAVER_POST_PAGE = re.compile(r"^/(?:PostView|PostList)\.(?:naver|nhn)$", re.I)


def clean_host(host: str) -> str:
    return re.sub(r"^(?:www|m)\.", "", str(host or "").strip().lower())


def is_shared_host(host: str) -> bool:
    return clean_host(host) in SHARED_HOSTS


def _url_key(value: str) -> Optional[Tuple[str, str]]:
    raw = str(value or "").strip()
    if not raw:
        return None
    try:
        parsed = urlparse(raw if "://" in raw else f"https://{raw}")
        host = clean_host(parsed.hostname or "")
    except ValueError:
        return None
    if not host:
        return None
    path = parsed.path or ""
    if host == "blog.naver.com" and _NAVER_POST_PAGE.match(path):
        blog_id = (parse_qs(parsed.query).get("blogId") or [""])[0]
        path = f"/{blog_id}" if blog_id else path
    return host, path.rstrip("/").lower()


def owned_prefix_from_url(url: str) -> Optional[str]:
    """공유 호스트 주소면 "호스트/첫 경로". 공유 호스트가 아니거나 경로가 없으면 None."""
    key = _url_key(url)
    if not key or key[0] not in SHARED_HOSTS:
        return None
    segment = key[1].lstrip("/").split("/", 1)[0]
    return f"{key[0]}/{segment}" if segment else None


def url_matches_prefix(url: str, prefix: str) -> bool:
    key = _url_key(url)
    if not key:
        return False
    full = f"{key[0]}{key[1]}"
    want = str(prefix or "").strip().lower().rstrip("/")
    return bool(want) and (full == want or full.startswith(f"{want}/"))
