"""블로그 크롤 — 피드 우선, 결정적.

전략(플랫폼 무관 공통화):
  1) RSS/Atom 피드에서 최근 글 URL + pubDate + title 을 XML 로 파싱(가장 신뢰도 높음).
  2) wordpress 는 REST API(/wp-json/wp/v2/posts) JSON 도 시도(본문까지 클린).
  3) 피드가 없으면 블로그 인덱스 HTML 에서 글 링크를 스캔.
그 다음 각 글 HTML 을 fetch (본문 추출은 extract.py).
"""

from __future__ import annotations

import json
from datetime import timezone
from typing import Dict, List, Optional
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from lxml import etree

from blog_audit.analyze import parse_date
from blog_audit import platform as plat
from tech_audit import parsers as P
from tech_audit._config import get
from tech_audit.fetch import Fetcher, normalize_root, same_host

BLOG_MAX_POSTS = int(get("BLOG_MAX_POSTS", 30))


def _fetch_observation(stage: str, url: str, result: Dict) -> Dict:
    status = result.get("status_code")
    if not result.get("ok"):
        outcome = "network_error"
    elif status != 200:
        outcome = "http_error"
    else:
        outcome = "observed"
    content = result.get("content")
    return {
        "stage": stage,
        "url": url,
        "final_url": result.get("final_url"),
        "outcome": outcome,
        "status_code": status,
        "error": result.get("error"),
        "attempt_count": result.get("attempt_count"),
        "content_length": result.get("content_length"),
    }


def stable_url_key(url: str) -> str:
    """URL 표기 차이를 줄인 결정적 비교 키.

    fragment와 흔한 추적 파라미터는 글 정체성에 영향을 주지 않으므로 제외한다.
    실제 fetch URL은 보존하고, 중복 제거·정렬에만 이 키를 사용한다.
    """
    value = (url or "").strip()
    if not value:
        return ""
    try:
        parsed = urlsplit(value)
        scheme = parsed.scheme.lower()
        netloc = parsed.netloc.lower()
        path = parsed.path or "/"
        if path != "/":
            path = path.rstrip("/")
        query_pairs = [
            (key, val)
            for key, val in parse_qsl(parsed.query, keep_blank_values=True)
            if not key.lower().startswith("utm_")
            and key.lower() not in {"fbclid", "gclid", "msclkid"}
        ]
        query = urlencode(sorted(query_pairs))
        return urlunsplit((scheme, netloc, path, query, ""))
    except Exception:
        return value.split("#", 1)[0]


def _duplicate_choice_key(post: Dict) -> tuple:
    """같은 URL의 상이한 레코드 중 어떤 것을 보존할지 결정한다."""
    published = parse_date(post.get("published_at"))
    published_ts = (
        published.astimezone(timezone.utc).timestamp() if published is not None else float("-inf")
    )
    content = post.get("content_html") or ""
    summary = post.get("summary") or ""
    title = post.get("title") or ""
    canonical = json.dumps(post, ensure_ascii=False, sort_keys=True, default=str)
    return (
        published_ts,
        bool(content),
        len(content),
        len(summary),
        len(title),
        canonical,
    )


def stabilize_posts(posts: List[Dict], max_posts: int) -> List[Dict]:
    """입력 순서와 무관하게 URL 중복 제거 후 최신 글부터 자른다."""
    by_url: Dict[str, Dict] = {}
    for raw in posts or []:
        post = dict(raw or {})
        post["url"] = (post.get("url") or "").strip()
        identity = stable_url_key(post["url"])
        if not identity:
            continue
        current = by_url.get(identity)
        if current is None or _duplicate_choice_key(post) > _duplicate_choice_key(current):
            by_url[identity] = post

    def order_key(post: Dict) -> tuple:
        published = parse_date(post.get("published_at"))
        identity = stable_url_key(post.get("url", ""))
        if published is None:
            return (1, 0.0, identity)
        return (0, -published.astimezone(timezone.utc).timestamp(), identity)

    ordered = sorted(by_url.values(), key=order_key)
    return ordered[: max(0, int(max_posts))]


def parse_feed(content: bytes) -> List[Dict]:
    """RSS 또는 Atom 피드를 파싱해 [{url, title, published_at, summary}] 반환."""
    items: List[Dict] = []
    if not content:
        return items
    try:
        parser = etree.XMLParser(recover=True, resolve_entities=False, no_network=True)
        root = etree.fromstring(content, parser=parser)
        if root is None:
            return items
    except Exception:
        return items

    # RSS: //item, Atom: //entry (네임스페이스 회피)
    nodes = root.xpath("//*[local-name()='item']") or root.xpath("//*[local-name()='entry']")
    for n in nodes:
        title = _first_text(n, "title")
        # RSS link 는 텍스트, Atom link 는 @href
        link = _first_text(n, "link")
        if not link:
            href = n.xpath("./*[local-name()='link']/@href")
            link = href[0].strip() if href else ""
        pub = (
            _first_text(n, "pubDate")
            or _first_text(n, "published")
            or _first_text(n, "updated")
            or _first_text(n, "date")
        )
        summary = _first_text(n, "description") or _first_text(n, "summary")
        if link:
            items.append(
                {"url": link.strip(), "title": (title or "").strip(), "published_at": pub, "summary": summary}
            )
    return items


def _first_text(node, local_name: str) -> Optional[str]:
    res = node.xpath(f"./*[local-name()='{local_name}']/text()")
    return res[0].strip() if res and res[0].strip() else None


def wp_api_posts(
    fetcher: Fetcher,
    blog_url: str,
    max_posts: int,
    *,
    attempts: Optional[List[Dict]] = None,
    source_responses: Optional[List[Dict]] = None,
) -> List[Dict]:
    """WordPress REST API 로 글 목록+본문(가능 시). 실패하면 빈 리스트."""
    out: List[Dict] = []
    # API가 반환하는 순서에 의존해 먼저 잘리지 않도록 허용 최대 후보를 받은 뒤
    # crawl()의 stabilize_posts에서 정렬·중복 제거·max_posts 절단을 수행한다.
    per_page = 100
    api_url = plat.wp_api_url(blog_url, per_page, 1)
    res = fetcher.get(api_url)
    observation = _fetch_observation("wp_rest_api", api_url, res)
    if attempts is not None:
        attempts.append(observation)
    if source_responses is not None:
        source_responses.append(
            {"stage": "wp_rest_api", "url": api_url, "result": res}
        )
    if not (res.get("ok") and res.get("status_code") == 200 and res.get("text")):
        return out
    try:
        data = json.loads(res["text"])
    except Exception:
        observation["outcome"] = "parse_error"
        return out
    if not isinstance(data, list):
        observation["outcome"] = "parse_error"
        return out
    for post in data:
        out.append(
            {
                "url": post.get("link", ""),
                "title": _wp_rendered(post.get("title")),
                "published_at": post.get("date"),
                "summary": _wp_rendered(post.get("excerpt")),
                "content_html": _wp_rendered(post.get("content")),
            }
        )
    observation["discovered_post_count"] = len(out)
    return out


def _wp_rendered(field) -> str:
    if isinstance(field, dict):
        return field.get("rendered", "") or ""
    return field or ""


def index_post_links(
    fetcher: Fetcher,
    blog_url: str,
    max_posts: int,
    *,
    index_result: Optional[Dict] = None,
) -> List[Dict]:
    """피드가 없을 때: 인덱스 HTML 에서 같은 호스트 글 링크 스캔(폴백)."""
    root = normalize_root(blog_url)
    # crawl()에서 플랫폼 판별에 쓴 동일 응답을 재사용해 한 실행 안에서 서로
    # 다른 시점의 index DOM이 섞이지 않게 한다.
    res = index_result if index_result is not None else fetcher.get(blog_url)
    # 4xx/5xx 오류 페이지의 내비게이션·추천 링크를 실제 블로그 글 목록으로
    # 오인하지 않는다. 실패 응답 자체는 crawl_attempts/source snapshot에 남는다.
    if not (res.get("ok") and res.get("status_code") == 200):
        return []
    tree = P.html_tree(res.get("content"), res.get("text"))
    items: List[Dict] = []
    seen = set()
    for link in P.extract_links(tree, blog_url):
        u = link["href"]
        if not same_host(u, root):
            continue
        # 글로 보이는 링크만(숫자 ID·/entry 등) — 너무 공격적이지 않게
        path = u.lower()
        if any(h in path for h in ("/entry/", "/post", "/archives/", "/article")) or _ends_numeric(u):
            if u not in seen:
                seen.add(u)
                items.append({"url": u, "title": link.get("text", ""), "published_at": None, "summary": None})
    return items


def _ends_numeric(url: str) -> bool:
    from urllib.parse import urlparse

    seg = [s for s in (urlparse(url).path or "").split("/") if s]
    return bool(seg) and seg[-1].isdigit()


def crawl(blog_url: str, fetcher: Fetcher, max_posts: int = BLOG_MAX_POSTS) -> Dict:
    """블로그를 크롤해 글 목록(+가능 시 본문 html)을 모은다.

    반환: {platform, strategy, crawl_notes, posts:[{url,title,published_at,summary,content_html?}]}
    """
    root = normalize_root(blog_url)
    idx_res = fetcher.get(blog_url)
    attempts: List[Dict] = [
        _fetch_observation("blog_index", blog_url, idx_res)
    ]
    source_responses: List[Dict] = [
        {"stage": "blog_index", "url": blog_url, "result": idx_res}
    ]
    index_observed = bool(
        idx_res.get("ok") and idx_res.get("status_code") == 200
    )
    # non-200 body는 플랫폼 DOM fingerprint나 feed/index discovery의 입력으로
    # 사용하지 않는다. URL 자체로 식별 가능한 플랫폼(host 규칙)은 유지한다.
    tree = (
        P.html_tree(idx_res.get("content"), idx_res.get("text"))
        if index_observed
        else None
    )
    platform = plat.fingerprint(blog_url, tree)
    notes: List[str] = []
    strategy = ""
    posts: List[Dict] = []

    # 1) WordPress REST API (본문까지)
    if platform == "wordpress":
        posts = wp_api_posts(
            fetcher,
            blog_url,
            max_posts,
            attempts=attempts,
            source_responses=source_responses,
        )
        if posts:
            strategy = "wp_rest_api"
            notes.append("WordPress REST API 사용(본문 포함)")

    # 2) RSS/Atom 피드
    if not posts:
        for feed_url in plat.feed_candidates(blog_url, platform, tree):
            fres = fetcher.get(feed_url)
            observation = _fetch_observation("feed", feed_url, fres)
            attempts.append(observation)
            source_responses.append(
                {"stage": "feed", "url": feed_url, "result": fres}
            )
            if fres.get("ok") and fres.get("status_code") == 200 and fres.get("content"):
                parsed = parse_feed(fres["content"])
                if parsed:
                    posts = parsed
                    observation["discovered_post_count"] = len(parsed)
                    strategy = f"feed ({feed_url})"
                    notes.append(f"피드 사용: {feed_url}")
                    break
                observation["outcome"] = "no_posts"

    # 3) 인덱스 링크 스캔 폴백
    if not posts:
        posts = index_post_links(
            fetcher,
            blog_url,
            max_posts,
            index_result=idx_res,
        )
        strategy = "index_scan"
        notes.append("피드 없음 → 인덱스 HTML 링크 스캔(폴백)")
        attempts[0]["discovered_post_count"] = len(posts)

    if platform == "naver_blog":
        notes.append("네이버 블로그: 본문이 iframe/JS 렌더 — 정적 추출은 RSS summary 의존, 본문 길이 과소평가 가능")

    posts = stabilize_posts(posts, max_posts)

    return {
        "platform": platform,
        "strategy": strategy or "none",
        "crawl_notes": "; ".join(notes),
        "posts": posts,
        "attempts": attempts,
        # collect.py가 선택 근거 원문을 실행별 immutable snapshot으로 저장한 뒤
        # raw JSON에서는 제거하는 내부 handoff 필드.
        "_source_responses": source_responses,
    }
