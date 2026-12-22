"""라인/구조 단위 파서 — Tech Audit 의 핵심.

[설계 원칙] "Python regex 신뢰 ❌ → 라인/구조 단위 검증."
- robots.txt / llms.txt : 줄 단위로 쪼개 토큰 분류 (거대 정규식 금지)
- sitemap.xml : lxml.etree 로 엄격한 XML/QName 구조 검증
- head/meta/img/link : lxml.html DOM 노드 조회
- JSON-LD : 블록별 실제 json.loads (문자열 스캔 금지)

모든 파서는 예외를 삼키고 구조화된 결과를 반환한다(상위에서 status 판정).
"""

from __future__ import annotations

import json
from typing import Dict, List, Optional, Tuple
from urllib.parse import urljoin, urlparse

from lxml import etree, html as lxml_html


# ── HTML 트리 빌더 (관용적) ───────────────────────────────────────────


def html_tree(content, text: Optional[str] = None):
    """bytes 또는 str 에서 lxml HTML 루트를 만든다. 실패 시 None."""
    try:
        if text:
            return lxml_html.fromstring(text)
        if isinstance(content, (bytes, bytearray)):
            # bytes 는 meta charset 으로 인코딩 추정 — lxml 가 처리
            return lxml_html.fromstring(content)
        if isinstance(content, str) and content.strip():
            return lxml_html.fromstring(content)
    except Exception:
        return None
    return None


# ── robots.txt (줄 단위) ─────────────────────────────────────────────


def parse_robots(text: str) -> Dict:
    """robots.txt 를 줄 단위로 분류.

    반환: {groups:[{agents:[], rules:[{type, value}]}], sitemaps:[], raw_lines:int}
    각 그룹은 연속된 User-agent 라인들과 그 뒤 Allow/Disallow 규칙으로 구성.
    User-agent보다 앞선 규칙은 RFC 9309 §2.2.2에 따라 적용하지 않는다.
    """
    groups: List[Dict] = []
    sitemaps: List[str] = []
    current: Optional[Dict] = None
    expecting_agent = False
    line_count = 0
    ignored_rule_count = 0

    for raw in (text or "").splitlines():
        line_count += 1
        # 줄별 주석 제거
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        if ":" not in line:
            continue
        field, _, value = line.partition(":")
        field = field.strip().lower()
        value = value.strip()

        if field == "user-agent":
            if not expecting_agent or current is None:
                current = {"agents": [], "rules": []}
                groups.append(current)
                expecting_agent = True
            current["agents"].append(value)
        elif field in ("allow", "disallow"):
            expecting_agent = False
            if current is None:
                ignored_rule_count += 1
                continue
            current["rules"].append({"type": field, "value": value})
        elif field == "sitemap":
            sitemaps.append(value)
        else:
            # crawl-delay 등 기타 지시문은 무시(존재만 중요치 않음)
            expecting_agent = False

    return {
        "groups": groups,
        "sitemaps": sitemaps,
        "raw_lines": line_count,
        "ignored_rule_count": ignored_rule_count,
    }


def robots_disallows_all(parsed: Dict) -> bool:
    """wildcard 그룹이 예외 없이 전체 경로를 막을 때만 True."""
    return bool(robots_policy_for_agent(parsed, "*")["blocked_all"])


def robots_policy_for_agent(parsed: Dict, agent: str) -> Dict:
    """특정 crawler의 robots 정책을 보수적으로 요약한다.

    명시 agent 그룹이 있으면 wildcard 그룹보다 우선하고, 같은 agent의 여러
    그룹은 합친다. 현재 진단 목적은 사이트 전면 차단과 부분 제한을 구분하는
    것이므로 wildcard path 정규식 해석 대신 규칙 원문을 함께 보존한다.
    """
    needle = (agent or "").strip().lower()
    groups = parsed.get("groups", []) if isinstance(parsed, dict) else []
    explicit = [
        (index, group)
        for index, group in enumerate(groups)
        if any(
            str(value or "").strip().lower() == needle
            for value in group.get("agents", [])
        )
    ]
    wildcard = [
        (index, group)
        for index, group in enumerate(groups)
        if any(
            str(value or "").strip() == "*"
            for value in group.get("agents", [])
        )
    ]
    selected = explicit or wildcard
    rules = [
        {
            "type": str(rule.get("type") or "").lower(),
            "value": str(rule.get("value") or "").strip(),
        }
        for _, group in selected
        for rule in group.get("rules", [])
        if str(rule.get("type") or "").lower() in {"allow", "disallow"}
    ]
    disallows = sorted(
        {
            rule["value"]
            for rule in rules
            if rule["type"] == "disallow" and rule["value"]
        }
    )
    allows = sorted(
        {
            rule["value"]
            for rule in rules
            if rule["type"] == "allow" and rule["value"]
        }
    )
    # '/' 또는 '/*' 차단에 어떤 Allow 예외도 없을 때만 전면 차단이다.
    # 예외가 있으면 접근 범위를 별도 검토해야 하는 부분 제한으로 기록한다.
    blocked_all = (
        any(value in {"/", "/*"} for value in disallows)
        and not allows
    )
    return {
        "agent": agent,
        "policy_source": (
            "explicit"
            if explicit
            else ("wildcard" if wildcard else "implicit_allow")
        ),
        "selected_group_count": len(selected),
        "selected_group_indexes": [index for index, _ in selected],
        # 실제 URL 허용 판정은 원래 규칙의 type/value 쌍을 사용한다.
        # 기존 allow_rules/disallow_rules 필드는 아래에서 계속 보존한다.
        "rules": rules,
        "blocked_all": blocked_all,
        "has_partial_disallow": bool(disallows) and not blocked_all,
        "disallow_rules": disallows,
        "allow_rules": allows,
    }


# ── sitemap.xml (실제 XML 파싱) ──────────────────────────────────────

SITEMAP_NAMESPACE = "http://www.sitemaps.org/schemas/sitemap/0.9"
_ALLOWED_SITEMAP_NAMESPACES = {"", SITEMAP_NAMESPACE}
_SITEMAP_ROOTS = {"urlset", "sitemapindex"}
_SITEMAP_ENTRY_BY_ROOT = {
    "urlset": "url",
    "sitemapindex": "sitemap",
}
_SITEMAP_FIELDS_BY_ENTRY = {
    "url": {"loc", "lastmod", "changefreq", "priority"},
    "sitemap": {"loc", "lastmod"},
}
_SITEMAP_CORE_NAMES = {
    "urlset",
    "sitemapindex",
    "url",
    "sitemap",
    "loc",
    "lastmod",
    "changefreq",
    "priority",
}


def _xml_qname(element) -> Tuple[str, str]:
    """XML element tag를 ``(namespace, localname)``으로 안전하게 분리."""
    tag = getattr(element, "tag", None)
    if not isinstance(tag, str):
        return "", ""
    qname = etree.QName(tag)
    return qname.namespace or "", qname.localname


def _sitemap_error(out: Dict, code: str, detail: str = "") -> Dict:
    """파서 오류를 안정적인 코드로 반환한다."""
    out["error"] = f"{code}: {detail}" if detail else code
    return out


def parse_sitemap(content: bytes) -> Dict:
    """sitemap XML 1개를 파싱. urlset 또는 sitemapindex.

    반환: {valid_xml, is_index, document_type, namespace,
           urls:[{loc,lastmod}], child_sitemaps:[str], error}

    XML 복구 모드를 쓰지 않고 sitemap protocol QName을 직접 확인한다.
    공식 namespace와 기존 무-namespace 문서만 허용한다. image/news/xhtml 같은
    확장 namespace는 무시하되, core 태그를 다른 namespace로 위장하거나
    url/sitemap 바로 아래의 필수 loc가 없으면 문서 전체를 무효로 처리한다.
    """
    out: Dict = {
        "valid_xml": False,
        "is_index": False,
        "document_type": None,
        "namespace": None,
        "urls": [],
        "child_sitemaps": [],
        "error": None,
    }
    if not content:
        return _sitemap_error(out, "empty_content")
    try:
        parser = etree.XMLParser(
            recover=False,
            resolve_entities=False,
            no_network=True,
            load_dtd=False,
            huge_tree=False,
        )
        root = etree.fromstring(content, parser=parser)
        if root is None:
            return _sitemap_error(out, "parse_returned_none")

        namespace, root_name = _xml_qname(root)
        out["namespace"] = namespace
        if root_name not in _SITEMAP_ROOTS:
            return _sitemap_error(out, "unsupported_root", root_name or "(empty)")
        if namespace not in _ALLOWED_SITEMAP_NAMESPACES:
            return _sitemap_error(
                out,
                "unsupported_namespace",
                namespace or "(empty)",
            )

        expected_entry = _SITEMAP_ENTRY_BY_ROOT[root_name]
        entries = []
        for child in root:
            child_namespace, child_name = _xml_qname(child)
            if not child_name:
                continue
            if child_namespace == namespace:
                if child_name != expected_entry:
                    return _sitemap_error(
                        out,
                        "unexpected_core_element",
                        child_name,
                    )
                entries.append(child)
            elif child_name in _SITEMAP_CORE_NAMES:
                return _sitemap_error(
                    out,
                    "core_namespace_mismatch",
                    child_name,
                )
            # 외부 namespace의 image/news/xhtml 확장은 core 이름과 충돌하지
            # 않는 한 진단 대상이 아니므로 무시한다.

        parsed_urls: List[Dict[str, Optional[str]]] = []
        parsed_children: List[str] = []
        for entry in entries:
            loc_nodes = []
            lastmod_nodes = []
            for child in entry:
                child_namespace, child_name = _xml_qname(child)
                if not child_name:
                    continue
                if child_namespace == namespace:
                    if child_name not in _SITEMAP_FIELDS_BY_ENTRY[expected_entry]:
                        return _sitemap_error(
                            out,
                            "unexpected_core_element",
                            f"{expected_entry}/{child_name}",
                        )
                elif child_name in _SITEMAP_CORE_NAMES:
                    return _sitemap_error(
                        out,
                        "core_namespace_mismatch",
                        f"{expected_entry}/{child_name}",
                    )
                if child_namespace == namespace and child_name == "loc":
                    loc_nodes.append(child)
                elif child_namespace == namespace and child_name == "lastmod":
                    lastmod_nodes.append(child)

            if len(loc_nodes) != 1:
                return _sitemap_error(
                    out,
                    "invalid_loc_count",
                    f"{expected_entry} has {len(loc_nodes)}",
                )
            loc_node = loc_nodes[0]
            if len(loc_node):
                return _sitemap_error(
                    out,
                    "invalid_loc_structure",
                    expected_entry,
                )
            loc = (loc_node.text or "").strip()
            if not loc:
                return _sitemap_error(out, "empty_loc", expected_entry)
            if len(lastmod_nodes) > 1:
                return _sitemap_error(
                    out,
                    "invalid_lastmod_count",
                    f"{expected_entry} has {len(lastmod_nodes)}",
                )
            lastmod = (
                (lastmod_nodes[0].text or "").strip() or None
                if lastmod_nodes
                else None
            )
            if root_name == "sitemapindex":
                parsed_children.append(loc)
            else:
                parsed_urls.append({"loc": loc, "lastmod": lastmod})

        out["valid_xml"] = True
        out["is_index"] = root_name == "sitemapindex"
        out["document_type"] = root_name
        out["urls"] = parsed_urls
        out["child_sitemaps"] = parsed_children
    except Exception as e:
        _sitemap_error(out, "xml_parse_error", f"{type(e).__name__}: {e}")
    return out


# ── llms.txt (줄 단위) ───────────────────────────────────────────────


def parse_llms_txt(text: str) -> Dict:
    """llms.txt 구조 요약 — heading/링크/줄 수."""
    headings = 0
    links = 0
    lines = (text or "").splitlines()
    for raw in lines:
        line = raw.strip()
        if line.startswith("#"):
            headings += 1
        # 마크다운 링크 [..](..) 또는 raw URL
        if "](http" in line or line.startswith("http://") or line.startswith("https://"):
            links += 1
    return {"line_count": len(lines), "headings": headings, "links": links}


# ── <head> 메타 (DOM 노드 조회) ──────────────────────────────────────


def parse_head(tree) -> Dict:
    """lxml HTML 트리에서 head 메타 신호를 노드 단위로 추출."""
    out: Dict = {
        "title": None,
        "title_len": 0,
        "meta_description": None,
        "meta_description_len": 0,
        "canonical": None,
        "robots_meta": None,
        "viewport": None,
        "charset": None,
        "html_lang": None,
        "og": {},
        "twitter": {},
        "hreflang": [],
        "h1_count": 0,
        "h1_texts": [],
    }
    if tree is None:
        return out

    # html lang
    try:
        root = tree.getroottree().getroot()
        out["html_lang"] = root.get("lang")
    except Exception:
        pass

    title_nodes = tree.xpath("//head//title | //title")
    if title_nodes and title_nodes[0].text:
        out["title"] = title_nodes[0].text.strip()
        out["title_len"] = len(out["title"])

    for m in tree.xpath("//meta"):
        name = (m.get("name") or "").strip().lower()
        prop = (m.get("property") or "").strip().lower()
        content = (m.get("content") or "").strip()
        if name == "description":
            out["meta_description"] = content
            out["meta_description_len"] = len(content)
        elif name == "robots":
            out["robots_meta"] = content.lower()
        elif name == "viewport":
            out["viewport"] = content
        elif name == "twitter:card" or name.startswith("twitter:"):
            out["twitter"][name] = content
        elif prop.startswith("og:"):
            out["og"][prop] = content
        if m.get("charset"):
            out["charset"] = m.get("charset")

    canon = tree.xpath("//link[@rel='canonical']/@href")
    if canon:
        out["canonical"] = canon[0].strip()

    for ln in tree.xpath("//link[@rel='alternate'][@hreflang]"):
        out["hreflang"].append(
            {"lang": (ln.get("hreflang") or "").strip(), "href": (ln.get("href") or "").strip()}
        )

    h1s = tree.xpath("//h1")
    out["h1_count"] = len(h1s)
    out["h1_texts"] = [(" ".join(h.itertext())).strip()[:200] for h in h1s[:5]]

    return out


# ── 본문 가시 텍스트 (CSR 바일아웃 감지) ─────────────────────────────

_INVISIBLE_TAGS = {"script", "style", "noscript", "template", "svg", "head"}


def visible_text_stats(tree) -> Dict:
    """JS 없이 받은 HTML의 가시 텍스트량을 노드 단위로 측정.

    SSR 프레임워크에서도 특정 훅/API가 페이지를 통째로 클라이언트 렌더로
    떨어뜨릴 수 있다(CSR 바일아웃). 본문 글자 수가 비정상적으로 적으면
    크롤러 눈에는 빈 페이지다. script/style/noscript/template/svg 는 제외.
    """
    out = {"chars": 0, "words": 0, "sample": None}
    if tree is None:
        return out
    try:
        import copy

        body_nodes = tree.xpath("//body")
        root = copy.deepcopy(body_nodes[0] if body_nodes else tree)
        etree.strip_elements(
            root, *sorted(_INVISIBLE_TAGS), etree.Comment, with_tail=False
        )
        text = " ".join(t.strip() for t in root.itertext() if t and t.strip())
        out["chars"] = len(text)
        out["words"] = len(text.split())
        out["sample"] = text[:200] if text else None
    except Exception:
        pass
    return out


# ── JSON-LD (실제 json.loads) ────────────────────────────────────────


def parse_jsonld(tree) -> List[Dict]:
    """모든 ld+json 블록을 실제 파싱. 블록별 valid/types/organizations/error 반환."""
    blocks: List[Dict] = []
    if tree is None:
        return blocks
    for script in tree.xpath("//script[@type='application/ld+json']"):
        raw = (script.text or "").strip()
        if not raw:
            blocks.append(
                {"valid": False, "types": [], "organizations": [], "error": "empty block"}
            )
            continue
        try:
            data = json.loads(raw)
            blocks.append(
                {
                    "valid": True,
                    "types": _jsonld_types(data),
                    "organizations": _jsonld_organizations(data),
                    "error": None,
                }
            )
        except Exception as e:
            blocks.append(
                {
                    "valid": False,
                    "types": [],
                    "organizations": [],
                    "error": f"{type(e).__name__}: {e}",
                }
            )
    return blocks


def _jsonld_organizations(data) -> List[Dict]:
    """Organization 노드의 @id/name 을 평탄화 추출.

    같은 엔티티를 페이지마다 다른 @id(또는 @id 없이) 재선언하면 검색엔진
    안에서 엔티티가 분열된다 — @id 일관성 진단(jsonld_org_identity)의 입력.
    """
    orgs: List[Dict] = []

    def walk(node):
        if isinstance(node, dict):
            t = node.get("@type")
            types = [t] if isinstance(t, str) else (t if isinstance(t, list) else [])
            if any(isinstance(x, str) and x == "Organization" for x in types):
                node_id = node.get("@id")
                name = node.get("name")
                orgs.append(
                    {
                        "id": node_id if isinstance(node_id, str) else None,
                        "name": name if isinstance(name, str) else None,
                    }
                )
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for child in node:
                walk(child)

    walk(data)
    return orgs


def _jsonld_types(data) -> List[str]:
    """@type 들을 평탄화 추출 (@graph, 배열, 단일 객체 모두)."""
    types: List[str] = []

    def walk(node):
        if isinstance(node, dict):
            t = node.get("@type")
            if isinstance(t, str):
                types.append(t)
            elif isinstance(t, list):
                types.extend([x for x in t if isinstance(x, str)])
            if "@graph" in node and isinstance(node["@graph"], list):
                for child in node["@graph"]:
                    walk(child)
        elif isinstance(node, list):
            for child in node:
                walk(child)

    walk(data)
    return sorted(set(types))


# ── 이미지 alt (DOM 노드 순회) ───────────────────────────────────────


def audit_images(tree, sample_limit: int = 10) -> Dict:
    out = {"total": 0, "with_alt": 0, "empty_alt": 0, "missing_sample": []}
    if tree is None:
        return out
    for img in tree.xpath("//img"):
        out["total"] += 1
        alt = img.get("alt")
        if alt is None:
            if len(out["missing_sample"]) < sample_limit:
                src = img.get("src") or img.get("data-src") or ""
                out["missing_sample"].append(src.strip()[:200])
        elif alt.strip() == "":
            out["empty_alt"] += 1
        else:
            out["with_alt"] += 1
    return out


# ── 링크 추출 / mixed content (DOM) ──────────────────────────────────


def extract_links(tree, base_url: str) -> List[Dict]:
    """<a href> 들을 절대 URL 로. {href, text} 리스트."""
    links: List[Dict] = []
    if tree is None:
        return links
    for a in tree.xpath("//a[@href]"):
        href = (a.get("href") or "").strip()
        if not href or href.startswith(("#", "javascript:", "mailto:", "tel:")):
            continue
        try:
            absu = urljoin(base_url, href)
        except Exception:
            continue
        text = (" ".join(a.itertext())).strip()[:120]
        links.append({"href": absu, "text": text})
    return links


def find_mixed_content(tree, page_url: str) -> List[str]:
    """https 페이지에서 http:// 서브리소스(src/href) 를 노드 단위로 스캔."""
    if tree is None:
        return []
    if not page_url.lower().startswith("https://"):
        return []
    insecure: List[str] = []
    for node in tree.xpath("//*[@src] | //link[@href]"):
        attr = "src" if node.get("src") else "href"
        val = (node.get(attr) or "").strip()
        if val.startswith("http://"):
            insecure.append(val[:200])
    return insecure[:20]
