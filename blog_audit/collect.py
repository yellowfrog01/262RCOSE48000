"""Blog Audit 수집기(결정적) — 오케스트레이터.

블로그를 크롤·추출·메트릭 계산해 raw JSON 을 brands/<slug>/blog_audit/ 에 떨군다.
blog_url 은 (1) --blog-url → (2) tech_audit blog_discovery → (3) brand_config.site.blog_url
순으로 해석한다. 판정(빈도 낮음/중복 문제 등)은 blog-audit-agent(.md) 가 한다.

실행:
  PYTHONPATH=. python3 -m blog_audit.collect --brand brands/<slug>/brand_config.json --blog-url https://blog.naver.com/<id>
  PYTHONPATH=. python3 -m blog_audit.collect --brand brands/<slug>/brand_config.json   # tech_audit 에서 자동
"""

from __future__ import annotations

import argparse
import glob
import hashlib
import importlib.metadata
import json
import os
import platform as runtime_platform
import sys
import tempfile
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional

from blog_audit import analyze, crawl, extract, platform as blog_platform
from tech_audit import _config as tech_config
from tech_audit import fetch as tech_fetch
from tech_audit import parsers as tech_parsers
from tech_audit._config import get, load_brand_config
from tech_audit.fetch import Fetcher

SCHEMA_VERSION = "1.0"
PROTOCOL_VERSION = "blog-audit-protocol-v2"
COLLECTOR_VERSION = "blog-collector-v2"
SNAPSHOT_SCHEMA_VERSION = "blog-source-snapshot-v1"
BLOG_MAX_POSTS = int(get("BLOG_MAX_POSTS", 30))


def _resolve_blog_url(brand_dir: str, brand_cfg: Dict, cli_blog_url: str) -> Optional[str]:
    if cli_blog_url:
        return cli_blog_url
    # tech_audit blog_discovery 최신
    files = sorted(glob.glob(os.path.join(brand_dir, "tech_audit", "tech_audit_*.json")))
    if files:
        try:
            with open(files[-1], "r", encoding="utf-8") as f:
                ta = json.load(f)
            targets = (ta.get("blog_discovery") or {}).get("blog_targets") or []
            if targets:
                return targets[0]["url"]
        except Exception:
            pass
    return (brand_cfg.get("site", {}) or {}).get("blog_url") or None


def _build_terms(brand_cfg: Dict) -> List[Dict]:
    terms: List[Dict] = []
    for kw in brand_cfg.get("brand_keywords", []) or []:
        terms.append({"term": kw, "type": "brand"})
    for comp in brand_cfg.get("competitors", []) or []:
        name = comp.get("name") if isinstance(comp, dict) else comp
        if name:
            terms.append({"term": name, "type": "competitor"})
    pc = brand_cfg.get("product_category")
    if pc:
        terms.append({"term": pc, "type": "category"})
    return terms


def _normalize_as_of(as_of: Optional[datetime]) -> datetime:
    value = as_of or datetime.now(timezone.utc)
    if value.tzinfo is None:
        raise ValueError("as_of must be timezone-aware")
    return value.astimezone(timezone.utc)


def _format_as_of(value: datetime) -> str:
    return value.isoformat(timespec="microseconds").replace("+00:00", "Z")


def _run_id(value: datetime) -> str:
    return value.strftime("%Y%m%dT%H%M%S.%fZ")


def _sha256_bytes(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def _sha256_file(path: str) -> str:
    with open(path, "rb") as handle:
        return _sha256_bytes(handle.read())


def _write_exclusive(path: Path, content: bytes) -> Dict:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("xb") as handle:
        handle.write(content)
    return {
        "path": path,
        "sha256": _sha256_bytes(content),
        "bytes": len(content),
    }


def _snapshot_identity(url: str) -> str:
    identity = crawl.stable_url_key(url) or (url or "").strip()
    return _sha256_bytes(identity.encode("utf-8"))


def _snapshot_source(
    snapshot_dir: Path,
    brand_dir: Path,
    raw_post: Dict,
    content,
    source_kind: str,
) -> Dict:
    """한 글의 원문과 피드/API 메타를 run-scoped 파일로 보존한다."""
    identity = _snapshot_identity(raw_post.get("url", ""))
    metadata = {
        "snapshot_schema_version": SNAPSHOT_SCHEMA_VERSION,
        "url": raw_post.get("url", ""),
        "title": raw_post.get("title"),
        "published_at": raw_post.get("published_at"),
        "summary": raw_post.get("summary"),
    }
    metadata_bytes = (
        json.dumps(metadata, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n"
    ).encode("utf-8")
    metadata_artifact = _write_exclusive(snapshot_dir / f"{identity}.metadata.json", metadata_bytes)

    result = {
        "url_sha256": identity,
        "content_sha256": None,
        "snapshot_relpath": None,
        "metadata_snapshot_path": Path(
            os.path.relpath(metadata_artifact["path"], brand_dir)
        ).as_posix(),
        "metadata_snapshot_sha256": metadata_artifact["sha256"],
    }
    if content is None:
        return result

    if isinstance(content, str):
        source_bytes = content.encode("utf-8")
    else:
        source_bytes = bytes(content)
    extension = "txt" if source_kind == "feed_summary" else "html"
    artifact = _write_exclusive(snapshot_dir / f"{identity}.{extension}", source_bytes)
    result.update(
        {
            "content_sha256": artifact["sha256"],
            "snapshot_relpath": Path(
                os.path.relpath(artifact["path"], brand_dir)
            ).as_posix(),
            # 기존 소비자가 직관적으로 찾을 수 있는 별칭. 두 값은 항상 동일하다.
            "snapshot_path": Path(os.path.relpath(artifact["path"], brand_dir)).as_posix(),
            "snapshot_sha256": artifact["sha256"],
            "snapshot_bytes": artifact["bytes"],
            "snapshot_kind": source_kind,
        }
    )
    return result


def _snapshot_access_response(
    snapshot_dir: Path,
    brand_dir: Path,
    url: str,
    result: Optional[Dict],
) -> Dict:
    """WP API 분석 원문과 별도로 canonical URL 응답 증거를 보존한다."""
    if not isinstance(result, dict):
        return {
            "access_snapshot_relpath": None,
            "access_snapshot_sha256": None,
            "access_snapshot_bytes": None,
        }
    content = result.get("content")
    if isinstance(content, str):
        body = content.encode("utf-8")
    elif isinstance(content, (bytes, bytearray)):
        body = bytes(content)
    else:
        body = None
    if body is None:
        return {
            "access_snapshot_relpath": None,
            "access_snapshot_sha256": None,
            "access_snapshot_bytes": None,
        }
    identity = _snapshot_identity(url)
    artifact = _write_exclusive(
        snapshot_dir / f"{identity}.access-response.html",
        body,
    )
    return {
        "access_snapshot_relpath": Path(
            os.path.relpath(artifact["path"], brand_dir)
        ).as_posix(),
        "access_snapshot_sha256": artifact["sha256"],
        "access_snapshot_bytes": artifact["bytes"],
    }


def _response_metadata(result: Dict) -> Dict:
    return {
        "method": result.get("method") or "GET",
        "requested_url": result.get("url"),
        "final_url": result.get("final_url"),
        "ok": bool(result.get("ok")),
        "status_code": result.get("status_code"),
        "fetched_at": result.get("fetched_at"),
        "attempt_count": result.get("attempt_count"),
        "elapsed_ms": result.get("elapsed_ms"),
        "content_length": result.get("content_length"),
        "encoding": result.get("encoding"),
        "redirect_chain": result.get("redirect_chain") or [],
        "error": result.get("error"),
    }


def _snapshot_crawl_sources(
    snapshot_dir: Path,
    brand_dir: Path,
    sources: List[Dict],
) -> List[Dict]:
    """보존하지 않으면 재현할 수 없는 index/feed/WP API 선택 근거 저장."""
    manifest: List[Dict] = []
    for index, source in enumerate(sources):
        stage = str(source.get("stage") or "source")
        url = str(source.get("url") or "")
        result = source.get("result") if isinstance(source.get("result"), dict) else {}
        content = result.get("content")
        if content is None and isinstance(result.get("text"), str):
            content = result["text"].encode(
                result.get("encoding") or "utf-8", errors="replace"
            )
        if isinstance(content, str):
            body = content.encode("utf-8")
        elif isinstance(content, (bytes, bytearray)):
            body = bytes(content)
        else:
            body = None

        extension = {
            "feed": "xml",
            "wp_rest_api": "json",
            "blog_index": "html",
        }.get(stage, "bin")
        url_hash = _snapshot_identity(url)
        relative = None
        content_sha256 = None
        if body is not None:
            artifact = _write_exclusive(
                snapshot_dir
                / f"source-{index:03d}-{stage}-{url_hash}.{extension}",
                body,
            )
            relative = Path(os.path.relpath(artifact["path"], brand_dir)).as_posix()
            content_sha256 = artifact["sha256"]
        manifest.append(
            {
                "stage": stage,
                "url": url,
                "url_sha256": url_hash,
                "content_sha256": content_sha256,
                "snapshot_relpath": relative,
                "fetch": _response_metadata(result),
            }
        )
    return manifest


def _post_fetch_failed(result: Dict) -> bool:
    if not result.get("ok"):
        return True
    try:
        status = int(result.get("status_code"))
    except (TypeError, ValueError):
        return True
    return status != 200


def _dependency_versions() -> Dict:
    versions = {"python": runtime_platform.python_version()}
    for distribution in ("requests", "lxml", "trafilatura"):
        try:
            versions[distribution] = importlib.metadata.version(distribution)
        except importlib.metadata.PackageNotFoundError:
            versions[distribution] = None
    return versions


def _collector_source_fingerprint() -> Dict:
    repo_root = Path(__file__).resolve().parents[1]
    paths = sorted(
        {
            Path(__file__).resolve(),
            Path(crawl.__file__).resolve(),
            Path(analyze.__file__).resolve(),
            Path(extract.__file__).resolve(),
            Path(blog_platform.__file__).resolve(),
            Path(tech_config.__file__).resolve(),
            Path(tech_fetch.__file__).resolve(),
            Path(tech_parsers.__file__).resolve(),
            repo_root / "blog_audit" / "requirements.txt",
            repo_root / "tech_audit" / "requirements.txt",
            repo_root / "requirements.txt",
            repo_root / "pipeline" / "config.py",
        },
        key=lambda path: path.as_posix(),
    )
    digest = hashlib.sha256()
    files: Dict[str, Optional[str]] = {}
    for path in paths:
        relative = (
            path.relative_to(repo_root).as_posix()
            if path.is_relative_to(repo_root)
            else path.as_posix()
        )
        value = _sha256_file(str(path)) if path.is_file() else None
        files[relative] = value
        digest.update(relative.encode("utf-8"))
        digest.update(b"\0")
        digest.update((value or "").encode("ascii"))
        digest.update(b"\0")
    return {"sha256": digest.hexdigest(), "files": files}


def run(
    brand_config_path: str,
    blog_url: str = "",
    max_posts: int = BLOG_MAX_POSTS,
    *,
    as_of: Optional[datetime] = None,
) -> Optional[str]:
    run_as_of = _normalize_as_of(as_of)
    run_id = _run_id(run_as_of)
    brand_dir = os.path.dirname(os.path.abspath(brand_config_path))
    brand_path = Path(brand_dir)
    brand_cfg = load_brand_config(brand_config_path)
    brand_name = brand_cfg.get("brand_name", "")
    brand_slug = os.path.basename(brand_dir)

    resolved = _resolve_blog_url(brand_dir, brand_cfg, blog_url)
    if not resolved:
        print(
            "✗ 블로그 URL 을 찾을 수 없습니다. --blog-url 로 지정하거나 "
            "Tech Audit(blog_discovery) 를 먼저 돌리세요.",
            file=sys.stderr,
        )
        return None

    print(f"● Blog Audit: {brand_name} ({brand_slug})")
    print(f"  블로그: {resolved}")

    fetcher = Fetcher()
    crawl_result = crawl.crawl(resolved, fetcher, max_posts)
    # 수집 전략 구현이 바뀌더라도 오케스트레이터 경계에서 마지막으로 계약을 강제한다.
    raw_posts = crawl.stabilize_posts(crawl_result["posts"], max_posts)
    print(f"  플랫폼: {crawl_result['platform']}  전략: {crawl_result['strategy']}  글 {len(raw_posts)}개")

    posts_dir = brand_path / "blog_audit" / "posts"
    posts_dir.mkdir(parents=True, exist_ok=True)
    snapshot_dir = posts_dir / run_id
    snapshot_dir.mkdir(exist_ok=False)
    crawl_sources = _snapshot_crawl_sources(
        snapshot_dir,
        brand_path,
        list(crawl_result.pop("_source_responses", []) or []),
    )

    extracted: List[Dict] = []
    errors: List[Dict] = [
        {
            "url": attempt.get("url"),
            "stage": attempt.get("stage") or "crawl_source",
            "message": attempt.get("error")
            or (
                f"HTTP {attempt.get('status_code')}"
                if attempt.get("status_code") is not None
                else str(attempt.get("outcome") or "crawl source failure")
            ),
            "outcome": attempt.get("outcome"),
        }
        for attempt in crawl_result.get("attempts", [])
        if attempt.get("outcome")
        in {"network_error", "http_error", "parse_error"}
    ]
    post_attempts: List[Dict] = []
    for rp in raw_posts:
        url = rp.get("url", "")
        content_html = rp.get("content_html")  # WP REST API 면 본문 동봉
        html = None
        source_content = content_html
        source_kind = "wp_content_html" if content_html else ""
        fetch_meta = None
        fetch_failed = False
        fetch_result = None
        # 모든 후보의 canonical URL 접근성을 한 번만 검증한다. WP REST API가
        # 본문을 동봉해도 실제 공개 URL이 4xx/5xx이면 품질 분석 성공으로 세지 않는다.
        if url:
            res = fetcher.get(url)
            fetch_result = res
            fetch_meta = _response_metadata(res)
            fetch_failed = _post_fetch_failed(res)
            if fetch_failed:
                if not content_html:
                    source_content = res.get("content")
                    source_kind = (
                        f"fetch_error_http_{res.get('status_code') or 'network'}"
                    )
                errors.append(
                    {
                        "url": url,
                        "stage": "post_fetch",
                        "message": res.get("error")
                        or f"HTTP {res.get('status_code') or 'unknown'}",
                        "status_code": res.get("status_code"),
                        "outcome": (
                            "network_error"
                            if not res.get("ok")
                            else "http_error"
                        ),
                    }
                )
            elif not content_html:
                source_content = res.get("content")
                html = res.get("content")
                source_kind = "fetched_html"

        if fetch_failed:
            snapshot = _snapshot_source(
                snapshot_dir,
                brand_path,
                rp,
                source_content,
                source_kind or "metadata_only",
            )
            access_snapshot = (
                _snapshot_access_response(
                    snapshot_dir,
                    brand_path,
                    url,
                    fetch_result,
                )
                if content_html
                else {}
            )
            post_attempts.append(
                {
                    "url": url,
                    "outcome": "measurement_error",
                    "analysis_source": source_kind or "metadata_only",
                    "url_access_outcome": "measurement_error",
                    "fetch": fetch_meta,
                    **snapshot,
                    **access_snapshot,
                }
            )
            # 오류 페이지의 title/meta/길이를 실제 콘텐츠 품질로 판정하지 않는다.
            continue

        post = extract.extract_post(html, url, content_html)
        # 피드에서 받은 메타로 보강(추출이 비었으면)
        post["published_at"] = rp.get("published_at") or post.get("published_at")
        if not post.get("title"):
            post["title"] = rp.get("title")
        if post["char_count"] == 0 and rp.get("summary"):
            post["text"] = rp["summary"]
            post["char_count"] = len(rp["summary"])
            post["extractor"] = "feed_summary"
            if source_content is None:
                source_content = rp["summary"]
                source_kind = "feed_summary"
        snapshot = _snapshot_source(
            snapshot_dir,
            brand_path,
            rp,
            source_content,
            source_kind or "metadata_only",
        )
        access_snapshot = (
            _snapshot_access_response(
                snapshot_dir,
                brand_path,
                url,
                fetch_result,
            )
            if content_html
            else {}
        )
        post_attempts.append(
            {
                "url": url,
                "outcome": "observed",
                "analysis_source": source_kind or "metadata_only",
                "url_access_outcome": "observed",
                "fetch": fetch_meta,
                **snapshot,
                **access_snapshot,
            }
        )
        post.update(snapshot)
        post.update(access_snapshot)
        post["fetch"] = fetch_meta
        post["extracted_text_sha256"] = _sha256_bytes(
            (post.get("text") or "").encode("utf-8")
        )
        extracted.append(post)

    # 메트릭 (text 는 raw JSON 에 싣지 않음 — 용량/PII)
    terms = _build_terms(brand_cfg)
    effective_config = {
        "max_posts": int(max_posts),
        "duplicate_threshold": analyze.DUP_THRESHOLD,
        "fetch": {
            "timeout_seconds": fetcher.timeout,
            "retries": fetcher.retries,
            "delay_seconds": fetcher.delay,
            "headers": dict(sorted(fetcher.session.headers.items())),
        },
    }
    config_bytes = json.dumps(
        effective_config, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")
    extractor_provenance = extract.extractor_provenance()
    extractor_provenance["observed"] = dict(
        sorted(Counter(p.get("extractor", "none") for p in extracted).items())
    )
    source_fingerprint = _collector_source_fingerprint()
    out = {
        "schema_version": SCHEMA_VERSION,
        "protocol_version": PROTOCOL_VERSION,
        "run_id": run_id,
        "as_of": _format_as_of(run_as_of),
        "brand_name": brand_name,
        "brand_slug": brand_slug,
        "generated_at": _format_as_of(run_as_of),
        "provenance": {
            "collector": {
                "name": "blog_audit.collect",
                "version": COLLECTOR_VERSION,
                "source_sha256": source_fingerprint["sha256"],
                "source": source_fingerprint,
            },
            "protocol": {
                "version": PROTOCOL_VERSION,
                "schema_version": SCHEMA_VERSION,
                "snapshot_schema_version": SNAPSHOT_SCHEMA_VERSION,
            },
            "config": {
                "effective": effective_config,
                "sha256": _sha256_bytes(config_bytes),
                "brand_config_sha256": _sha256_file(brand_config_path),
            },
            "dependencies": _dependency_versions(),
            "extractor": extractor_provenance,
        },
        "blog": {
            "url": resolved,
            "platform": crawl_result["platform"],
            "crawl_strategy": crawl_result["strategy"],
            "crawl_notes": crawl_result["crawl_notes"],
            "posts_attempted": len(raw_posts),
            "posts_crawled": len(extracted),
            "posts_failed": sum(
                row.get("outcome") == "measurement_error"
                for row in post_attempts
            ),
        },
        "crawl_attempts": crawl_result.get("attempts", []),
        "crawl_sources": crawl_sources,
        "post_attempts": post_attempts,
        "frequency": analyze.frequency(extracted, now=run_as_of),
        "length": analyze.length_stats(extracted),
        "keyword_coverage": analyze.keyword_coverage(extracted, terms),
        "duplicates": analyze.duplicates(extracted),
        "h1_pattern": analyze.h1_pattern(extracted),
        "content_depth": analyze.content_depth(extracted),
        "meta_status": analyze.meta_status(extracted),
        "internal_link_graph": analyze.internal_link_graph(extracted),
        "posts": [
            {
                "url": p["url"],
                "title": p.get("title"),
                "published_at": p.get("published_at"),
                "char_count": p.get("char_count"),
                "h1_count": p.get("h1_count"),
                "h2_count": p.get("h2_count"),
                "extractor": p.get("extractor"),
                "url_sha256": p.get("url_sha256"),
                "content_sha256": p.get("content_sha256"),
                "extracted_text_sha256": p.get("extracted_text_sha256"),
                "snapshot_relpath": p.get("snapshot_relpath"),
                "snapshot_path": p.get("snapshot_path"),
                "snapshot_sha256": p.get("snapshot_sha256"),
                "snapshot_bytes": p.get("snapshot_bytes"),
                "snapshot_kind": p.get("snapshot_kind"),
                "metadata_snapshot_path": p.get("metadata_snapshot_path"),
                "metadata_snapshot_sha256": p.get("metadata_snapshot_sha256"),
                "analysis_source": p.get("snapshot_kind"),
                "url_access_outcome": "observed",
                "access_snapshot_relpath": p.get("access_snapshot_relpath"),
                "access_snapshot_sha256": p.get("access_snapshot_sha256"),
                "access_snapshot_bytes": p.get("access_snapshot_bytes"),
                "fetch": p.get("fetch"),
            }
            for p in extracted
        ],
        "errors": errors,
        "notes": "static crawl; readability via trafilatura(있으면). verdict는 blog_audit.judge가 결정론적으로 판정.",
    }

    out_dir = os.path.join(brand_dir, "blog_audit")
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, f"blog_audit_{run_id}.json")
    fd, tmp_path = tempfile.mkstemp(prefix=".blog_audit.", dir=out_dir, text=True)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False, indent=2, sort_keys=True)
        os.replace(tmp_path, out_path)
    finally:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
    print(f"✓ raw JSON 저장: {out_path}")
    freq = out["frequency"]
    print(
        f"  빈도: {freq['posts_per_week']} posts/week, 최근글 {freq['last_post_age_days']}일 전  / 오류 {len(errors)}"
    )
    print(f"  다음: PYTHONPATH=. python3 -m blog_audit.judge --input {out_path}")
    return out_path


def main():
    ap = argparse.ArgumentParser(description="Blog Audit 수집기 (결정적)")
    ap.add_argument("--brand", required=True, help="brand_config.json 경로")
    ap.add_argument("--blog-url", default="", help="블로그 URL(없으면 tech_audit/brand_config 에서 해석)")
    ap.add_argument("--max-posts", type=int, default=BLOG_MAX_POSTS, help="크롤할 최근 글 상한")
    args = ap.parse_args()
    run(args.brand, args.blog_url, args.max_posts)


if __name__ == "__main__":
    main()
