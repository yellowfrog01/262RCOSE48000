"""결정적 메트릭 — 수치만 계산한다(해석은 blog-audit-agent).

빈도/길이/키워드커버리지/중복/H1/meta/내부링크 그래프. 순수 stdlib
(통계는 statistics, 중복은 hashlib+difflib).
"""

from __future__ import annotations

import difflib
import hashlib
import statistics
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Dict, List, Optional

from tech_audit._config import get

DUP_THRESHOLD = float(get("BLOG_DUP_THRESHOLD", 0.85))


# ── 날짜 파싱(관용적) ─────────────────────────────────────────────────


def parse_date(s: Optional[str]) -> Optional[datetime]:
    if not s:
        return None
    s = s.strip()
    # 1) RFC822 (RSS pubDate: "Wed, 02 Oct 2024 13:00:00 +0900")
    try:
        dt = parsedate_to_datetime(s)
        if dt:
            return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except Exception:
        pass
    # 2) ISO8601 (Atom/WP: "2024-10-02T13:00:00")
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except Exception:
        pass
    # 3) 날짜만 "2024-10-02"
    for fmt in ("%Y-%m-%d", "%Y.%m.%d", "%Y/%m/%d"):
        try:
            return datetime.strptime(s[:10], fmt).replace(tzinfo=timezone.utc)
        except Exception:
            continue
    return None


def frequency(posts: List[Dict], now: Optional[datetime] = None) -> Dict:
    """published_at 시계열 → posts/week, median gap, last-post-age."""
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    else:
        now = now.astimezone(timezone.utc)
    dates = sorted([d for d in (parse_date(p.get("published_at")) for p in posts) if d])
    out = {
        "dated_posts": len(dates),
        "posts_per_week": None,
        "median_gap_days": None,
        "last_post_age_days": None,
        "first_post": dates[0].date().isoformat() if dates else None,
        "last_post": dates[-1].date().isoformat() if dates else None,
    }
    if len(dates) >= 2:
        span_days = (dates[-1] - dates[0]).days or 1
        out["posts_per_week"] = round(len(dates) / span_days * 7, 2)
        gaps = [(dates[i + 1] - dates[i]).days for i in range(len(dates) - 1)]
        out["median_gap_days"] = round(statistics.median(gaps), 1)
    if dates:
        out["last_post_age_days"] = (now - dates[-1]).days
    return out


def length_stats(posts: List[Dict]) -> Dict:
    counts = [p.get("char_count", 0) for p in posts if p.get("char_count")]
    if not counts:
        return {"avg_chars": None, "median_chars": None, "min": None, "max": None, "n": 0}
    return {
        "avg_chars": round(statistics.mean(counts)),
        "median_chars": round(statistics.median(counts)),
        "min": min(counts),
        "max": max(counts),
        "n": len(counts),
    }


def keyword_coverage(posts: List[Dict], terms: List[Dict]) -> List[Dict]:
    """terms=[{term,type}] 각각이 등장하는 글 수(글 단위 containment, concat 거대매칭 아님)."""
    texts = [(p.get("text") or "").lower() for p in posts]
    total = len(texts) or 1
    out: List[Dict] = []
    seen = set()
    for t in terms:
        term = (t.get("term") or "").strip().lower()
        if not term or term in seen:
            continue
        seen.add(term)
        hit = sum(1 for txt in texts if term in txt)
        out.append(
            {
                "term": t.get("term"),
                "type": t.get("type", ""),
                "posts_hit": hit,
                "coverage_pct": round(hit / total * 100, 1),
            }
        )
    return out


def _normalize_text(s: str) -> str:
    return " ".join((s or "").split()).lower()


def duplicates(posts: List[Dict], threshold: float = DUP_THRESHOLD) -> Dict:
    """완전중복(SHA-256) + near-dup(difflib ratio) 페어."""
    norm = sorted(
        [(_normalize_text(p.get("text", "")), p.get("url", "")) for p in posts],
        key=lambda item: (item[1], item[0]),
    )
    norm = [(t, u) for t, u in norm if t]

    # 완전중복
    hashes: Dict[str, List[str]] = {}
    for t, u in norm:
        h = hashlib.sha256(t.encode("utf-8")).hexdigest()
        hashes.setdefault(h, []).append(u)
    exact_groups = sorted(
        [sorted(urls) for urls in hashes.values() if len(urls) > 1],
        key=lambda urls: tuple(urls),
    )

    # near-dup (O(n^2), n<=30 안전)
    near: List[Dict] = []
    for i in range(len(norm)):
        for j in range(i + 1, len(norm)):
            ratio = difflib.SequenceMatcher(None, norm[i][0], norm[j][0]).ratio()
            if ratio >= threshold:
                near.append({"a": norm[i][1], "b": norm[j][1], "similarity": round(ratio, 3)})
    near.sort(key=lambda row: (row["a"], row["b"], row["similarity"]))
    return {"exact_groups": exact_groups, "near_dup_pairs": near, "threshold": threshold}


def h1_pattern(posts: List[Dict]) -> Dict:
    zero = single = multi = match = 0
    for p in posts:
        c = p.get("h1_count", 0)
        if c == 0:
            zero += 1
        elif c == 1:
            single += 1
        else:
            multi += 1
        h1s = p.get("h1") or []
        title = (p.get("title") or "").strip()
        if h1s and title and h1s[0].strip()[:50] == title[:50]:
            match += 1
    return {"zero_h1": zero, "single_h1": single, "multi_h1": multi, "h1_matches_title": match}


def content_depth(posts: List[Dict], min_h2: int = 3) -> Dict:
    """H2 소제목 3개 미만인 글 비율 — 소제목 없는 긴 텍스트는 AI가 구간별로 인용하기 어렵다."""
    below = sum(1 for p in posts if p.get("h2_count", 0) < min_h2)
    total = len(posts)
    ratio = round(below / total * 100, 1) if total else None
    return {
        "below_min_h2": below,
        "at_or_above_min_h2": total - below,
        "below_min_h2_pct": ratio,
        "min_h2": min_h2,
    }


def meta_status(posts: List[Dict]) -> List[Dict]:
    out = []
    for p in posts:
        out.append(
            {
                "url": p.get("url"),
                "title_len": len((p.get("title") or "")),
                "meta_desc_present": bool(p.get("meta_description")),
            }
        )
    return out


def internal_link_graph(posts: List[Dict]) -> Dict:
    """글 간 내부 링크 → 인접리스트 + in/out degree + orphan."""
    urls = sorted({p.get("url", "").rstrip("/") for p in posts if p.get("url")})
    edge_set = set()
    indeg = {u: 0 for u in urls}
    outdeg = {u: 0 for u in urls}
    for p in sorted(posts, key=lambda row: (row.get("url") or "").rstrip("/")):
        src = (p.get("url") or "").rstrip("/")
        if not src:
            continue
        for dst in sorted(set(p.get("internal_links", []))):
            dst = dst.rstrip("/")
            if dst in urls and dst != src:
                edge_set.add((src, dst))
    edges = [list(edge) for edge in sorted(edge_set)]
    for src, dst in edges:
        outdeg[src] += 1
        indeg[dst] += 1
    orphans = sorted(u for u in urls if indeg.get(u, 0) == 0)
    return {
        "nodes": urls,
        "edges": edges,
        "degree": {u: {"in": indeg.get(u, 0), "out": outdeg.get(u, 0)} for u in urls},
        "orphans": orphans,
    }
