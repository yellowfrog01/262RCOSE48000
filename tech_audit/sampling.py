"""사이트 범위 샘플링 — 페이지 타입/템플릿을 결정적으로 고른다.

sitemap URL 을 경로 토큰으로 분류하고, 템플릿 시그니처(말단 숫자 ID 제거)로
디둡해 거의 동일한 PDP만 뽑는 낭비를 막는다. sitemap 후보가 있더라도 이미
수집한 홈페이지 응답이 있으면 그 링크를 합쳐 sitemap 누락 섹션을 보완한다.

``representative`` 모드는 타입별/템플릿별 표본이고, ``full`` 모드는 이름과
달리 반드시 명시 상한이 있는 ``capped_full`` 이다. 따라서 어느 모드도
무제한 전체 크롤을 했다고 잘못 표현하지 않는다.
"""

from __future__ import annotations

from collections import Counter
import re
from typing import Any, Dict, Iterable, List, Optional, Tuple
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

from tech_audit import parsers as P
from tech_audit._config import get
from tech_audit.fetch import DEFAULT_UA, Fetcher, normalize_root, robots_agent_name

PDP_TOKENS = get("PDP_PATH_TOKENS", ["/product", "/products/", "/goods", "/item", "product_no", "/p/"])
CATEGORY_TOKENS = get(
    "CATEGORY_PATH_TOKENS",
    [
        "/category",
        "/collections",
        "/catalog",
        "/shop",
        "/product/list",
        "/products/list",
        "/goods/list",
        "/item/list",
    ],
)
BOARD_TOKENS = get(
    "BOARD_PATH_TOKENS",
    [
        "/article",
        "/bbs",
        "/blog",
        "/board",
        "/community",
        "/news",
        "/notice",
        "/qna",
        "/review",
    ],
)
CONTENT_TOKENS = get(
    "CONTENT_PATH_TOKENS",
    [
        "/about",
        "/brand",
        "/company",
        "/contact",
        "/content",
        "/contents",
        "/customer",
        "/doc",
        "/faq",
        "/guide",
        "/help",
        "/page",
        "/pages",
        "/service",
        "/story",
        "/support",
    ],
)
POLICY_TOKENS = get(
    "POLICY_PATH_TOKENS",
    [
        "/agreement",
        "/doc/antiemail",
        "/doc/private",
        "/legal",
        "/policies",
        "/policy",
        "/privacy",
        "/refund",
        "/shipping-policy",
        "/terms",
    ],
)
SAMPLE_PER_TYPE = int(get("TECH_SAMPLE_PER_TYPE", 3))
MAX_PAGES = int(get("TECH_MAX_PAGES", 19))
URL_CANONICALIZATION_VERSION = "tech-url-v2"
PAGE_TYPES = ("main", "pdp", "category", "board", "content", "policy", "other")
SAMPLED_PAGE_TYPES = PAGE_TYPES[1:]
CRAWL_MODES = ("representative", "full")
ROBOTS_SAMPLING_AGENT = robots_agent_name(DEFAULT_UA)  # 실제로 보내는 UA 의 이름으로 robots 규칙을 고른다
ROBOTS_MATCHING_VERSION = "robots-rfc9309-google-v1"

_LISTING_SEGMENTS = {
    "all",
    "categories",
    "category",
    "catalog",
    "collections",
    "list",
    "list2",
    "search",
}
_PDP_ROUTE_SEGMENTS = {"goods", "item", "p", "product", "products"}
_PDP_QUERY_KEYS = {
    "goods_no",
    "item_no",
    "product_no",
}
_CATEGORY_QUERY_KEYS = {
    "cate_no",
    "category_no",
    "collection",
    "collection_id",
}
_SOURCE_PRIORITY = {
    "root": 0,
    "extra_urls": 1,
    "sitemap": 2,
    "homepage_links": 3,
}


def canonical_url(url: str, root_url: str = "") -> str:
    """중복 제거/정렬 **identity 전용** canonical URL.

    identity에서는 URL의 표현 차이(호스트 대소문자, 동일 사이트의
    http/https·www, fragment, query 순서, 기본 포트, 루트 외 trailing slash)를
    제거한다. 반환값을 실제 요청 URL로 사용하면 signed query나 www 리다이렉트
    의미가 바뀔 수 있으므로, fetch/output에는 반드시 원래 후보 URL을 사용한다.
    경로의 대소문자는 서버에서 서로 다른 리소스일 수 있어 보존한다.
    """
    raw = (url or "").strip()
    if not raw:
        return ""
    root_parts = None
    if root_url:
        canonical_root = normalize_root(root_url)
        root_parts = urlsplit(canonical_root)
        raw = urljoin(canonical_root.rstrip("/") + "/", raw)
    elif "://" not in raw:
        raw = "https://" + raw.lstrip("/")

    try:
        parts = urlsplit(raw)
        scheme = (parts.scheme or "https").lower()
        host = (parts.hostname or "").lower()
        if not host:
            return ""
        try:
            port = parts.port
        except ValueError:
            return ""
        if (
            root_parts is not None
            and host.removeprefix("www.")
            == (root_parts.hostname or "").lower().removeprefix("www.")
        ):
            # 같은 사이트의 http/https·www 표현 차이는 실행 대상 root로 고정한다.
            scheme = (root_parts.scheme or scheme).lower()
            host = (root_parts.hostname or host).lower()
            try:
                port = root_parts.port
            except ValueError:
                return ""
        if ":" in host and not host.startswith("["):
            host = f"[{host}]"
        default_port = (scheme == "http" and port == 80) or (
            scheme == "https" and port == 443
        )
        netloc = host if port is None or default_port else f"{host}:{port}"
        if parts.username:
            # Credentials should not normally appear in audit targets, but retain
            # them if explicitly configured so canonicalisation is lossless.
            userinfo = parts.username
            if parts.password is not None:
                userinfo += f":{parts.password}"
            netloc = f"{userinfo}@{netloc}"
        path = parts.path or "/"
        if path != "/":
            path = path.rstrip("/") or "/"
        query = urlencode(
            sorted(parse_qsl(parts.query, keep_blank_values=True)),
            doseq=True,
        )
        return urlunsplit((scheme, netloc, path, query, ""))
    except Exception:
        return ""


def _request_url(url: str, root_url: str) -> str:
    """상대경로만 절대화하고 실제 요청 표현은 보존한다(fragment만 제거)."""
    raw = (url or "").strip()
    if not raw:
        return ""
    if "://" not in raw:
        raw = urljoin(root_url.rstrip("/") + "/", raw)
    try:
        parts = urlsplit(raw)
        if not parts.hostname:
            return ""
        # fragment는 HTTP 요청에 전송되지 않으므로 output에서도 제거한다.
        return urlunsplit(
            (parts.scheme, parts.netloc, parts.path or "/", parts.query, "")
        )
    except Exception:
        return ""


def _canonical_dedupe(
    urls: Iterable[str],
    root_url: str,
    *,
    preserve_input_order: bool,
) -> List[str]:
    """Canonical URL 기준으로 중복 제거.

    canonical key로 정렬하고 같은 identity의 실제 URL 표현도 사전순으로
    하나를 택해 입력 순서에 영향을 받지 않는다.
    """
    variants: Dict[str, List[str]] = {}
    input_keys: List[str] = []
    for raw in urls:
        request_url = _request_url(raw, root_url)
        canonical = canonical_url(request_url, root_url)
        if not canonical:
            continue
        if canonical not in variants:
            variants[canonical] = []
            input_keys.append(canonical)
        variants[canonical].append(request_url)
    ordered_keys = input_keys if preserve_input_order else sorted(variants)
    # 같은 canonical identity의 표현이 여러 개면 입력 순서가 아닌 원문
    # 사전순으로 하나를 택해 shuffled input에도 동일한 실제 fetch URL을 고른다.
    return [sorted(set(variants[key]))[0] for key in ordered_keys]


def _contains_configured_token(haystack: str, tokens: Iterable[str]) -> bool:
    return any(str(token).lower() in haystack for token in tokens if token)


def _is_listing_segment(segment: str) -> bool:
    base = segment.split(".", 1)[0]
    return (
        base in _LISTING_SEGMENTS
        or base.endswith(("_list", "-list"))
        or (
            base.startswith("list")
            and base.removeprefix("list").isdigit()
        )
    )


def classify_url(url: str) -> str:
    """URL 경로를 보고 main/pdp/category/board/content/policy/other를 추정.

    ``/product/list``·``/product/list2``는 넓은 ``/product`` 토큰보다 먼저
    카테고리로 판정한다. 동적 상세 경로와 명시적인 상품 번호 query만 PDP로
    우선 확정해 목록 URL이 상세 페이지 표본을 잠식하지 않게 한다.
    """
    p = urlsplit(url)
    path = (p.path or "/").lower()
    query_pairs = parse_qsl(p.query or "", keep_blank_values=True)
    query_map = {key.lower(): value.lower() for key, value in query_pairs}
    query_keys = set(query_map)
    query = (p.query or "").lower()
    if path in ("", "/"):
        return "main"
    hay = path + "?" + query
    segments = [segment for segment in path.split("/") if segment]
    first = segments[0] if segments else ""

    # 게시판 아래 상품명/가이드 경로를 PDP로 오인하지 않는다.
    if first in {"article", "bbs", "blog", "board", "news", "notice"}:
        return "board"

    # 일부 자체몰은 목록 route를 그대로 쓰고 query로 상세 화면을 연다.
    # 예: /product/list2?viewMode=view&idx=24
    if (
        query_map.get("viewmode") in {"view", "detail"}
        and "idx" in query_keys
    ):
        return "pdp"

    if (
        first in {"categories", "category", "catalog", "collections"}
        or any(_is_listing_segment(segment) for segment in segments)
    ):
        return "category"

    if query_keys & _PDP_QUERY_KEYS:
        return "pdp"
    if query_keys & _CATEGORY_QUERY_KEYS:
        return "category"

    for index, segment in enumerate(segments):
        if segment not in _PDP_ROUTE_SEGMENTS:
            continue
        tail = segments[index + 1 :]
        if tail and not _is_listing_segment(tail[0]):
            return "pdp"
        # /product, /products, /goods 등 단독 랜딩은 목록으로 취급한다.
        if not tail and index == 0:
            return "category"

    # 법적/정책 페이지는 흔히 /pages/privacy처럼 콘텐츠 경로 아래에 있으므로
    # content보다 먼저 분류한다. 단, /product/refund-kit 같은 PDP 경로는 위에서
    # 이미 확정해 상품 slug를 정책으로 오인하지 않는다.
    if _contains_configured_token(hay, POLICY_TOKENS):
        return "policy"

    if _contains_configured_token(hay, CATEGORY_TOKENS):
        return "category"
    if _contains_configured_token(hay, PDP_TOKENS):
        return "pdp"
    if _contains_configured_token(hay, BOARD_TOKENS):
        return "board"
    if _contains_configured_token(hay, CONTENT_TOKENS):
        return "content"
    return "other"


def _template_signature(url: str) -> str:
    """숫자 세그먼트를 치환하고 query 변형은 제거해 같은 템플릿을 묶는다."""
    p = urlsplit(url)
    segs = []
    for seg in (p.path or "").split("/"):
        if seg.isdigit():
            segs.append("{id}")
        else:
            segs.append(seg)
    return p.netloc + "/".join(segs)


def _same_site(url: str, canonical_root: str) -> bool:
    candidate_host = (urlsplit(url).hostname or "").lower().removeprefix("www.")
    root_host = (urlsplit(canonical_root).hostname or "").lower().removeprefix("www.")
    return bool(candidate_host) and candidate_host == root_host


_UNRESERVED_ASCII = frozenset(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
)
_HEX_PAIR = re.compile(r"^[0-9A-Fa-f]{2}$")


def _normalize_robots_octets(value: str) -> str:
    """RFC 9309 비교용으로 URI/rule octet 표현을 정규화한다.

    percent-encoded unreserved ASCII는 원문 문자로 되돌리고, reserved/non-ASCII
    octet은 대문자 ``%HH`` 표현으로 유지한다. 원문 non-ASCII도 UTF-8 octet으로
    percent-encode하여 같은 경로의 escaped/unescaped 표기가 동일하게 매칭된다.
    """
    raw = str(value or "")
    out: List[str] = []
    index = 0
    while index < len(raw):
        char = raw[index]
        if (
            char == "%"
            and index + 2 < len(raw)
            and _HEX_PAIR.fullmatch(raw[index + 1:index + 3])
        ):
            byte = int(raw[index + 1:index + 3], 16)
            decoded = chr(byte)
            if decoded in _UNRESERVED_ASCII:
                out.append(decoded)
            else:
                out.append(f"%{byte:02X}")
            index += 3
            continue
        if ord(char) > 0x7F:
            out.extend(f"%{byte:02X}" for byte in char.encode("utf-8"))
        else:
            out.append(char)
        index += 1
    return "".join(out)


def _robots_target(url: str) -> str:
    """robots 규칙과 비교할 case-sensitive path+query를 반환한다."""
    parts = urlsplit(url)
    target = parts.path or "/"
    if parts.query:
        target += "?" + parts.query
    return _normalize_robots_octets(target)


def _normalize_robots_rule(rule: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    rule_type = str(rule.get("type") or "").strip().lower()
    value = str(rule.get("value") or "").strip()
    if rule_type not in {"allow", "disallow"} or not value:
        return None
    # 기존 ``robots_disallow_prefixes`` 호출자는 leading slash가 없는 값도
    # prefix로 처리했다. additive API migration에서도 그 동작은 보존한다.
    if not value.startswith("/"):
        value = "/" + value
    normalized = _normalize_robots_octets(value)
    # Google parser에서 끝의 '*'는 결과를 바꾸지 않으므로 specificity에도
    # 포함하지 않는다. '$' 앞의 wildcard는 end-match 의미가 있어 유지한다.
    if not normalized.endswith("$"):
        normalized = normalized.rstrip("*")
    if not normalized:
        return None
    return {
        "type": rule_type,
        "value": value,
        "normalized_value": normalized,
    }


def _robots_rule_regex(normalized_rule: str) -> re.Pattern[str]:
    anchored = normalized_rule.endswith("$")
    body = normalized_rule[:-1] if anchored else normalized_rule
    expression = "".join(
        ".*" if char == "*" else re.escape(char)
        for char in body
    )
    if anchored:
        expression += "$"
    return re.compile("^" + expression)


def _robots_rule_specificity(normalized_rule: str) -> int:
    """Google 관행의 rule-path 길이(escaped octet은 한 octet)를 계산한다."""
    count = 0
    index = 0
    while index < len(normalized_rule):
        if (
            normalized_rule[index] == "%"
            and index + 2 < len(normalized_rule)
            and _HEX_PAIR.fullmatch(normalized_rule[index + 1:index + 3])
        ):
            count += 1
            index += 3
            continue
        count += 1
        index += 1
    return count


def _normalize_robots_policy(
    policy: Optional[Dict[str, Any]],
    legacy_disallow_prefixes: Iterable[str],
) -> Dict[str, Any]:
    """새 정책 객체와 기존 disallow-prefix 인자를 하나의 additive 계약으로 만든다."""
    if policy is None:
        rules = [
            {"type": "disallow", "value": str(value or "").strip()}
            for value in legacy_disallow_prefixes
            if str(value or "").strip()
        ]
        source = "legacy_disallow_prefixes" if rules else "implicit_allow"
        raw: Dict[str, Any] = {
            "agent": ROBOTS_SAMPLING_AGENT,
            "policy_source": source,
            "selected_group_count": 0,
            "selected_group_indexes": [],
            "rules": rules,
        }
    else:
        raw = dict(policy)
        rules = list(raw.get("rules") or [])
        # 이전 robots_policy_for_agent 형태를 받아도 안전하게 마이그레이션한다.
        if not rules:
            rules.extend(
                {"type": "allow", "value": value}
                for value in raw.get("allow_rules", []) or []
            )
            rules.extend(
                {"type": "disallow", "value": value}
                for value in raw.get("disallow_rules", []) or []
            )

    normalized_rules = [
        normalized
        for rule in rules
        if isinstance(rule, dict)
        and (normalized := _normalize_robots_rule(rule)) is not None
    ]
    # 중복 규칙은 결과에 영향을 주지 않으며 RFC 9309가 dedupe를 허용한다.
    unique_rules: Dict[Tuple[str, str], Dict[str, Any]] = {}
    for rule in normalized_rules:
        unique_rules[(rule["type"], rule["normalized_value"])] = rule
    ordered_rules = sorted(
        unique_rules.values(),
        key=lambda rule: (
            rule["normalized_value"],
            0 if rule["type"] == "allow" else 1,
        ),
    )
    return {
        "matching_version": ROBOTS_MATCHING_VERSION,
        "agent": str(raw.get("agent") or ROBOTS_SAMPLING_AGENT),
        "policy_source": str(raw.get("policy_source") or "implicit_allow"),
        "selected_group_count": int(raw.get("selected_group_count") or 0),
        "selected_group_indexes": [
            int(value)
            for value in raw.get("selected_group_indexes", []) or []
            if isinstance(value, int)
        ],
        "rules": ordered_rules,
    }


def robots_url_decision(url: str, policy: Dict[str, Any]) -> Dict[str, Any]:
    """RFC 9309 + Google wildcard 관행으로 URL의 crawl 허용 여부를 판정한다.

    path와 query의 시작부터 case-sensitive로 비교하고, 가장 긴 매칭 rule을
    적용한다. specificity 동률이면 least-restrictive인 Allow가 우선한다.
    """
    target = _robots_target(url)
    if target == "/robots.txt":
        return {
            "allowed": True,
            "target": target,
            "matched_rule": None,
            "reason": "robots_txt_implicitly_allowed",
        }

    matches: List[Dict[str, Any]] = []
    for raw_rule in policy.get("rules", []) or []:
        rule = (
            raw_rule
            if isinstance(raw_rule, dict) and raw_rule.get("normalized_value")
            else _normalize_robots_rule(raw_rule)
            if isinstance(raw_rule, dict)
            else None
        )
        if rule is None:
            continue
        if not _robots_rule_regex(rule["normalized_value"]).match(target):
            continue
        matches.append(
            {
                **rule,
                "specificity": _robots_rule_specificity(
                    rule["normalized_value"]
                ),
            }
        )

    if not matches:
        return {
            "allowed": True,
            "target": target,
            "matched_rule": None,
            "reason": "no_matching_rule",
        }

    # specificity가 가장 높은 rule, 동률에서는 Allow를 택한다.
    winner = max(
        matches,
        key=lambda rule: (
            rule["specificity"],
            1 if rule["type"] == "allow" else 0,
        ),
    )
    return {
        "allowed": winner["type"] == "allow",
        "target": target,
        "matched_rule": {
            "type": winner["type"],
            "value": winner["value"],
            "normalized_value": winner["normalized_value"],
            "specificity": winner["specificity"],
        },
        "reason": (
            "matched_allow"
            if winner["type"] == "allow"
            else "matched_disallow"
        ),
    }


def _public_robots_policy(policy: Dict[str, Any]) -> Dict[str, Any]:
    """raw JSON에 넣을 결정적이고 JSON-safe한 sampling 정책 provenance."""
    return {
        "matching_version": policy["matching_version"],
        "agent": policy["agent"],
        "policy_source": policy["policy_source"],
        "selected_group_count": policy["selected_group_count"],
        "selected_group_indexes": list(policy["selected_group_indexes"]),
        "rules": [
            {
                "type": rule["type"],
                "value": rule["value"],
                "normalized_value": rule["normalized_value"],
                "specificity": _robots_rule_specificity(
                    rule["normalized_value"]
                ),
            }
            for rule in policy["rules"]
        ],
    }


def _type_counts(rows: Iterable[Dict[str, Any]]) -> Dict[str, int]:
    counts = Counter(
        row.get("page_type", "other")
        if row.get("page_type") in PAGE_TYPES
        else "other"
        for row in rows
    )
    return {
        page_type: int(counts.get(page_type, 0))
        for page_type in PAGE_TYPES
    }


def coverage_summary(
    discovered_candidates: Iterable[Dict[str, Any]],
    sampled_pages: Iterable[Dict[str, Any]],
    *,
    crawl_mode: str,
    max_pages: int,
    excluded_robots: Iterable[Dict[str, Any]] = (),
    excluded_external_count: int = 0,
    selected_before_cap_count: Optional[int] = None,
    per_type_quota: Optional[int] = None,
    robots_policy: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """결정적인 범위 요약을 만든다.

    ``discovered_candidates``는 canonical/same-site 중복 제거 후 robots 적용
    전 후보이다. 따라서 발견 수, robots 제외 수, 실제 적격 수가 서로 모순되지
    않는다. 이 함수는 네트워크나 현재 시각에 의존하지 않는다.
    """
    if crawl_mode not in CRAWL_MODES:
        raise ValueError(f"unsupported crawl_mode: {crawl_mode}")
    if max_pages < 1:
        raise ValueError("max_pages must be >= 1")

    discovered = list(discovered_candidates)
    sampled = list(sampled_pages)
    robot_rows = list(excluded_robots)
    robot_urls = {
        row.get("url")
        for row in robot_rows
        if isinstance(row.get("url"), str)
    }
    eligible = [
        row
        for row in discovered
        if row.get("url") not in robot_urls
    ]
    selected_count = (
        int(selected_before_cap_count)
        if selected_before_cap_count is not None
        else len(sampled)
    )
    truncated_by_cap = selected_count > len(sampled)
    representative_reduction = (
        crawl_mode == "representative" and len(eligible) > selected_count
    )

    discovered_by_type = _type_counts(discovered)
    eligible_by_type = _type_counts(eligible)
    sampled_by_type = _type_counts(sampled)
    excluded_by_robots_type = _type_counts(robot_rows)
    excluded_rule_counts: Counter = Counter()
    for row in robot_rows:
        decision = row.get("robots_decision") or {}
        matched = decision.get("matched_rule") or {}
        if matched.get("type") != "disallow":
            continue
        excluded_rule_counts[
            (
                str(matched.get("value") or ""),
                str(matched.get("normalized_value") or ""),
                int(matched.get("specificity") or 0),
            )
        ] += 1
    counts_by_type = {
        page_type: {
            "discovered": discovered_by_type[page_type],
            "eligible": eligible_by_type[page_type],
            "sampled": sampled_by_type[page_type],
            "excluded_by_robots": excluded_by_robots_type[page_type],
        }
        for page_type in PAGE_TYPES
    }

    return {
        "mode": "capped_full" if crawl_mode == "full" else "representative",
        "requested_mode": crawl_mode,
        "max_pages": int(max_pages),
        "per_type_quota": (
            int(per_type_quota)
            if crawl_mode == "representative" and per_type_quota is not None
            else None
        ),
        # Dashboard/외부 계약의 canonical 필드.
        "discovered_url_count": len(discovered),
        "eligible_url_count": len(eligible),
        "sampled_page_count": len(sampled),
        "excluded_by_robots_count": len(robot_rows),
        "counts_by_type": counts_by_type,
        # 상세 분석 및 기존 초안 소비자를 위한 명시 alias.
        "discovered_count": len(discovered),
        "eligible_count": len(eligible),
        "sampled_count": len(sampled),
        "discovered_by_type": discovered_by_type,
        "eligible_by_type": eligible_by_type,
        "sampled_by_type": sampled_by_type,
        "excluded_robots_count": len(robot_rows),
        "excluded_robots_by_type": excluded_by_robots_type,
        "robots_policy": _public_robots_policy(
            _normalize_robots_policy(robots_policy, [])
        ),
        "excluded_robots_by_rule": [
            {
                "type": "disallow",
                "value": value,
                "normalized_value": normalized_value,
                "specificity": specificity,
                "excluded_count": count,
            }
            for (
                value,
                normalized_value,
                specificity,
            ), count in sorted(excluded_rule_counts.items())
        ],
        "excluded_external_count": int(excluded_external_count),
        "cap_reached": truncated_by_cap,
        "truncated": len(eligible) > len(sampled),
        "truncated_by_cap": truncated_by_cap,
        "representative_reduction": representative_reduction,
    }


def _homepage_urls(
    root: str,
    canonical_root: str,
    fetcher: Fetcher,
    root_result: Optional[Dict],
    *,
    should_fetch_fallback: bool,
) -> List[str]:
    if root_result is None and not should_fetch_fallback:
        return []
    result = root_result if root_result is not None else fetcher.get(root)
    tree = P.html_tree(result.get("content"), result.get("text"))
    return _canonical_dedupe(
        (link["href"] for link in P.extract_links(tree, root)),
        canonical_root,
        preserve_input_order=False,
    )


def _candidate_inventory(
    root_url: str,
    sitemap_urls: Iterable[str],
    fetcher: Fetcher,
    extra_urls: Optional[Iterable[str]],
    robots_policy: Dict[str, Any],
    root_result: Optional[Dict],
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], int]:
    """source 우선순위로 canonical 후보를 합치고 제외 내역을 반환한다."""
    root = normalize_root(root_url).rstrip("/") + "/"
    canonical_root_key = canonical_url(root)
    if not canonical_root_key:
        raise ValueError("root_url must contain a valid host")

    # 입력 배열 순서가 바뀌어도 결과가 같고, source 간에는
    # extra_urls > sitemap > homepage_links 우선순위가 유지된다.
    explicit = _canonical_dedupe(
        extra_urls or [],
        root,
        preserve_input_order=False,
    )
    sitemap = _canonical_dedupe(
        sitemap_urls or [],
        root,
        preserve_input_order=False,
    )
    preliminary_same_site = any(
        _same_site(url, root)
        and canonical_url(url, root) != canonical_root_key
        for url in explicit + sitemap
    )
    homepage = _homepage_urls(
        root,
        root,
        fetcher,
        root_result,
        should_fetch_fallback=not preliminary_same_site,
    )

    source_lists = (
        ("extra_urls", explicit),
        ("sitemap", sitemap),
        ("homepage_links", homepage),
    )
    inventory: Dict[str, Dict[str, Any]] = {
        canonical_root_key: {
            "url": root,
            "canonical_key": canonical_root_key,
            "page_type": "main",
            "selection_source": "root",
        }
    }
    external_urls = set()
    for source, urls in source_lists:
        for url in urls:
            canonical_key = canonical_url(url, root)
            if not canonical_key:
                continue
            if not _same_site(url, root):
                external_urls.add(canonical_key)
                continue
            if canonical_key in inventory:
                continue
            inventory[canonical_key] = {
                "url": url,
                "canonical_key": canonical_key,
                "page_type": classify_url(url),
                "selection_source": source,
            }

    candidates = sorted(
        inventory.values(),
        key=lambda row: (
            _SOURCE_PRIORITY.get(row["selection_source"], 99),
            row["canonical_key"],
        ),
    )
    excluded_robots: List[Dict[str, Any]] = []
    for row in candidates:
        if row["page_type"] == "main":
            continue
        decision = robots_url_decision(row["url"], robots_policy)
        if not decision["allowed"]:
            excluded_robots.append(
                {
                    **row,
                    "robots_decision": decision,
                }
            )
    return candidates, excluded_robots, len(external_urls)


def _manifest_row(candidate: Dict[str, Any]) -> Dict[str, Any]:
    if candidate["page_type"] == "main":
        return {
            "url": candidate["url"],
            "page_type": "main",
            "source": "root",
        }
    return {
        "url": candidate["url"],
        "page_type": candidate["page_type"],
        # 기존 raw 계약을 보존하고, 정확한 우선순위 출처는 별도 기록한다.
        "source": "sitemap_or_links",
        "selection_source": candidate["selection_source"],
    }


def _representative_candidates(
    eligible: List[Dict[str, Any]],
    per_type_quota: int,
) -> List[Dict[str, Any]]:
    """타입·상위 경로 섹션·템플릿을 고르게 대표하도록 선택한다."""
    buckets: Dict[str, List[Dict[str, Any]]] = {
        page_type: [] for page_type in SAMPLED_PAGE_TYPES
    }
    signatures: Dict[str, set] = {
        page_type: set() for page_type in SAMPLED_PAGE_TYPES
    }
    for candidate in eligible:
        page_type = candidate["page_type"]
        if page_type == "main":
            continue
        signature = _template_signature(candidate["canonical_key"])
        if signature in signatures[page_type]:
            continue
        signatures[page_type].add(signature)
        buckets[page_type].append(candidate)

    # 같은 타입 안에서도 /customer/*만 세 개 뽑고 /doc/*를 놓치는 식의
    # 편향을 막는다. 먼저 상위 path section별 첫 후보를 뽑고 남은 quota를
    # 원래의 source-priority/canonical 순서로 채운다.
    for page_type, candidates in buckets.items():
        diverse: List[Dict[str, Any]] = []
        seen_sections = set()
        for candidate in candidates:
            segments = [
                segment
                for segment in urlsplit(candidate["url"]).path.split("/")
                if segment
            ]
            section = segments[0].lower() if segments else "/"
            if section in seen_sections:
                continue
            seen_sections.add(section)
            diverse.append(candidate)
            if len(diverse) >= per_type_quota:
                break
        if len(diverse) < per_type_quota:
            selected_keys = {row["canonical_key"] for row in diverse}
            for candidate in candidates:
                if candidate["canonical_key"] in selected_keys:
                    continue
                diverse.append(candidate)
                selected_keys.add(candidate["canonical_key"])
                if len(diverse) >= per_type_quota:
                    break
        buckets[page_type] = diverse

    main = [row for row in eligible if row["page_type"] == "main"]
    selected = main[:1]
    for offset in range(per_type_quota):
        for page_type in SAMPLED_PAGE_TYPES:
            if offset < len(buckets[page_type]):
                selected.append(buckets[page_type][offset])
    return selected


def build_sample_plan(
    root_url: str,
    sitemap_urls: List[str],
    fetcher: Fetcher,
    extra_urls: Optional[List[str]] = None,
    robots_disallow_prefixes: Optional[List[str]] = None,
    root_result: Optional[Dict] = None,
    *,
    crawl_mode: str = "representative",
    max_pages: Optional[int] = None,
    robots_policy: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """샘플 manifest와 범위 요약을 함께 반환한다.

    ``full``은 무제한 실행을 허용하지 않는다. 호출자가 ``max_pages``를
    명시해야 하며 결과 metadata에도 ``capped_full``로 기록된다.
    """
    if crawl_mode not in CRAWL_MODES:
        raise ValueError(f"unsupported crawl_mode: {crawl_mode}")
    if crawl_mode == "full" and max_pages is None:
        raise ValueError("full crawl_mode requires an explicit max_pages cap")
    effective_max = MAX_PAGES if max_pages is None else int(max_pages)
    if effective_max < 1:
        raise ValueError("max_pages must be >= 1")

    effective_robots_policy = _normalize_robots_policy(
        robots_policy,
        robots_disallow_prefixes or [],
    )
    candidates, excluded_robots, external_count = _candidate_inventory(
        root_url,
        sitemap_urls,
        fetcher,
        extra_urls,
        effective_robots_policy,
        root_result,
    )
    excluded_urls = {row["url"] for row in excluded_robots}
    eligible = [
        row for row in candidates if row["url"] not in excluded_urls
    ]
    if crawl_mode == "representative":
        before_cap = _representative_candidates(eligible, SAMPLE_PER_TYPE)
        quota: Optional[int] = SAMPLE_PER_TYPE
    else:
        # source priority → canonical URL 순서. template dedupe 없이 모든 적격
        # 후보를 고려하되 명시 cap까지만 실행한다.
        before_cap = eligible
        quota = None
    selected = before_cap[:effective_max]
    manifest = [_manifest_row(row) for row in selected]
    summary = coverage_summary(
        candidates,
        manifest,
        crawl_mode=crawl_mode,
        max_pages=effective_max,
        excluded_robots=excluded_robots,
        excluded_external_count=external_count,
        selected_before_cap_count=len(before_cap),
        per_type_quota=quota,
        robots_policy=effective_robots_policy,
    )
    return {
        "sample": manifest,
        "coverage": summary,
    }


def build_sample(
    root_url: str,
    sitemap_urls: List[str],
    fetcher: Fetcher,
    extra_urls: Optional[List[str]] = None,
    robots_disallow_prefixes: Optional[List[str]] = None,
    root_result: Optional[Dict] = None,
    *,
    crawl_mode: str = "representative",
    max_pages: Optional[int] = None,
    robots_policy: Optional[Dict[str, Any]] = None,
) -> List[Dict]:
    """기존 호환 manifest 반환. 범위 metadata는 build_sample_plan을 사용한다."""
    return build_sample_plan(
        root_url,
        sitemap_urls,
        fetcher,
        extra_urls,
        robots_disallow_prefixes,
        root_result,
        crawl_mode=crawl_mode,
        max_pages=max_pages,
        robots_policy=robots_policy,
    )["sample"]
