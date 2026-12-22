"""본문 추출 — trafilatura 우선, lxml 텍스트밀도 폴백.

글 1개의 HTML(또는 크롤 단계에서 받은 content_html)에서 본문 텍스트·제목·H1·
메타·내부링크를 뽑는다. trafilatura 가 없거나 빈 결과면 lxml 폴백.
"""

from __future__ import annotations

from typing import Dict, List, Optional

from tech_audit import parsers as P
from tech_audit.fetch import host_of, same_host

EXTRACTOR_PROTOCOL_VERSION = "blog-extractor-v2"

try:
    import trafilatura  # type: ignore

    _HAS_TRAFILATURA = True
except Exception:  # pragma: no cover
    _HAS_TRAFILATURA = False


def extract_post(html, url: str, content_html: Optional[str] = None) -> Dict:
    """글 HTML → 구조화 dict.

    반환: {url, title, h1, published_at, char_count, text, meta_description, internal_links}
    """
    tree = P.html_tree(content_html or html)
    head = P.parse_head(tree) if tree is not None else {}
    title = head.get("title")
    h1 = head.get("h1_texts", [])
    meta_desc = head.get("meta_description")

    text = ""
    extractor_used = "none"
    # 1) trafilatura
    if _HAS_TRAFILATURA and (html or content_html):
        try:
            src = content_html or html
            if isinstance(src, (bytes, bytearray)):
                src = src.decode("utf-8", "ignore")
            extracted = trafilatura.extract(src, include_comments=False, favor_recall=True)
            if extracted:
                text = extracted.strip()
                extractor_used = "trafilatura"
        except Exception:
            text = ""

    # 2) lxml 텍스트밀도 폴백
    if not text and tree is not None:
        text = _lxml_text(tree)
        if text:
            extractor_used = "lxml"

    internal_links: List[str] = []
    if tree is not None and url:
        for link in P.extract_links(tree, url):
            if same_host(link["href"], url):
                internal_links.append(link["href"])

    h2_count = len(tree.xpath("//h2")) if tree is not None else 0

    return {
        "url": url,
        "title": title,
        "h1": h1,
        "h1_count": head.get("h1_count", 0),
        "h2_count": h2_count,
        "char_count": len(text),
        "text": text,
        "meta_description": meta_desc,
        "internal_links": sorted(set(internal_links)),
        "extractor": extractor_used,
    }


def extractor_provenance() -> Dict:
    """실행 환경에서 적용되는 추출기 체인을 기록한다."""
    return {
        "protocol_version": EXTRACTOR_PROTOCOL_VERSION,
        "strategy": "trafilatura_then_lxml",
        "trafilatura_available": _HAS_TRAFILATURA,
    }


def _lxml_text(tree) -> str:
    """본문 후보 컨테이너의 텍스트를 추출(nav/script/style/footer 제거)."""
    try:
        # 노이즈 노드 제거
        for bad in tree.xpath("//script | //style | //nav | //header | //footer | //aside | //form"):
            bad.getparent().remove(bad) if bad.getparent() is not None else None
    except Exception:
        pass
    # article/main 우선, 없으면 body
    candidates = tree.xpath("//article") or tree.xpath("//main") or tree.xpath("//body")
    best = ""
    for c in candidates:
        t = " ".join(c.itertext())
        t = " ".join(t.split())
        if len(t) > len(best):
            best = t
    return best
