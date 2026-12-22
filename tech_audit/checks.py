"""36+ 결정적 체크 — 각 함수는 raw 관찰값 + status 만 반환한다.

[하이브리드 경계] 여기서는 절대 "경고/문제" verdict 를 내지 않는다.
status 는 사실 관찰(ok_observed / not_present / error / skipped_robots)일 뿐이고,
"HSTS 없음이 경고냐 문제냐" 같은 판정은 tech-audit-agent(.md) 의 몫이다.

체크 결과 표준형:
  {"id", "category", "target_url", "status", "observed": {...}, "raw": str|None}
"""

from __future__ import annotations

from typing import Dict, List, Optional
from urllib.parse import urljoin

from tech_audit import parsers as P
from tech_audit._config import get
from tech_audit.fetch import Fetcher, join_root, normalize_root
from tech_audit.sampling import canonical_url

SECURITY_HEADERS = get(
    "SECURITY_HEADERS",
    [
        "strict-transport-security",
        "content-security-policy",
        "x-frame-options",
        "x-content-type-options",
        "referrer-policy",
        "permissions-policy",
    ],
)
AI_SEARCH_CRAWLERS = tuple(
    get(
        "AI_SEARCH_CRAWLERS",
        ["OAI-SearchBot", "ChatGPT-User", "ClaudeBot", "PerplexityBot"],
    )
)
# AI 크롤러는 용도가 세 종류고 robots 정책은 용도별로 갈린다.
#   training      — 모델 학습 수집. 막으면 미래 모델의 브랜드 인지(LLMO)를 잃는다.
#   search_index  — AI 검색의 자체 인덱스. 막으면 ChatGPT/Claude/Perplexity 검색 인용을 잃는다.
#   realtime_fetch— 사용자 질문 시 실시간 열람. 막으면 답변 시점 직접 인용·트래픽을 잃는다.
# 명단은 변하므로 분기마다 각사 크롤러 문서를 확인해 갱신할 것.
AI_CRAWLER_PURPOSES: Dict[str, List[str]] = get(
    "AI_CRAWLER_PURPOSES",
    {
        "training": [
            "GPTBot",
            "ClaudeBot",
            "Google-Extended",
            "CCBot",
            "Applebot-Extended",
        ],
        "search_index": ["OAI-SearchBot", "Claude-SearchBot", "PerplexityBot"],
        "realtime_fetch": ["ChatGPT-User", "Claude-User", "Perplexity-User"],
    },
)
# soft-404 탐지용 고정 경로 — 재현성을 위해 무작위가 아닌 상수를 쓴다.
SOFT_404_PROBE_PATH = get(
    "SOFT_404_PROBE_PATH", "aieo-tech-audit-nonexistent-9f3d1c"
)


def _chk(
    check_id: str,
    category: str,
    status: str,
    observed: Dict,
    raw: Optional[str] = None,
    target_url: Optional[str] = None,
) -> Dict:
    return {
        "id": check_id,
        "category": category,
        "target_url": target_url,
        "status": status,
        "observed": observed,
        "raw": raw,
    }


def _measurement_failed(result: Dict) -> bool:
    """전송 실패 또는 재시도 가능한 HTTP 응답인지 판별.

    5xx/408/425/429의 임시 오류 페이지를 실제 사이트 DOM으로 분석하면
    title/meta/schema가 모두 없다는 거짓 이슈가 생기므로 측정실패로 격리한다.
    """
    if not bool(result.get("ok")):
        return True
    try:
        status = int(result.get("status_code"))
    except (TypeError, ValueError):
        return True
    return status >= 500 or status in {408, 425, 429}


def _canonical_observation(
    canonical: Optional[str], page_url: Optional[str]
) -> Dict[str, object]:
    """canonical href를 문서 URL 기준으로 해석해 동일 문서 여부를 비교한다.

    HTML의 canonical은 상대 URL도 유효하다. 원문 문자열을 응답 URL과 바로
    비교하면 ``/product/1``처럼 정상인 값도 거짓 경고가 되므로, 절대 URL로
    해석한 뒤 identity 정규화 결과를 비교한다.
    """
    if not canonical:
        return {
            "present": False,
            "value": canonical,
            "resolved_value": None,
            "self_referential": None,
        }
    if not page_url:
        return {
            "present": True,
            "value": canonical,
            "resolved_value": None,
            "self_referential": None,
        }

    resolved = urljoin(str(page_url), canonical)
    resolved_identity = canonical_url(resolved, str(page_url))
    page_identity = canonical_url(str(page_url), str(page_url))
    return {
        "present": True,
        "value": canonical,
        "resolved_value": resolved,
        "self_referential": bool(
            resolved_identity
            and page_identity
            and resolved_identity == page_identity
        ),
    }


# ═══════════════ 호스트 레벨 체크 ═══════════════


def check_https(root_result: Dict) -> Dict:
    ok = bool(root_result.get("ok")) and str(root_result.get("final_url", "")).lower().startswith(
        "https://"
    )
    return _chk(
        "https_enabled",
        "security",
        "error"
        if _measurement_failed(root_result)
        else ("ok_observed" if ok else "not_present"),
        {
            "https": ok,
            "final_url": root_result.get("final_url"),
            "status_code": root_result.get("status_code"),
        },
        target_url=root_result.get("url"),
    )


def check_http_redirect(fetcher: Fetcher, root_url: str) -> Dict:
    """http:// 로 접근 시 https 로 리다이렉트되는지."""
    host = normalize_root(root_url)
    http_url = "http://" + host.split("://", 1)[-1]
    res = fetcher.get(http_url)
    final = str(res.get("final_url", ""))
    redirects_https = final.lower().startswith("https://")
    return _chk(
        "http_to_https_redirect",
        "security",
        "error"
        if _measurement_failed(res)
        else ("ok_observed" if redirects_https else "not_present"),
        {
            "redirects_to_https": redirects_https,
            "final_url": final,
            "redirect_chain": res.get("redirect_chain"),
        },
        target_url=http_url,
    )


def check_security_headers(root_result: Dict) -> List[Dict]:
    """SECURITY_HEADERS 각각의 존재/값을 토큰 단위로 관찰."""
    headers = root_result.get("headers") or {}
    measurement_failed = _measurement_failed(root_result)
    out: List[Dict] = []
    for h in SECURITY_HEADERS:
        val = headers.get(h)
        present = val is not None
        observed: Dict = {"present": present, "value": val}
        if h == "strict-transport-security" and val:
            observed.update(_parse_hsts(val))
        cid = {
            "strict-transport-security": "hsts",
            "content-security-policy": "csp",
            "x-frame-options": "x_frame_options",
            "x-content-type-options": "x_content_type_options",
            "referrer-policy": "referrer_policy",
            "permissions-policy": "permissions_policy",
        }.get(h, h.replace("-", "_"))
        if h == "content-security-policy" and val:
            observed["has_unsafe_inline"] = "unsafe-inline" in val.lower()
        out.append(
            _chk(
                cid,
                "security",
                "error"
                if measurement_failed
                else ("ok_observed" if present else "not_present"),
                {
                    **observed,
                    **(
                        {"measurement_error": root_result.get("error")}
                        if measurement_failed
                        else {}
                    ),
                },
                raw=(f"{h}: {val}" if val else None),
                target_url=root_result.get("final_url"),
            )
        )
    return out


def _parse_hsts(val: str) -> Dict:
    """HSTS 값을 ';' 토큰으로 분해."""
    max_age = None
    include_sub = False
    preload = False
    for token in val.split(";"):
        t = token.strip().lower()
        if t.startswith("max-age"):
            _, _, num = t.partition("=")
            try:
                max_age = int(num.strip())
            except ValueError:
                pass
        elif t == "includesubdomains":
            include_sub = True
        elif t == "preload":
            preload = True
    return {"max_age": max_age, "include_subdomains": include_sub, "preload": preload}


def check_server_leak(root_result: Dict) -> Dict:
    """Server / X-Powered-By 버전 노출."""
    headers = root_result.get("headers") or {}
    server = headers.get("server")
    powered = headers.get("x-powered-by")
    # 버전 숫자가 포함되면 노출로 본다(토큰 단위, regex 아님)
    leaks = []
    for label, v in (("server", server), ("x-powered-by", powered)):
        if v and any(ch.isdigit() for ch in v):
            leaks.append({label: v})
    return _chk(
        "server_header_leak",
        "security",
        "error" if _measurement_failed(root_result) else "ok_observed",
        {
            "server": server,
            "x_powered_by": powered,
            "version_leaks": leaks,
            **(
                {"measurement_error": root_result.get("error")}
                if _measurement_failed(root_result)
                else {}
            ),
        },
        target_url=root_result.get("final_url"),
    )


def check_cookie_flags(root_result: Dict) -> Dict:
    """Set-Cookie 의 Secure/HttpOnly/SameSite 토큰(존재 시)."""
    headers = root_result.get("headers") or {}
    raw_cookie = headers.get("set-cookie")
    observed = {"has_set_cookie": bool(raw_cookie)}
    if raw_cookie:
        low = raw_cookie.lower()
        observed.update(
            {
                "secure": "secure" in low,
                "httponly": "httponly" in low,
                "samesite": "samesite" in low,
            }
        )
    return _chk(
        "cookie_flags",
        "security",
        "error"
        if _measurement_failed(root_result)
        else ("ok_observed" if raw_cookie else "not_present"),
        {
            **observed,
            **(
                {"measurement_error": root_result.get("error")}
                if _measurement_failed(root_result)
                else {}
            ),
        },
        target_url=root_result.get("final_url"),
    )


def check_robots(fetcher: Fetcher, root_url: str) -> Dict:
    """robots.txt fetch + 파싱. observed 에 parsed 구조 포함(샘플링이 재사용)."""
    url = join_root(normalize_root(root_url), "robots.txt")
    res = fetcher.get(url)
    present = bool(res.get("ok")) and res.get("status_code") == 200 and res.get("text")
    if not present:
        return _chk(
            "robots_present",
            "crawlability",
            "error" if _measurement_failed(res) else "not_present",
            {
                "present": False,
                "status_code": res.get("status_code"),
                **(
                    {"measurement_error": res.get("error")}
                    if _measurement_failed(res)
                    else {}
                ),
            },
            target_url=url,
        )
    parsed = P.parse_robots(res.get("text") or "")
    return _chk(
        "robots_present",
        "crawlability",
        "ok_observed",
        {
            "present": True,
            "groups": parsed["groups"],
            "sitemaps": parsed["sitemaps"],
            "blocks_all": P.robots_disallows_all(parsed),
            "lists_sitemap": bool(parsed["sitemaps"]),
        },
        raw=(res.get("text") or "")[:1000],
        target_url=url,
    )


def derive_robots_subchecks(robots_check: Dict) -> List[Dict]:
    """robots_present observed 에서 blocks_all / lists_sitemap 파생 체크 생성."""
    obs = robots_check.get("observed", {})
    present = obs.get("present")
    blocks_all = obs.get("blocks_all", False)
    lists_sitemap = obs.get("lists_sitemap", False)
    parent_error = robots_check.get("status") == "error"
    return [
        _chk(
            "robots_blocks_all",
            "crawlability",
            "error"
            if parent_error
            else ("ok_observed" if present else "not_present"),
            {
                "blocks_all": blocks_all,
                **(
                    {"measurement_error": obs.get("measurement_error")}
                    if parent_error
                    else {}
                ),
            },
            target_url=robots_check.get("target_url"),
        ),
        _chk(
            "robots_lists_sitemap",
            "crawlability",
            "error"
            if parent_error
            else ("ok_observed" if present else "not_present"),
            {
                "lists_sitemap": lists_sitemap,
                **(
                    {"measurement_error": obs.get("measurement_error")}
                    if parent_error
                    else {}
                ),
            },
            target_url=robots_check.get("target_url"),
        ),
    ]


def derive_ai_crawler_check(robots_check: Dict) -> Dict:
    """AI 답변 검색/사용자 fetch crawler의 robots 접근 정책."""
    obs = robots_check.get("observed", {})
    parent_error = robots_check.get("status") == "error"
    if parent_error:
        return _chk(
            "ai_search_crawler_access",
            "crawlability",
            "error",
            {
                "agents": list(AI_SEARCH_CRAWLERS),
                "measurement_error": obs.get("measurement_error"),
            },
            target_url=robots_check.get("target_url"),
        )

    parsed = {
        "groups": obs.get("groups") or [],
        "sitemaps": obs.get("sitemaps") or [],
    }
    policies = [
        P.robots_policy_for_agent(parsed, agent)
        for agent in AI_SEARCH_CRAWLERS
    ]
    blocked = [
        policy["agent"] for policy in policies if policy["blocked_all"]
    ]
    partial = [
        policy["agent"]
        for policy in policies
        if policy["has_partial_disallow"]
    ]
    return _chk(
        "ai_search_crawler_access",
        "crawlability",
        "ok_observed",
        {
            "robots_present": bool(obs.get("present")),
            "agents": list(AI_SEARCH_CRAWLERS),
            "blocked_all_agents": blocked,
            "partial_restriction_agents": partial,
            "accessible_agents": [
                agent for agent in AI_SEARCH_CRAWLERS if agent not in blocked
            ],
            "policies": policies,
        },
        target_url=robots_check.get("target_url"),
    )


def derive_ai_crawler_purpose_check(robots_check: Dict) -> Dict:
    """AI 크롤러 robots 정책을 용도(학습/검색색인/실시간 fetch)별로 요약.

    기존 ai_search_crawler_access 는 평평한 4개 UA 목록만 본다. 이 체크는
    용도별로 무엇을 잃는지(학습=LLMO, 검색색인=AI검색 인용, fetch=실시간 인용)를
    구분해 관찰한다. 판정은 judge 가 한다.
    """
    obs = robots_check.get("observed", {})
    parent_error = robots_check.get("status") == "error"
    if parent_error:
        return _chk(
            "ai_crawler_purpose_policy",
            "crawlability",
            "error",
            {
                "purposes": {k: list(v) for k, v in AI_CRAWLER_PURPOSES.items()},
                "measurement_error": obs.get("measurement_error"),
            },
            target_url=robots_check.get("target_url"),
        )

    parsed = {
        "groups": obs.get("groups") or [],
        "sitemaps": obs.get("sitemaps") or [],
    }
    purposes: Dict[str, Dict] = {}
    for purpose, agents in AI_CRAWLER_PURPOSES.items():
        policies = [P.robots_policy_for_agent(parsed, agent) for agent in agents]
        blocked = [p["agent"] for p in policies if p["blocked_all"]]
        partial = [p["agent"] for p in policies if p["has_partial_disallow"]]
        purposes[purpose] = {
            "agents": list(agents),
            "blocked_all_agents": blocked,
            "partial_restriction_agents": partial,
            "all_blocked": bool(agents) and len(blocked) >= len(agents),
            "policies": policies,
        }
    return _chk(
        "ai_crawler_purpose_policy",
        "crawlability",
        "ok_observed",
        {
            "robots_present": bool(obs.get("present")),
            "purposes": purposes,
        },
        target_url=robots_check.get("target_url"),
    )


def check_soft_404(fetcher: Fetcher, root_url: str) -> Dict:
    """존재하지 않는 고정 경로가 404/410 을 반환하는지.

    없는 페이지에 200 을 주는 soft-404 는 색인 예산을 태우고, 오류 페이지가
    색인·인용 대상이 된다. 홈으로의 리다이렉트 후 200 도 같은 문제다.
    """
    url = join_root(normalize_root(root_url), SOFT_404_PROBE_PATH)
    res = fetcher.get(url)
    status_code = res.get("status_code")
    measurement_failed = _measurement_failed(res)
    return _chk(
        "soft_404",
        "crawlability",
        "error" if measurement_failed else "ok_observed",
        {
            "probe_path": "/" + SOFT_404_PROBE_PATH,
            "status_code": status_code,
            "returns_not_found": status_code in (404, 410),
            "redirected": bool(res.get("redirect_chain")),
            "final_url": res.get("final_url"),
            **(
                {"measurement_error": res.get("error")}
                if measurement_failed
                else {}
            ),
        },
        target_url=url,
    )


def check_llms_txt(fetcher: Fetcher, root_url: str) -> Dict:
    url = join_root(normalize_root(root_url), "llms.txt")
    res = fetcher.get(url)
    present = bool(res.get("ok")) and res.get("status_code") == 200 and res.get("text")
    measurement_failed = _measurement_failed(res)
    observed = {
        "present": bool(present),
        **(
            {"measurement_error": res.get("error")}
            if measurement_failed
            else {}
        ),
    }
    if present:
        observed.update(P.parse_llms_txt(res.get("text") or ""))
    return _chk(
        "llms_txt_present",
        "crawlability",
        "error"
        if measurement_failed
        else ("ok_observed" if present else "not_present"),
        observed,
        target_url=url,
    )


def check_favicon(fetcher: Fetcher, root_url: str) -> Dict:
    url = join_root(normalize_root(root_url), "favicon.ico")
    res = fetcher.head_or_get(url)
    present = bool(res.get("ok")) and res.get("status_code") in (200, 301, 302)
    return _chk(
        "favicon_present",
        "crawlability",
        "error"
        if _measurement_failed(res)
        else ("ok_observed" if present else "not_present"),
        {
            "present": present,
            "status_code": res.get("status_code"),
            **(
                {"measurement_error": res.get("error")}
                if _measurement_failed(res)
                else {}
            ),
        },
        target_url=url,
    )


# ═══════════════ 페이지 레벨 체크 ═══════════════


def page_checks(page_result: Dict, page_type: str) -> List[Dict]:
    """한 페이지의 SEO/구조화데이터 체크 묶음."""
    url = page_result.get("final_url") or page_result.get("url")
    if _measurement_failed(page_result):
        # 전송 실패 시 빈 DOM을 실제 페이지로 오인해 title/meta/JSON-LD
        # "미설치"를 양산하지 않는다. 판정기는 status=error를 점수에서 제외한다.
        return [
            _chk(
                "page_fetch",
                "page",
                "error",
                {
                    "measurement_error": page_result.get("error")
                    or "no HTTP response",
                    "status_code": page_result.get("status_code"),
                    "attempt_count": page_result.get("attempt_count"),
                    "page_type": page_type,
                },
                target_url=url,
            )
        ]
    try:
        status_code = int(page_result.get("status_code"))
    except (TypeError, ValueError):
        status_code = 0
    if status_code >= 400:
        # 4xx는 사이트의 실제 접근성 문제지만, 그 오류 문서의 빈 title/meta를
        # 원래 페이지의 콘텐츠 결함으로 중복 판정하면 안 된다.
        return [
            _chk(
                "response_status",
                "page",
                "ok_observed",
                {
                    "status_code": status_code,
                    "redirect_depth": len(
                        page_result.get("redirect_chain") or []
                    ),
                    "page_type": page_type,
                },
                target_url=url,
            )
        ]
    checks: List[Dict] = []

    # 응답 상태 / 리다이렉트 깊이
    checks.append(
        _chk(
            "response_status",
            "page",
            "ok_observed" if page_result.get("ok") else "error",
            {
                "status_code": page_result.get("status_code"),
                "redirect_depth": len(page_result.get("redirect_chain") or []),
                "page_type": page_type,
            },
            target_url=url,
        )
    )

    # HTML 크기 (정적, Lighthouse 없음)
    checks.append(
        _chk(
            "page_weight_html",
            "page",
            "ok_observed" if page_result.get("content_length") is not None else "error",
            {"html_bytes": page_result.get("content_length")},
            target_url=url,
        )
    )

    # noindep via X-Robots-Tag 헤더
    headers = page_result.get("headers") or {}
    xrobots = headers.get("x-robots-tag")

    tree = P.html_tree(page_result.get("content"), page_result.get("text"))
    head = P.parse_head(tree)
    jsonld = P.parse_jsonld(tree)

    def add(cid, status, observed, raw=None):
        checks.append(_chk(cid, "page", status, observed, raw=raw, target_url=url))

    add(
        "title_present",
        "ok_observed" if head["title"] else "not_present",
        {"present": bool(head["title"]), "length": head["title_len"], "value": head["title"]},
    )
    add(
        "meta_description_present",
        "ok_observed" if head["meta_description"] else "not_present",
        {"present": bool(head["meta_description"]), "length": head["meta_description_len"]},
    )
    canonical = head["canonical"]
    add(
        "canonical_present",
        "ok_observed" if canonical else "not_present",
        _canonical_observation(canonical, url),
    )
    add("h1_count", "ok_observed", {"count": head["h1_count"], "texts": head["h1_texts"]})

    og_keys = list(head["og"].keys())
    add(
        "og_tags",
        "ok_observed" if og_keys else "not_present",
        {
            "present": bool(og_keys),
            "keys": og_keys,
            "has_title": "og:title" in head["og"],
            "has_image": "og:image" in head["og"],
        },
    )
    add(
        "twitter_card",
        "ok_observed" if head["twitter"] else "not_present",
        {"present": bool(head["twitter"]), "keys": list(head["twitter"].keys())},
    )

    valid_blocks = [b for b in jsonld if b["valid"]]
    parse_errors = [b["error"] for b in jsonld if not b["valid"]]
    all_types = sorted({t for b in valid_blocks for t in b["types"]})
    organizations = [
        org for b in valid_blocks for org in b.get("organizations", [])
    ]
    add(
        "jsonld_present",
        "ok_observed" if jsonld else "not_present",
        {"present": bool(jsonld), "block_count": len(jsonld)},
    )
    add(
        "jsonld_valid",
        "ok_observed" if jsonld and not parse_errors else ("not_present" if not jsonld else "error"),
        {"valid_blocks": len(valid_blocks), "parse_errors": parse_errors},
    )
    add(
        "jsonld_types",
        "ok_observed" if all_types else "not_present",
        {
            "types": all_types,
            "has_product": "Product" in all_types,
            "has_organization": "Organization" in all_types,
            "has_breadcrumb": "BreadcrumbList" in all_types,
            "has_faq": "FAQPage" in all_types,
            "has_article": "Article" in all_types,
            # 사이트 전체 @id 일관성 집계(jsonld_org_identity)의 페이지별 입력
            "organizations": organizations,
        },
    )

    hreflang = head["hreflang"]
    langs = [h["lang"] for h in hreflang]
    add(
        "hreflang_present",
        "ok_observed" if hreflang else "not_present",
        {"present": bool(hreflang), "langs": langs, "has_x_default": "x-default" in langs},
    )
    add(
        "viewport_meta",
        "ok_observed" if head["viewport"] else "not_present",
        {"present": bool(head["viewport"]), "value": head["viewport"]},
    )
    add(
        "charset_declared",
        "ok_observed" if head["charset"] else "not_present",
        {"present": bool(head["charset"]), "value": head["charset"]},
    )
    add(
        "html_lang",
        "ok_observed" if head["html_lang"] else "not_present",
        {"present": bool(head["html_lang"]), "value": head["html_lang"]},
    )

    imgs = P.audit_images(tree)
    coverage = (imgs["with_alt"] / imgs["total"] * 100) if imgs["total"] else None
    add(
        "images_alt_coverage",
        "ok_observed" if imgs["total"] else "not_present",
        {
            "total": imgs["total"],
            "with_alt": imgs["with_alt"],
            "empty_alt": imgs["empty_alt"],
            "coverage_pct": round(coverage, 1) if coverage is not None else None,
            "missing_sample": imgs["missing_sample"],
        },
    )

    mixed = P.find_mixed_content(tree, url or "")
    add(
        "mixed_content",
        "ok_observed",
        {"insecure_count": len(mixed), "sample": mixed},
    )

    # CSR 바일아웃 감지: JS 없이 받은 HTML 의 가시 텍스트량.
    # SSR 프레임워크에서도 특정 훅/API 가 페이지를 통째로 클라이언트 렌더로
    # 떨어뜨릴 수 있다 — 크롤러 눈에는 빈 페이지다.
    # 이미지 등 비-HTML 응답은 바이너리를 텍스트로 오인하므로 측정에서 제외한다.
    content_type = str(headers.get("content-type") or "").lower()
    is_html = ("html" in content_type) or not content_type
    if is_html:
        text_stats = P.visible_text_stats(tree)
        add(
            "visible_text_volume",
            "ok_observed" if tree is not None else "error",
            {
                "chars": text_stats["chars"],
                "words": text_stats["words"],
                "sample": text_stats["sample"],
                "skipped_non_html": False,
            },
        )
    else:
        add(
            "visible_text_volume",
            "ok_observed",
            {
                "chars": None,
                "words": None,
                "sample": None,
                "skipped_non_html": True,
                "content_type": content_type,
            },
        )

    noindex = False
    sources = []
    if head["robots_meta"] and "noindex" in head["robots_meta"]:
        noindex = True
        sources.append("meta_robots")
    if xrobots and "noindex" in xrobots.lower():
        noindex = True
        sources.append("x_robots_tag")
    add(
        "noindex_meta",
        "ok_observed",
        {"noindex": noindex, "sources": sources, "meta_robots": head["robots_meta"]},
    )

    return checks
