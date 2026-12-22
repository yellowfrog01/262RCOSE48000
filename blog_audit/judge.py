"""Deterministic Blog Audit verdicts and Markdown report generation."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import tempfile
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional


VERDICT_VERSION = "blog-verdict-v2"
MARKS = {"ok": "[OK]", "warning": "[WARN]", "problem": "[PROBLEM]", "error": "[ERROR]", "na": "[N/A]"}


@dataclass(frozen=True)
class Verdict:
    metric: str
    level: str
    evidence: str
    action: str = ""
    owner: str = "Blog Content 담당"


def _num(value: Any) -> Optional[float]:
    try:
        return float(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def _threshold(metric: str, value: Optional[float], ok_at: float, warn_at: float, *, lower_is_better: bool = False) -> Verdict:
    if value is None:
        return Verdict(metric, "error", "값 없음", "수집 범위와 날짜 파싱 확인")
    if lower_is_better:
        level = "ok" if value <= ok_at else ("warning" if value <= warn_at else "problem")
    else:
        level = "ok" if value >= ok_at else ("warning" if value >= warn_at else "problem")
    return Verdict(metric, level, str(round(value, 2)))


def _keyword_verdict(item: Dict[str, Any]) -> Verdict:
    kind = str(item.get("type") or "")
    term = str(item.get("term") or "")
    value = _num(item.get("coverage_pct"))
    if kind == "brand":
        verdict = _threshold(f"keyword.brand.{term}", value, 50, 20)
    elif kind == "category":
        verdict = _threshold(f"keyword.category.{term}", value, 30, 10)
    else:
        # Competitor mentions are context, not a quality target.
        return Verdict(f"keyword.{kind or 'other'}.{term}", "na", f"coverage={value}")
    return Verdict(verdict.metric, verdict.level, f"coverage={value}%", "핵심 주제를 자연스럽게 다루는 원문 콘텐츠 보강")


def _normalized_fetch_counts(
    blog: Dict[str, Any], posts_crawled: int
) -> tuple[int, int, int]:
    """Return conservative, internally consistent attempted/succeeded/failed."""
    attempted = max(0, int(_num(blog.get("posts_attempted")) or 0))
    crawled = max(0, posts_crawled)
    raw_failed = _num(blog.get("posts_failed"))
    reported_failed = (
        max(0, int(raw_failed))
        if raw_failed is not None
        else max(0, attempted - crawled)
    )
    reported_failed = min(attempted, reported_failed)
    succeeded = min(attempted, crawled, attempted - reported_failed)
    return attempted, succeeded, attempted - succeeded


def evaluate(data: Dict[str, Any]) -> List[Verdict]:
    blog = data.get("blog") or {}
    posts = int(_num(blog.get("posts_crawled")) or 0)
    if posts == 0:
        return [Verdict("posts_crawled", "error", "0", "크롤 전략과 블로그 URL 확인")]

    freq = data.get("frequency") or {}
    length = data.get("length") or {}
    verdicts: List[Verdict] = []
    attempted, succeeded, _failed = _normalized_fetch_counts(blog, posts)
    if attempted > 0:
        success_rate = max(0.0, min(100.0, succeeded / attempted * 100))
        level = "ok" if success_rate >= 95 else ("warning" if success_rate >= 80 else "problem")
        verdicts.append(
            Verdict(
                "post_fetch_success_rate",
                level,
                f"{succeeded}/{attempted} ({round(success_rate, 1)}%)",
                "접근 실패 글의 HTTP 상태·차단 정책 확인",
            )
        )
    v = _threshold("frequency.posts_per_week", _num(freq.get("posts_per_week")), 1.0, 0.5)
    verdicts.append(Verdict(v.metric, v.level, f"{v.evidence}/week", "정기 발행 캘린더 수립"))
    v = _threshold("frequency.last_post_age_days", _num(freq.get("last_post_age_days")), 30, 90, lower_is_better=True)
    verdicts.append(Verdict(v.metric, v.level, f"{v.evidence} days", "최근 콘텐츠 발행 재개"))
    v = _threshold("length.avg_chars", _num(length.get("avg_chars")), 1000, 500)
    verdicts.append(Verdict(v.metric, v.level, f"{v.evidence} chars", "근거와 사례를 포함한 본문 확장"))

    verdicts.extend(_keyword_verdict(item) for item in data.get("keyword_coverage") or [])

    duplicates = data.get("duplicates") or {}
    near = len(duplicates.get("near_dup_pairs") or [])
    exact = len(duplicates.get("exact_groups") or [])
    duplicate_level = "ok" if near == 0 and exact == 0 else ("warning" if exact == 0 and near <= 2 else "problem")
    verdicts.append(Verdict("duplicates", duplicate_level, f"near={near}, exact_groups={exact}", "중복 글 통합 및 고유 관점 보강"))

    h1 = data.get("h1_pattern") or {}
    zero, single, multi = (int(_num(h1.get(k)) or 0) for k in ("zero_h1", "single_h1", "multi_h1"))
    bad = zero + multi
    h1_level = "ok" if single > bad else ("warning" if bad <= max(1, posts / 2) else "problem")
    verdicts.append(Verdict("h1_pattern", h1_level, f"single={single}, zero={zero}, multi={multi}", "글마다 대표 H1 하나 유지"))

    depth = data.get("content_depth") or {}
    below_pct = _num(depth.get("below_min_h2_pct"))
    min_h2 = int(_num(depth.get("min_h2")) or 3)
    v = _threshold("content_depth.below_min_h2_pct", below_pct, 20, 50, lower_is_better=True)
    verdicts.append(
        Verdict(
            v.metric,
            v.level,
            f"{depth.get('below_min_h2', 0)}건 H2 {min_h2}개 미만 ({v.evidence}%)",
            "긴 글은 소제목(H2) 3개 이상으로 나눠 AI가 구간별로 인용하기 쉽게 구조화",
        )
    )

    meta = data.get("meta_status") or []
    meta_total = len(meta)
    meta_present = sum(1 for row in meta if row.get("meta_desc_present"))
    meta_ratio = (meta_present / meta_total * 100) if meta_total else None
    v = _threshold("meta_description_coverage", meta_ratio, 80, 50)
    verdicts.append(Verdict(v.metric, v.level, f"{meta_present}/{meta_total} ({v.evidence}%)", "글별 고유 meta description 작성"))

    graph = data.get("internal_link_graph") or {}
    nodes = len(graph.get("nodes") or [])
    orphans = len(graph.get("orphans") or [])
    orphan_ratio = (orphans / nodes * 100) if nodes else None
    v = _threshold("internal_link_orphan_rate", orphan_ratio, 25, 50, lower_is_better=True)
    verdicts.append(Verdict(v.metric, v.level, f"{orphans}/{nodes} ({v.evidence}%)", "관련 글 간 문맥형 내부링크 추가"))

    if posts <= 3:
        verdicts.append(Verdict("sample_size", "warning", f"posts={posts}", "표본 확대 후 재측정"))
    return verdicts


def _priority(verdict: Verdict) -> str:
    if verdict.level == "problem" and verdict.metric in {"frequency.last_post_age_days", "posts_crawled"}:
        return "P0"
    if verdict.level == "problem":
        return "P1"
    return "P2"


def render_markdown(data: Dict[str, Any], verdicts: Iterable[Verdict], input_hash: str) -> str:
    rows = list(verdicts)
    counts = Counter(v.level for v in rows)
    blog = data.get("blog") or {}
    posts = max(0, int(_num(blog.get("posts_crawled")) or 0))
    attempted, succeeded, failed = _normalized_fetch_counts(blog, posts)
    collection_counts = (
        f"시도 {attempted}개, 성공 {succeeded}개, 실패 {failed}개"
        if attempted > 0
        else (
            f"시도 ?개, 성공 {posts}개, "
            f"실패 {max(0, int(_num(blog.get('posts_failed')) or 0))}개"
        )
    )
    generated = str(data.get("generated_at") or "")[:10]
    lines = [
        f"# Blog Audit - {data.get('brand_name') or data.get('brand_slug') or ''} ({generated})",
        (
            f"- 블로그: {blog.get('url') or ''} "
            f"(platform: {blog.get('platform') or 'unknown'}, "
            f"전략: {blog.get('crawl_strategy') or 'unknown'}, "
            f"{collection_counts})"
        ),
        f"- 판정기: {VERDICT_VERSION} / input_sha256: `{input_hash}`",
        f"- 수집 메모: {blog.get('crawl_notes') or ''}",
        "",
        "## 요약",
        f"- OK {counts['ok']} / 경고 {counts['warning']} / 문제 {counts['problem']} / 측정실패 {counts['error']}",
        "",
        "## 우선순위 권장조치",
    ]
    actionable = [v for v in rows if v.level in {"problem", "warning"}]
    for priority in ("P0", "P1", "P2"):
        lines.append(f"### {priority}")
        selected = [v for v in actionable if _priority(v) == priority]
        if not selected:
            lines.append("- 없음")
        for v in selected:
            lines.append(f"- **{v.metric}** - 근거: `{v.evidence}` -> 권장: {v.action} -> 담당: {v.owner}")
    lines.extend(["", "## 항목별 상세"])
    for verdict in rows:
        lines.append(f"- {MARKS[verdict.level]} {verdict.metric} - {verdict.evidence}")

    platform = str(blog.get("platform") or "").lower()
    lines.extend(["", "## 하지 않은 것 / 한계", "- 정적 크롤 결과만 사용했으며 검색량과 키워드 난이도는 검증하지 않음"])
    if "naver" in platform:
        lines.append("- 네이버 블로그는 iframe/RSS 의존으로 길이와 중복 판정이 과소평가될 수 있음")
    if int(_num(blog.get("posts_crawled")) or 0) <= 3:
        lines.append("- 표본이 3개 이하이므로 판정을 보수적으로 해석해야 함")
    lines.extend(["- 새 글 작성이나 사이트 수정은 수행하지 않음", ""])
    return "\n".join(lines)


def _atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent), text=True)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def run(input_path: str, output_path: str = "") -> str:
    source = Path(input_path)
    raw = source.read_bytes()
    data = json.loads(raw.decode("utf-8"))
    target = Path(output_path) if output_path else source.with_suffix(".md")
    _atomic_write(target, render_markdown(data, evaluate(data), hashlib.sha256(raw).hexdigest()))
    print(f"Blog verdict saved: {target}")
    return str(target)


def main() -> None:
    parser = argparse.ArgumentParser(description="Deterministic Blog Audit verdict")
    parser.add_argument("--input", required=True, help="blog_audit_*.json")
    parser.add_argument("--output", default="", help="output Markdown path")
    args = parser.parse_args()
    run(args.input, args.output)


if __name__ == "__main__":
    main()
