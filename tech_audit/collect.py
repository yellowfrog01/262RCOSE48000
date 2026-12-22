"""Tech Audit 수집기(결정적) — 오케스트레이터.

intake JSON → brand_config → CLI 순으로 사이트 URL 을 해석하고, 호스트/페이지
체크를 돌려 raw JSON 을 brands/<slug>/tech_audit/ 에 떨군다. LLM 호출은 0 —
판정(OK/경고/문제)은 tech-audit-agent(.md) 가 이 raw JSON 을 읽어서 한다.

실행:
  PYTHONPATH=. python3 -m tech_audit.collect --brand brands/<slug>/brand_config.json
  PYTHONPATH=. python3 -m tech_audit.collect --brand ... --url https://site.com
  PYTHONPATH=. python3 -m tech_audit.collect --brand ... --dry-run
  PYTHONPATH=. python3 -m tech_audit.collect --brand ... --auto-blog
"""

from __future__ import annotations

import argparse
import glob
import hashlib
import importlib.metadata
import json
import os
import platform
import sys
import tempfile
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional
from urllib.parse import urljoin, urlsplit, urlunsplit

from tech_audit import checks, discovery, sampling
from tech_audit import parsers as P
from tech_audit._config import get, load_brand_config
from tech_audit.fetch import (
    DEFAULT_DELAY,
    DEFAULT_RETRIES,
    DEFAULT_TIMEOUT,
    DEFAULT_UA,
    FETCH_PROTOCOL_VERSION,
    Fetcher,
    join_root,
    normalize_root,
)

SCHEMA_VERSION = "1.0"
COLLECTOR_VERSION = "tech-collector-v2"
RAW_PROTOCOL_VERSION = "tech-audit-raw-v2"
SITEMAP_MAX_URLS = int(get("SITEMAP_MAX_URLS", 2000))
SITEMAP_MAX_DEPTH = int(get("SITEMAP_MAX_DEPTH", 2))
_RESPONSE_HEADERS = (
    "content-type",
    "content-language",
    "content-encoding",
    "etag",
    "last-modified",
    "cache-control",
    "vary",
    "x-robots-tag",
)
_SOURCE_MODULES = (
    "_config.py",
    "checks.py",
    "collect.py",
    "discovery.py",
    "fetch.py",
    "parsers.py",
    "sampling.py",
)


def _run_identity(now: Optional[datetime] = None) -> Dict[str, str]:
    """한 번 얻은 timezone-aware 시각에서 run_id/as_of를 함께 만든다."""
    instant = now or datetime.now(timezone.utc)
    if instant.tzinfo is None or instant.utcoffset() is None:
        raise ValueError("run timestamp must be timezone-aware")
    instant = instant.astimezone(timezone.utc)
    return {
        "run_id": instant.strftime("%Y%m%dT%H%M%S.%fZ"),
        "as_of": instant.isoformat(timespec="microseconds").replace("+00:00", "Z"),
    }


def _sha256_bytes(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def _file_sha256(path: str) -> Optional[str]:
    try:
        with open(path, "rb") as handle:
            return _sha256_bytes(handle.read())
    except OSError:
        return None


def _source_fingerprint() -> Dict[str, Any]:
    module_dir = os.path.dirname(os.path.abspath(__file__))
    files: Dict[str, str] = {}
    digest = hashlib.sha256()
    for name in sorted(_SOURCE_MODULES):
        value = _file_sha256(os.path.join(module_dir, name))
        if not value:
            continue
        files[name] = value
        digest.update(name.encode("utf-8"))
        digest.update(b"\0")
        digest.update(value.encode("ascii"))
        digest.update(b"\0")
    return {"sha256": digest.hexdigest(), "files": files}


def _dependency_fingerprint() -> Dict[str, Any]:
    versions: Dict[str, Optional[str]] = {}
    for package in ("requests", "lxml"):
        try:
            versions[package] = importlib.metadata.version(package)
        except importlib.metadata.PackageNotFoundError:
            versions[package] = None
    encoded = json.dumps(versions, sort_keys=True, separators=(",", ":")).encode(
        "utf-8"
    )
    return {"sha256": _sha256_bytes(encoded), "versions": versions}


def _input_fingerprints(
    brand_config_path: str, intake_path: Optional[str]
) -> Dict[str, Optional[str]]:
    return {
        "brand_config_sha256": _file_sha256(brand_config_path),
        "intake_sha256": _file_sha256(intake_path) if intake_path else None,
    }


def _response_metadata(result: Dict) -> Dict[str, Any]:
    """raw body/전체 헤더를 제외한 재현·디버깅용 응답 메타데이터."""
    headers = result.get("headers") or {}
    selected_headers = {
        key: headers[key] for key in _RESPONSE_HEADERS if headers.get(key) is not None
    }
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
        "response_headers": selected_headers,
        "error": result.get("error"),
    }


def _snapshot_response(
    tech_dir: str,
    run_id: str,
    requested_url: str,
    result: Dict,
) -> Dict[str, Optional[str]]:
    """응답 body를 실행별 불변 경로에 저장하고 주소/내용 해시를 반환."""
    content = result.get("content")
    if content is None:
        return {
            "url_sha256": _sha256_bytes(requested_url.encode("utf-8")),
            "content_sha256": None,
            "snapshot_relpath": None,
        }
    if isinstance(content, str):
        body = content.encode(result.get("encoding") or "utf-8", errors="replace")
    elif isinstance(content, (bytes, bytearray)):
        body = bytes(content)
    else:
        body = bytes(content)

    canonical = sampling.canonical_url(requested_url) or requested_url
    url_hash = _sha256_bytes(canonical.encode("utf-8"))
    content_hash = _sha256_bytes(body)
    relative = os.path.join("pages", run_id, f"{url_hash}.html")
    target = os.path.join(tech_dir, relative)
    # run_id 디렉터리는 run()에서 새로 만들며, 'xb'로 재사용/덮어쓰기를 금지한다.
    with open(target, "xb") as handle:
        handle.write(body)
    return {
        "url_sha256": url_hash,
        "content_sha256": content_hash,
        "snapshot_relpath": relative.replace(os.sep, "/"),
    }


def _snapshot_fetch_trace(
    tech_dir: str,
    run_id: str,
    trace: List[Dict],
) -> List[Dict[str, Any]]:
    """HTTP 관측 manifest와 가능한 응답 body snapshot을 보존한다.

    디렉터리/개별 파일 쓰기가 실패해도 관측 메타데이터 자체는 manifest에
    남기고, 각 항목의 ``snapshot_status``/``snapshot_error``로 불완전성을
    명시한다. 따라서 source evidence가 실제보다 완전하다고 과장되지 않는다.
    """
    source_dir = os.path.join(tech_dir, "pages", run_id, "sources")
    source_dir_error = None
    try:
        os.makedirs(source_dir, exist_ok=False)
    except Exception as exc:
        source_dir_error = f"{type(exc).__name__}: {exc}"

    manifest: List[Dict[str, Any]] = []
    for index, result in enumerate(trace):
        requested_url = str(result.get("url") or "")
        canonical = sampling.canonical_url(requested_url) or requested_url
        url_hash = _sha256_bytes(canonical.encode("utf-8"))
        content = result.get("content")
        if isinstance(content, str):
            body = content.encode(
                result.get("encoding") or "utf-8", errors="replace"
            )
        elif isinstance(content, (bytes, bytearray)):
            body = bytes(content)
        else:
            body = None

        content_type = str(
            (result.get("headers") or {}).get("content-type") or ""
        ).lower()
        path = urlsplit(requested_url).path.lower()
        if "json" in content_type or path.endswith(".json"):
            extension = "json"
        elif (
            "xml" in content_type
            or path.endswith(".xml")
            or "sitemap" in path
            or "feed" in path
        ):
            extension = "xml"
        elif "text/plain" in content_type or path.endswith(".txt"):
            extension = "txt"
        else:
            extension = "html"

        relative = None
        content_hash = None
        snapshot_error = None
        snapshot_status = "no_body"
        if body is not None:
            content_hash = _sha256_bytes(body)
            candidate_relative = os.path.join(
                "pages",
                run_id,
                "sources",
                f"{index:03d}-{url_hash}.{extension}",
            )
            target = os.path.join(tech_dir, candidate_relative)
            if source_dir_error:
                snapshot_status = "error"
                snapshot_error = source_dir_error
            else:
                try:
                    with open(target, "xb") as handle:
                        handle.write(body)
                    relative = candidate_relative
                    snapshot_status = "stored"
                except Exception as exc:
                    snapshot_status = "error"
                    snapshot_error = f"{type(exc).__name__}: {exc}"
        manifest.append(
            {
                "sequence": index,
                "url_sha256": url_hash,
                "content_sha256": content_hash,
                "snapshot_relpath": (
                    relative.replace(os.sep, "/") if relative else None
                ),
                "body_observed": body is not None,
                "snapshot_status": snapshot_status,
                "snapshot_error": snapshot_error,
                "fetch": _response_metadata(result),
            }
        )
    return manifest


# ── 입력 로더 ─────────────────────────────────────────────────────────


def _latest_intake(brand_dir: str) -> Optional[str]:
    files = sorted(glob.glob(os.path.join(brand_dir, "intake", "intake_*.json")))
    return files[-1] if files else None


def _intake_values(intake_path: str) -> Dict:
    """intake JSON 의 fields.{url,platform,channels}.value 추출(관용적)."""
    out = {"url": [], "platform": [], "channels": []}
    try:
        with open(intake_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        fields = data.get("fields", {})
        for k in out:
            v = (fields.get(k) or {}).get("value") or []
            out[k] = [str(x).strip() for x in v if str(x).strip()]
    except Exception:
        pass
    return out


def resolve_site_inputs(
    brand_dir: str,
    brand_cfg: Dict,
    cli_url: str = "",
    cli_platform: str = "",
    cli_crawl_mode: str = "",
    cli_max_pages: Optional[int] = None,
) -> Dict:
    """사이트 URL/플랫폼/채널/블로그를 우선순위대로 해석.

    1) intake JSON  2) brand_config["site"]  3) CLI
    """
    intake_path = _latest_intake(brand_dir)
    intake_vals = _intake_values(intake_path) if intake_path else {"url": [], "platform": [], "channels": []}
    site_cfg = brand_cfg.get("site", {}) or {}

    url, source = "", ""
    if intake_vals["url"]:
        url, source = intake_vals["url"][0], "intake_fields.url"
    elif site_cfg.get("url"):
        url, source = site_cfg["url"], "brand_config.site"
    elif cli_url:
        url, source = cli_url, "cli"

    platform = (
        (intake_vals["platform"][0] if intake_vals["platform"] else "")
        or site_cfg.get("platform", "")
        or cli_platform
        or "unknown"
    )

    channels = list(intake_vals["channels"])
    blog_url = site_cfg.get("blog_url", "")
    extra_urls = site_cfg.get("extra_urls", []) or []
    crawl_mode = (
        cli_crawl_mode
        or str(site_cfg.get("audit_mode") or site_cfg.get("crawl_mode") or "")
        or "representative"
    ).strip().lower()
    configured_max = site_cfg.get("audit_max_pages", site_cfg.get("max_pages"))
    max_pages = cli_max_pages if cli_max_pages is not None else configured_max
    if max_pages is not None:
        max_pages = int(max_pages)

    return {
        "site_url": url,
        "platform": platform,
        "url_source": source,
        "intake_file": intake_path,
        "channels": channels,
        "blog_url": blog_url,
        "extra_urls": extra_urls,
        "crawl_mode": crawl_mode,
        "max_pages": max_pages,
    }


# ── sitemap 수집 (재귀, 상한) ─────────────────────────────────────────


def collect_sitemap_urls(
    fetcher: Fetcher, sitemap_locs: List[str]
) -> Dict:
    """sitemap을 결정적 순서로 재귀 수집하고 실패 원인을 보존한다.

    404/410은 확인된 부재, 전송 오류·5xx·403은 측정 실패로 구분한다.
    sitemap과 그 내부 URL 순서를 모두 canonical sort한 뒤 상한을 적용한다.
    """
    seen_maps = set()
    all_urls: Dict[str, str] = {}
    attempts: List[Dict[str, Any]] = []
    present_documents = 0
    valid_documents = 0
    invalid_documents = 0
    top_level_is_index = False
    truncated = False

    def _request_url(value: str, base_url: str = "") -> str:
        raw = urljoin(base_url, (value or "").strip()) if base_url else (value or "").strip()
        if not raw:
            return ""
        try:
            parts = urlsplit(raw)
            if not parts.hostname:
                return ""
            return urlunsplit(
                (parts.scheme, parts.netloc, parts.path or "/", parts.query, "")
            )
        except Exception:
            return ""

    def _locations(values: List[str], base_url: str = "") -> List[str]:
        variants: Dict[str, List[str]] = {}
        for value in values:
            request_url = _request_url(value, base_url)
            canonical_key = sampling.canonical_url(request_url)
            if not request_url or not canonical_key:
                continue
            variants.setdefault(canonical_key, []).append(request_url)
        return [
            sorted(set(variants[key]))[0]
            for key in sorted(variants)
        ]

    def walk(loc: str, depth: int, parent: Optional[str] = None):
        nonlocal present_documents, valid_documents, invalid_documents
        nonlocal top_level_is_index, truncated
        request_loc = _request_url(loc, parent or "")
        canonical_key = sampling.canonical_url(request_loc)
        if not request_loc or not canonical_key or canonical_key in seen_maps:
            return
        if depth > SITEMAP_MAX_DEPTH:
            attempts.append(
                {
                    "url": request_loc,
                    "parent": parent,
                    "depth": depth,
                    "outcome": "depth_limit",
                    "valid_xml": None,
                    "is_index": None,
                    "discovered_url_count": 0,
                    "content_sha256": None,
                }
            )
            return
        if len(all_urls) >= SITEMAP_MAX_URLS:
            truncated = True
            return
        seen_maps.add(canonical_key)
        res = fetcher.get(request_loc)
        attempt = {
            "url": request_loc,
            "canonical_key": canonical_key,
            "parent": parent,
            "depth": depth,
            **_response_metadata(res),
            "outcome": "",
            "valid_xml": None,
            "is_index": None,
            "discovered_url_count": 0,
            "content_sha256": (
                _sha256_bytes(bytes(res["content"]))
                if isinstance(res.get("content"), (bytes, bytearray))
                else None
            ),
        }
        attempts.append(attempt)

        if not res.get("ok"):
            attempt["outcome"] = "network_error"
            return

        status_code = res.get("status_code")
        if status_code != 200:
            attempt["outcome"] = (
                "not_found" if status_code in (404, 410) else "http_error"
            )
            return

        present_documents += 1
        parsed = P.parse_sitemap(res.get("content") or b"")
        attempt["valid_xml"] = bool(parsed["valid_xml"])
        attempt["is_index"] = bool(parsed["is_index"])
        if depth == 0 and parsed["valid_xml"] and parsed["is_index"]:
            top_level_is_index = True
        if not parsed["valid_xml"]:
            invalid_documents += 1
            attempt["outcome"] = "invalid_xml"
            attempt["parse_error"] = parsed.get("error")
            return

        valid_documents += 1
        attempt["outcome"] = "valid_index" if parsed["is_index"] else "valid_urlset"
        page_variants: Dict[str, List[str]] = {}
        for item in parsed["urls"]:
            request_url = _request_url(item.get("loc") or "", request_loc)
            page_key = sampling.canonical_url(request_url)
            if not request_url or not page_key:
                continue
            page_variants.setdefault(page_key, []).append(request_url)
        page_urls = [
            (key, sorted(set(page_variants[key]))[0])
            for key in sorted(page_variants)
        ]
        attempt["discovered_url_count"] = len(page_urls)
        for page_key, page_url in page_urls:
            if len(all_urls) >= SITEMAP_MAX_URLS:
                truncated = True
                break
            all_urls.setdefault(page_key, page_url)

        child_maps = _locations(parsed["child_sitemaps"], request_loc)
        for child in child_maps:
            if len(all_urls) >= SITEMAP_MAX_URLS:
                truncated = True
                break
            walk(child, depth + 1, request_loc)

    for location in _locations(sitemap_locs):
        walk(location, 0)

    measurement_attempts = [
        attempt
        for attempt in attempts
        if attempt["outcome"] in {"network_error", "http_error"}
    ]
    if measurement_attempts and not present_documents:
        measurement_status = "error"
    elif measurement_attempts:
        measurement_status = "partial"
    elif present_documents:
        measurement_status = "observed"
    else:
        measurement_status = "not_present"

    child_measurement_errors = [
        attempt
        for attempt in measurement_attempts
        if int(attempt.get("depth") or 0) > 0
    ]
    child_confirmed_errors = [
        attempt
        for attempt in attempts
        if int(attempt.get("depth") or 0) > 0
        and attempt.get("outcome")
        in {"not_found", "invalid_xml", "depth_limit"}
    ]
    child_resolution_errors = [
        *child_measurement_errors,
        *child_confirmed_errors,
    ]
    if top_level_is_index and child_resolution_errors and not all_urls:
        index_resolution_status = "error"
    elif top_level_is_index and child_resolution_errors:
        index_resolution_status = "partial"
    elif top_level_is_index:
        index_resolution_status = "observed"
    else:
        index_resolution_status = "not_applicable"

    urls = [all_urls[key] for key in sorted(all_urls)[:SITEMAP_MAX_URLS]]
    meta = {
        "present": present_documents > 0,
        "valid_xml": present_documents > 0 and invalid_documents == 0,
        "is_index": top_level_is_index,
        "url_count": len(urls),
        "measurement_status": measurement_status,
        "index_resolution_status": index_resolution_status,
        "attempt_count": len(attempts),
        "measurement_error_count": len(measurement_attempts),
        "child_measurement_error_count": len(child_measurement_errors),
        "child_confirmed_error_count": len(child_confirmed_errors),
        "valid_document_count": valid_documents,
        "invalid_document_count": invalid_documents,
        "truncated": truncated,
        "limits": {
            "max_urls": SITEMAP_MAX_URLS,
            "max_depth": SITEMAP_MAX_DEPTH,
        },
        "attempts": attempts,
    }
    return {"urls": urls, "meta": meta}


# ── 메인 실행 ─────────────────────────────────────────────────────────


def run(
    brand_config_path: str,
    cli_url: str = "",
    cli_platform: str = "",
    dry_run: bool = False,
    auto_blog: bool = False,
    crawl_mode: str = "",
    max_pages: Optional[int] = None,
) -> Optional[str]:
    brand_dir = os.path.dirname(os.path.abspath(brand_config_path))
    brand_cfg = load_brand_config(brand_config_path)
    brand_name = brand_cfg.get("brand_name", "")
    brand_slug = os.path.basename(brand_dir)

    inputs = resolve_site_inputs(
        brand_dir,
        brand_cfg,
        cli_url,
        cli_platform,
        crawl_mode,
        max_pages,
    )
    if not inputs["site_url"]:
        print(
            "✗ 사이트 URL 을 찾을 수 없습니다. Intake 를 먼저 돌리거나 "
            "brand_config 에 site.url 을 넣거나 --url 로 직접 지정하세요.",
            file=sys.stderr,
        )
        return None

    identity = _run_identity()
    # Canonical URL은 중복 identity에만 사용한다. 실제 요청은 설정의
    # scheme/www/port 표현을 보존한 origin URL로 보낸다.
    root = normalize_root(inputs["site_url"]).rstrip("/") + "/"
    print(f"● Tech Audit: {brand_name} ({brand_slug})")
    print(f"  URL: {root}  [source: {inputs['url_source']}]  platform: {inputs['platform']}")

    fetcher = Fetcher()
    errors: List[Dict] = []

    # 1) 루트 fetch (보안/헤더 체크의 기반)
    root_res = fetcher.get(root)
    if root_res.get("error"):
        errors.append({"url": root, "stage": "root_fetch", "message": root_res["error"]})

    host_checks: List[Dict] = []
    host_checks.append(checks.check_https(root_res))
    host_checks.append(checks.check_http_redirect(fetcher, root))
    host_checks.extend(checks.check_security_headers(root_res))
    host_checks.append(checks.check_server_leak(root_res))
    host_checks.append(checks.check_cookie_flags(root_res))

    robots_check = checks.check_robots(fetcher, root)
    host_checks.append(robots_check)
    host_checks.extend(checks.derive_robots_subchecks(robots_check))
    host_checks.append(checks.derive_ai_crawler_check(robots_check))
    host_checks.append(checks.derive_ai_crawler_purpose_check(robots_check))
    host_checks.append(checks.check_llms_txt(fetcher, root))
    host_checks.append(checks.check_favicon(fetcher, root))
    host_checks.append(checks.check_soft_404(fetcher, root))

    # 2) sitemap 수집 (robots 에 적힌 것 우선, 없으면 기본 위치)
    robots_obs = robots_check.get("observed", {})
    sitemap_locs = list(robots_obs.get("sitemaps", []))
    if not sitemap_locs:
        sitemap_locs = [join_root(root, "sitemap.xml")]
    else:
        sitemap_locs = [
            request_url
            for loc in sitemap_locs
            if (request_url := sampling._request_url(loc, root))
        ]
    sm = collect_sitemap_urls(fetcher, sitemap_locs)
    sitemap_urls = sm["urls"]
    sitemap_meta = sm["meta"]
    for attempt in sitemap_meta.get("attempts", []):
        if attempt.get("outcome") not in {"network_error", "http_error"}:
            continue
        errors.append(
            {
                "url": attempt.get("url"),
                "stage": "sitemap_fetch",
                "message": attempt.get("error")
                or f"HTTP {attempt.get('status_code')}",
                "outcome": attempt.get("outcome"),
                "depth": attempt.get("depth"),
            }
        )

    host_checks.append(
        checks._chk(
            "sitemap_present",
            "crawlability",
            (
                "ok_observed"
                if sitemap_meta["present"]
                else (
                    "error"
                    if sitemap_meta["measurement_status"] == "error"
                    else "not_present"
                )
            ),
            {
                "present": sitemap_meta["present"],
                "url_count": sitemap_meta["url_count"],
                "locations": sitemap_locs,
                "measurement_status": sitemap_meta["measurement_status"],
                "attempt_count": sitemap_meta["attempt_count"],
                "measurement_error_count": sitemap_meta[
                    "measurement_error_count"
                ],
                "truncated": sitemap_meta["truncated"],
            },
            target_url=sitemap_locs[0] if sitemap_locs else None,
        )
    )
    host_checks.append(
        checks._chk(
            "sitemap_valid_xml",
            "crawlability",
            (
                "error"
                if sitemap_meta["measurement_status"] == "partial"
                else (
                    "ok_observed"
                    if sitemap_meta["valid_xml"]
                    else (
                        "error"
                        if sitemap_meta["present"]
                        or sitemap_meta["measurement_status"] == "error"
                        else "not_present"
                    )
                )
            ),
            {
                "valid_xml": (
                    None
                    if not sitemap_meta["present"]
                    and sitemap_meta["measurement_status"] == "error"
                    else sitemap_meta["valid_xml"]
                ),
                "is_index": sitemap_meta["is_index"],
                "measurement_status": sitemap_meta["measurement_status"],
                "valid_document_count": sitemap_meta["valid_document_count"],
                "invalid_document_count": sitemap_meta["invalid_document_count"],
            },
        )
    )
    host_checks.append(
        checks._chk(
            "sitemap_index_resolves",
            "crawlability",
            (
                "error"
                if sitemap_meta["is_index"]
                and sitemap_meta["child_measurement_error_count"] > 0
                else (
                    "ok_observed" if sitemap_meta["is_index"] else "not_present"
                )
            ),
            {
                "is_index": sitemap_meta["is_index"],
                "child_urls_found": len(sitemap_urls),
                "resolution_status": sitemap_meta["index_resolution_status"],
                "measurement_error_count": sitemap_meta[
                    "child_measurement_error_count"
                ],
                "confirmed_failure_count": sitemap_meta[
                    "child_confirmed_error_count"
                ],
            },
        )
    )

    # sitemap 단일 문서 규모 — 5만 URL/50MB 한도를 넘는 순간 문서 전체가
    # 조용히 무시되므로, 한도 접근을 미리 관찰한다(discovered_url_count 는
    # 수집 상한 적용 전의 문서별 전체 파싱 수).
    urlset_counts = [
        int(attempt.get("discovered_url_count") or 0)
        for attempt in sitemap_meta.get("attempts", [])
        if attempt.get("outcome") == "valid_urlset"
    ]
    max_doc_urls = max(urlset_counts, default=0)
    host_checks.append(
        checks._chk(
            "sitemap_size_limit",
            "crawlability",
            "ok_observed" if sitemap_meta["present"] else "not_present",
            {
                "present": sitemap_meta["present"],
                "urlset_document_count": len(urlset_counts),
                "max_urls_in_single_document": max_doc_urls,
                "protocol_limit": 50000,
                "approaching_limit": max_doc_urls >= 45000,
            },
        )
    )

    # 3) 실제 audit crawler 에 적용되는 robots 그룹/규칙을 선택한다.
    # 명시 그룹이 있으면 wildcard 그룹은 무시하고, 같은 agent의 그룹은 합친다.
    robots_sampling_policy = P.robots_policy_for_agent(
        {"groups": robots_obs.get("groups", [])},
        sampling.ROBOTS_SAMPLING_AGENT,
    )

    sample_plan = sampling.build_sample_plan(
        root,
        sitemap_urls,
        fetcher,
        inputs.get("extra_urls"),
        root_result=root_res,
        crawl_mode=inputs["crawl_mode"],
        max_pages=inputs["max_pages"],
        robots_policy=robots_sampling_policy,
    )
    sample = sample_plan["sample"]
    sample_coverage = {
        **sample_plan["coverage"],
        # 샘플/상세 점검 상한과 sitemap 발견 단계 상한은 서로 다른
        # 불완전성이다. full 모드라도 이 값이 true면 "발견된 전체" 자체가
        # 사이트의 전체 URL이라고 해석하면 안 된다.
        "sitemap_discovery_truncated": bool(sitemap_meta["truncated"]),
        "sitemap_discovery_max_urls": int(
            (sitemap_meta.get("limits") or {}).get(
                "max_urls", SITEMAP_MAX_URLS
            )
        ),
    }
    print(f"  샘플 페이지 {len(sample)}개: " + ", ".join(f"{s['page_type']}" for s in sample))

    # 4) 블로그 감지 (홈 트리 재사용)
    home_tree = P.html_tree(root_res.get("content"), root_res.get("text"))

    # sitemap 상세 페이지 커버리지 — 홈에서 링크되는 상세(PDP) 페이지가
    # 있는데 sitemap 에 PDP 가 0건이면 "목록 페이지만 넣는" 흔한 누락 신호다.
    sitemap_type_counts: Dict[str, int] = {}
    for u in sitemap_urls:
        page_type = sampling.classify_url(u)
        sitemap_type_counts[page_type] = sitemap_type_counts.get(page_type, 0) + 1
    home_links = P.extract_links(home_tree, root)
    linked_pdp = sorted(
        {
            link["href"]
            for link in home_links
            if sampling._same_site(link["href"], root)
            and sampling.classify_url(link["href"]) == "pdp"
        }
    )
    host_checks.append(
        checks._chk(
            "sitemap_detail_coverage",
            "crawlability",
            "ok_observed" if sitemap_meta["present"] else "not_present",
            {
                "sitemap_present": sitemap_meta["present"],
                "sitemap_url_type_counts": dict(sorted(sitemap_type_counts.items())),
                "sitemap_pdp_count": sitemap_type_counts.get("pdp", 0),
                "homepage_linked_pdp_count": len(linked_pdp),
                "homepage_linked_pdp_sample": linked_pdp[:10],
                "sitemap_discovery_truncated": bool(sitemap_meta["truncated"]),
            },
        )
    )

    blog_discovery = discovery.detect_blog(
        root,
        fetcher,
        sitemap_urls=sitemap_urls,
        intake_channels=inputs.get("channels"),
        config_blog_url=inputs.get("blog_url"),
        homepage_tree=home_tree,
    )

    if dry_run:
        print("  [dry-run] 페이지 체크/저장 생략.")
        print("  샘플 플랜:")
        for s in sample:
            print(f"    - [{s['page_type']}] {s['url']}")
        print(f"  blog_discovery: found={blog_discovery['found']} targets={len(blog_discovery['blog_targets'])}")
        return None

    # 5) 페이지별 체크
    out_dir = os.path.join(brand_dir, "tech_audit")
    pages_dir = os.path.join(out_dir, "pages")
    run_pages_dir = os.path.join(pages_dir, identity["run_id"])
    os.makedirs(pages_dir, exist_ok=True)
    # 실행 스냅샷은 절대 기존 run을 덮어쓰지 않는다.
    os.mkdir(run_pages_dir)
    sampled_pages: List[Dict] = []
    for s in sample:
        res = root_res if s["url"] == root else fetcher.get(s["url"])
        if res.get("error"):
            errors.append({"url": s["url"], "stage": "page_fetch", "message": res["error"]})
        pchecks = checks.page_checks(res, s["page_type"])
        snapshot = {
            "url_sha256": _sha256_bytes(s["url"].encode("utf-8")),
            "content_sha256": None,
            "snapshot_relpath": None,
        }
        snapshot_error = None
        try:
            snapshot = _snapshot_response(
                out_dir, identity["run_id"], s["url"], res
            )
        except Exception as exc:
            snapshot_error = f"{type(exc).__name__}: {exc}"
            errors.append(
                {
                    "url": s["url"],
                    "stage": "snapshot_write",
                    "message": snapshot_error,
                }
            )
        sampled_pages.append(
            {
                "url": res.get("final_url") or s["url"],
                "requested_url": s["url"],
                "page_type": s["page_type"],
                "source": s["source"],
                "selection_source": s.get("selection_source", s["source"]),
                "status_code": res.get("status_code"),
                "redirect_chain": res.get("redirect_chain"),
                "fetch": _response_metadata(res),
                **snapshot,
                "snapshot_error": snapshot_error,
                "checks": pchecks,
            }
        )

    # 사이트 전체 Organization @id 일관성 — 페이지마다 다른 @id(또는 @id 없이)
    # Organization 을 재선언하면 검색엔진 안에서 엔티티가 분열된다.
    # 전역 1회 선언(@id) + 참조가 정석.
    org_pages: List[Dict] = []
    for page in sampled_pages:
        for check in page.get("checks") or []:
            if check.get("id") != "jsonld_types":
                continue
            orgs = (check.get("observed") or {}).get("organizations") or []
            if orgs:
                org_pages.append(
                    {
                        "url": page.get("url"),
                        "ids": sorted({org.get("id") or "" for org in orgs}),
                        "names": sorted(
                            {org["name"] for org in orgs if org.get("name")}
                        ),
                    }
                )
    org_distinct_ids = sorted(
        {org_id for row in org_pages for org_id in row["ids"] if org_id}
    )
    org_pages_missing_id = [
        row["url"] for row in org_pages if not any(row["ids"])
    ]
    host_checks.append(
        checks._chk(
            "jsonld_org_identity",
            "page",
            "ok_observed" if org_pages else "not_present",
            {
                "pages_with_organization": len(org_pages),
                "distinct_ids": org_distinct_ids,
                "pages_missing_id_count": len(org_pages_missing_id),
                "pages_missing_id_sample": org_pages_missing_id[:5],
                "distinct_names": sorted(
                    {name for row in org_pages for name in row["names"]}
                ),
            },
        )
    )

    fetch_trace = list(getattr(fetcher, "trace", []) or [])
    fetch_sources: List[Dict[str, Any]] = []
    source_snapshot_exception = None
    try:
        fetch_sources = _snapshot_fetch_trace(
            out_dir,
            identity["run_id"],
            fetch_trace,
        )
    except Exception as exc:
        source_snapshot_exception = f"{type(exc).__name__}: {exc}"
        errors.append(
            {
                "url": root,
                "stage": "source_snapshot_write",
                "message": source_snapshot_exception,
            }
        )
    source_snapshot_failures = [
        row
        for row in fetch_sources
        if row.get("snapshot_status") == "error"
    ]
    if source_snapshot_failures:
        first_error = source_snapshot_failures[0].get("snapshot_error")
        errors.append(
            {
                "url": root,
                "stage": "source_snapshot_write",
                "message": (
                    f"{len(source_snapshot_failures)} response body snapshot(s) "
                    f"failed; first error: {first_error}"
                ),
            }
        )
    observed_body_count = sum(
        1 for row in fetch_trace if row.get("content") is not None
    )
    stored_body_count = sum(
        1
        for row in fetch_sources
        if row.get("snapshot_status") == "stored"
    )
    trace_supported = hasattr(fetcher, "trace")
    source_snapshot_summary = {
        "trace_supported": trace_supported,
        "terminal_result_count": len(fetch_trace),
        "manifest_entry_count": len(fetch_sources),
        "response_body_count": observed_body_count,
        "stored_body_snapshot_count": stored_body_count,
        "failed_body_snapshot_count": (
            len(source_snapshot_failures)
            if source_snapshot_exception is None
            else observed_body_count
        ),
        "manifest_complete": (
            trace_supported
            and source_snapshot_exception is None
            and len(fetch_sources) == len(fetch_trace)
        ),
        "body_snapshots_complete": (
            trace_supported
            and source_snapshot_exception is None
            and stored_body_count == observed_body_count
        ),
        "error": source_snapshot_exception,
    }

    # 6) raw JSON 작성
    source_fingerprint = _source_fingerprint()
    dependency_fingerprint = _dependency_fingerprint()
    out = {
        "schema_version": SCHEMA_VERSION,
        "protocol_version": RAW_PROTOCOL_VERSION,
        "run_id": identity["run_id"],
        "as_of": identity["as_of"],
        "brand_name": brand_name,
        "brand_slug": brand_slug,
        "generated_at": identity["as_of"],
        "provenance": {
            "collector": {
                "name": "tech_audit.collect",
                "version": COLLECTOR_VERSION,
                "source": source_fingerprint,
            },
            "protocol": {
                "raw_version": RAW_PROTOCOL_VERSION,
                "http_version": FETCH_PROTOCOL_VERSION,
                "url_canonicalization_version": sampling.URL_CANONICALIZATION_VERSION,
                "mode": "static_http",
                "javascript_rendering": False,
                "snapshot_naming": "sha256(canonical_full_url)",
                "source_evidence": (
                    "recorded_terminal_fetch_manifest_with_per_body_snapshot_status"
                ),
                "source_snapshot": source_snapshot_summary,
            },
            "runtime": {
                "python_version": platform.python_version(),
                "python_implementation": platform.python_implementation(),
                "dependencies": dependency_fingerprint,
            },
            "effective_config": {
                "http_user_agent": getattr(fetcher, "user_agent", DEFAULT_UA),
                "http_timeout_s": getattr(fetcher, "timeout", DEFAULT_TIMEOUT),
                "http_max_retries": getattr(fetcher, "retries", DEFAULT_RETRIES),
                "request_delay_s": getattr(fetcher, "delay", DEFAULT_DELAY),
                "sitemap_max_urls": SITEMAP_MAX_URLS,
                "sitemap_max_depth": SITEMAP_MAX_DEPTH,
                "sample_per_type": sampling.SAMPLE_PER_TYPE,
                "crawl_mode": inputs["crawl_mode"],
                "max_pages": sample_coverage["max_pages"],
                "robots_sampling_agent": sampling.ROBOTS_SAMPLING_AGENT,
                "robots_matching_version": sampling.ROBOTS_MATCHING_VERSION,
                "pdp_path_tokens": list(sampling.PDP_TOKENS),
                "category_path_tokens": list(sampling.CATEGORY_TOKENS),
                "board_path_tokens": list(sampling.BOARD_TOKENS),
                "content_path_tokens": list(sampling.CONTENT_TOKENS),
                "policy_path_tokens": list(sampling.POLICY_TOKENS),
                "security_headers": list(checks.SECURITY_HEADERS),
                "ai_search_crawlers": list(checks.AI_SEARCH_CRAWLERS),
                "ai_crawler_purposes": {
                    purpose: list(agents)
                    for purpose, agents in checks.AI_CRAWLER_PURPOSES.items()
                },
                "soft_404_probe_path": checks.SOFT_404_PROBE_PATH,
            },
            "inputs": _input_fingerprints(
                brand_config_path, inputs.get("intake_file")
            ),
        },
        "inputs": {
            "site_url": root,
            "platform": inputs["platform"],
            "url_source": inputs["url_source"],
            "intake_file": inputs["intake_file"],
            "extra_urls": list(inputs.get("extra_urls") or []),
        },
        "host_checks": host_checks,
        # 전체 sitemap URL 목록(상한 적용) — GEO 인용 차집합 분석(05)에서
        # "사이트엔 있는데 AI가 인용 안 한 페이지" 탐지에 사용.
        "sitemap_urls": sitemap_urls,
        "sitemap_url_count": len(sitemap_urls),
        "sitemap_collection": sitemap_meta,
        "sample_manifest": sample,
        "sample_coverage": sample_coverage,
        "sampled_pages": sampled_pages,
        "fetch_sources": fetch_sources,
        "blog_discovery": blog_discovery,
        "errors": errors,
        "notes": "static-only; no Lighthouse/JS render. verdict는 tech_audit.judge가 결정론적으로 판정.",
    }
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(
        out_dir, f"tech_audit_{identity['run_id']}.json"
    )
    fd, tmp_path = tempfile.mkstemp(prefix=".tech_audit.", dir=out_dir, text=True)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False, indent=2, sort_keys=True)
        os.replace(tmp_path, out_path)
    finally:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
    print(f"✓ raw JSON 저장: {out_path}")
    print(f"  체크: 호스트 {len(host_checks)} + 페이지 {sum(len(p['checks']) for p in sampled_pages)}  / 오류 {len(errors)}")

    # 7) 블로그 핸드오프
    if blog_discovery["found"]:
        top = blog_discovery["blog_targets"][0]
        print(f"→ 블로그 감지: {top['url']} ({top['platform_guess']})")
        if auto_blog:
            print("  --auto-blog: blog_audit 수집 in-process 실행")
            try:
                from blog_audit import collect as blog_collect

                blog_collect.run(brand_config_path, blog_url=top["url"])
            except Exception as e:
                print(f"  blog_audit 실행 실패: {e}", file=sys.stderr)
        else:
            print(
                f"  다음: PYTHONPATH=. python3 -m blog_audit.collect "
                f"--brand {brand_config_path} --blog-url {top['url']}"
            )
    print(f"  다음: PYTHONPATH=. python3 -m tech_audit.judge --input {out_path}")
    return out_path


def main():
    ap = argparse.ArgumentParser(description="Tech Audit 수집기 (결정적)")
    ap.add_argument("--brand", required=True, help="brand_config.json 경로")
    ap.add_argument("--url", default="", help="사이트 URL 직접 지정(intake/config 없을 때)")
    ap.add_argument("--platform", default="", help="플랫폼 직접 지정")
    ap.add_argument("--dry-run", action="store_true", help="입력 해석 + 샘플 플랜만, 페이지 체크/저장 생략")
    ap.add_argument("--auto-blog", action="store_true", help="블로그 감지 시 blog_audit 자동 체인")
    ap.add_argument(
        "--crawl-mode",
        choices=sampling.CRAWL_MODES,
        default="",
        help="페이지 범위: representative(기본) 또는 명시 상한 기반 full",
    )
    ap.add_argument(
        "--max-pages",
        type=int,
        default=None,
        help="상세 점검 페이지 상한(full 모드는 필수)",
    )
    args = ap.parse_args()
    run(
        args.brand,
        args.url,
        args.platform,
        args.dry_run,
        args.auto_blog,
        args.crawl_mode,
        args.max_pages,
    )


if __name__ == "__main__":
    main()
