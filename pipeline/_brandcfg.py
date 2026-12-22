"""파이프라인 공통 — effective brand config 로더.

02~06 은 계속 brands/<slug>/brand_config.json 경로를 인자로 받는다.
Supabase 환경이 있으면 DB를 정본으로 읽고, JSON 파일은 DB에 없는 파이프라인 전용 필드
(personas, audit_settings, product_description 등)를 보충하는 캐시로만 사용한다.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse

_REPO_ROOT = str(Path(__file__).resolve().parents[1])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)
from common.shared_hosts import is_shared_host, owned_prefix_from_url  # noqa: E402


TRUSTED_CONFIG_SNAPSHOT_MARKER = "_aao_effective_config_snapshot"
TRUSTED_CONFIG_SNAPSHOT_SCHEMA = "aao-effective-brand-config-v1"
EFFECTIVE_CONFIG_SNAPSHOT_ENV = "AAO_EFFECTIVE_CONFIG_SNAPSHOT_SHA256"
EFFECTIVE_CONFIG_SNAPSHOT_RE = re.compile(
    r"^\.audit_effective_config\.([0-9a-f]{64})\.json$"
)


def effective_config_sha256(config: Dict[str, Any]) -> str:
    """Return the canonical hash of effective config fields (marker excluded)."""
    if not isinstance(config, dict):
        raise ValueError("effective brand config root must be an object")
    payload = dict(config)
    payload.pop(TRUSTED_CONFIG_SNAPSHOT_MARKER, None)
    try:
        raw = json.dumps(
            payload,
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
            allow_nan=False,
        )
    except (TypeError, ValueError) as exc:
        raise ValueError(f"effective brand config is not canonical JSON: {exc}") from exc
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def trusted_config_snapshot_info(
    config: Dict[str, Any], snapshot_path: Optional[str] = None
) -> Optional[Dict[str, Any]]:
    """Validate and return an explicit trusted-snapshot marker, if present.

    A malformed marker fails closed. Silently falling through to Supabase here
    would recreate the config drift that snapshots are intended to prevent.
    """
    if not isinstance(config, dict) or TRUSTED_CONFIG_SNAPSHOT_MARKER not in config:
        return None
    marker = config.get(TRUSTED_CONFIG_SNAPSHOT_MARKER)
    if not isinstance(marker, dict):
        raise ValueError("trusted effective config snapshot marker must be an object")
    if marker.get("schema") != TRUSTED_CONFIG_SNAPSHOT_SCHEMA or marker.get("trusted") is not True:
        raise ValueError("invalid trusted effective config snapshot marker")
    expected = str(marker.get("effective_config_sha256") or "")
    actual = effective_config_sha256(config)
    if len(expected) != 64 or not hmac.compare_digest(expected, actual):
        raise ValueError("trusted effective config snapshot hash mismatch")

    # A self-hash is an integrity check, not authority: any file writer can
    # recompute it. Files loaded by a subprocess therefore require an explicit
    # one-process capability from the orchestrator, plus a content-addressed
    # filename whose digest matches the exact on-disk bytes. Calls without a
    # path are in-memory validation performed before the orchestrator writes
    # the snapshot and do not authorize load_brand_config() to bypass DB.
    if snapshot_path is not None:
        name_match = EFFECTIVE_CONFIG_SNAPSHOT_RE.fullmatch(Path(snapshot_path).name)
        capability = os.environ.get(EFFECTIVE_CONFIG_SNAPSHOT_ENV, "").strip().lower()
        if name_match is None or len(capability) != 64:
            raise ValueError("effective config snapshot is not orchestrator-authorized")
        try:
            file_sha = hashlib.sha256(Path(snapshot_path).read_bytes()).hexdigest()
        except OSError as exc:
            raise ValueError(f"effective config snapshot unreadable: {exc}") from exc
        filename_sha = name_match.group(1)
        if not (
            hmac.compare_digest(file_sha, filename_sha)
            and hmac.compare_digest(file_sha, capability)
        ):
            raise ValueError("effective config snapshot file identity mismatch")
    return dict(marker)


def build_trusted_config_snapshot(
    effective_config: Dict[str, Any], source_path: str
) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """Build the deterministic file payload consumed by GEO 02-06."""
    if not isinstance(effective_config, dict):
        raise ValueError("effective brand config root must be an object")
    existing = trusted_config_snapshot_info(effective_config)
    if existing is not None:
        return dict(effective_config), existing

    snapshot = dict(effective_config)
    marker = {
        "schema": TRUSTED_CONFIG_SNAPSHOT_SCHEMA,
        "trusted": True,
        "effective_config_sha256": effective_config_sha256(snapshot),
        "source_path": os.path.basename(source_path),
    }
    snapshot[TRUSTED_CONFIG_SNAPSHOT_MARKER] = marker
    return snapshot, marker


def _load_file_config(path: str) -> Dict[str, Any]:
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    return data if isinstance(data, dict) else {}


def _load_dashboard_env() -> None:
    """dashboard/.env.local 이 있으면 OS env에 주입한다. 이미 있는 값은 보존."""
    env_path = Path(__file__).resolve().parents[1] / "dashboard" / ".env.local"
    if not env_path.exists():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if (value.startswith('"') and value.endswith('"')) or (
            value.startswith("'") and value.endswith("'")
        ):
            value = value[1:-1]
        os.environ.setdefault(key, value)


def _supabase_settings() -> Tuple[str, str]:
    _load_dashboard_env()
    url = os.environ.get("SUPABASE_URL", "")
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")
    if url and key:
        return url, key
    try:
        from config import SUPABASE_SERVICE_ROLE_KEY, SUPABASE_URL

        return SUPABASE_URL or "", SUPABASE_SERVICE_ROLE_KEY or ""
    except Exception:
        return "", ""


def _normalize_supabase_url(url: str) -> str:
    return url.strip().rstrip("/").removesuffix("/rest/v1")


def _headers(key: str) -> Dict[str, str]:
    return {
        "apikey": key,
        "Authorization": f"Bearer {key}",
        "Content-Type": "application/json",
    }


def _slug_from(path: str, brand: Dict[str, Any]) -> str:
    return str(brand.get("brand_slug") or brand.get("slug") or Path(path).parent.name).strip()


def _as_text_list(value: Any) -> List[str]:
    if not isinstance(value, list):
        return []
    out: List[str] = []
    seen = set()
    for item in value:
        text = str(item or "").strip()
        key = text.lower()
        if text and key not in seen:
            out.append(text)
            seen.add(key)
    return out


def _domain_from_url(value: Any) -> Optional[str]:
    raw = str(value or "").strip()
    if not raw:
        return None
    parsed = urlparse(raw if "://" in raw else f"https://{raw}")
    host = (parsed.netloc or parsed.path).strip().lower()
    if host.startswith("www."):
        host = host[4:]
    return host or None


def _merge_domains(*values: Any) -> List[str]:
    out: List[str] = []
    seen = set()
    for value in values:
        items = value if isinstance(value, list) else [value]
        for item in items:
            domain = _domain_from_url(item)
            # 공유 호스트(blog.naver.com 등)는 자사 도메인이 될 수 없다 — owned_url_prefixes 로 표현한다.
            if domain and domain not in seen and not is_shared_host(domain):
                out.append(domain)
                seen.add(domain)
    return out


def _get_json(url: str, key: str, table: str, params: Dict[str, str]) -> Tuple[bool, Any]:
    import requests

    resp = requests.get(
        f"{_normalize_supabase_url(url)}/rest/v1/{table}",
        headers=_headers(key),
        params=params,
        timeout=10,
    )
    if resp.status_code >= 400:
        return False, f"HTTP {resp.status_code} {resp.text[:500]}"
    return True, resp.json()


def _apply_brand_row(
    brand: Dict[str, Any],
    row: Dict[str, Any],
    field_sources: Dict[str, str],
) -> None:
    name = str(row.get("name") or "").strip()
    if name:
        brand["brand_name"] = name
        field_sources["brand_name"] = "db.brands.name"

    variants = _as_text_list(row.get("name_variants"))
    if variants and not str(brand.get("brand_name_en") or "").strip():
        for variant in variants:
            if variant != name:
                brand["brand_name_en"] = variant
                field_sources["brand_name_en"] = "db.brands.name_variants"
                break

    if "brand_keywords" in row:
        brand["brand_keywords"] = _as_text_list(row.get("brand_keywords"))
        field_sources["brand_keywords"] = "db.brands.brand_keywords"
    elif variants:
        brand["brand_keywords"] = variants
        field_sources["brand_keywords"] = "db.brands.name_variants"

    category = str(row.get("category") or "").strip()
    if category:
        brand["product_category"] = category
        field_sources["product_category"] = "db.brands.category"

    if "brand_url" in row:
        brand_url = _domain_from_url(row.get("brand_url"))
        if brand_url and is_shared_host(brand_url):
            brand.pop("brand_url", None)
            prefix = owned_prefix_from_url(str(row.get("brand_url")))
            if prefix:
                existing = [str(p) for p in brand.get("owned_url_prefixes") or []]
                brand["owned_url_prefixes"] = existing if prefix in existing else [*existing, prefix]
            field_sources["brand_url"] = "db.brands.brand_url"
        elif brand_url:
            brand["brand_url"] = brand_url
            field_sources["brand_url"] = "db.brands.brand_url"
        elif row.get("brand_url") in ("", None):
            brand.pop("brand_url", None)
            field_sources["brand_url"] = "db.brands.brand_url"

    if "domains" in row:
        domains = _merge_domains(row.get("domains"), brand.get("brand_url"))
        brand["domains"] = domains
        brand["official_domains"] = domains
        field_sources["domains"] = "db.brands.domains"
        field_sources["official_domains"] = "db.brands.domains"
    elif brand.get("brand_url"):
        domains = _merge_domains(brand.get("brand_url"), brand.get("official_domains"))
        if domains:
            brand["official_domains"] = domains


def _competitor_from_row(row: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    if row.get("active") is False:
        return None
    name = str(row.get("name") or "").strip()
    if not name:
        return None
    domains = _merge_domains(row.get("domains"), row.get("domain"))
    comp = {
        "name": name,
        "keywords": _as_text_list(row.get("keywords")),
    }
    if domains:
        comp["domains"] = domains
    return comp


_COMPETITOR_DB_FIELDS = {"name", "keywords", "domains"}


def _merge_file_competitor_extras(db_competitors: List[Dict[str, Any]], file_competitors: Any) -> None:
    """DB 경쟁사 행에 파일(brand_config.json)의 파이프라인 전용 필드를 보충한다.

    정본(name/keywords/domains)은 DB 그대로 두고, `profile`(웹 조사 특성) 같은 DB 미보유
    필드만 같은 이름(공백·대소문자 무시)의 파일 항목에서 가져온다. 파일에 없으면 무동작.
    """
    if not isinstance(file_competitors, list):
        return
    by_name: Dict[str, Dict[str, Any]] = {}
    for item in file_competitors:
        if isinstance(item, dict):
            key = re.sub(r"\s+", "", str(item.get("name") or "")).lower()
            if key:
                by_name[key] = item
    for comp in db_competitors:
        key = re.sub(r"\s+", "", str(comp.get("name") or "")).lower()
        src = by_name.get(key)
        if not src:
            continue
        for field, value in src.items():
            if field in _COMPETITOR_DB_FIELDS or field in comp:
                continue
            if value in (None, "", [], {}):
                continue
            comp[field] = value


def _print_source_summary(brand_slug: str, sources: Dict[str, Any]) -> None:
    fields = sources.get("fields") or {}
    compact = ", ".join(f"{k}={v}" for k, v in sorted(fields.items()))
    print(
        f"  [brandcfg] brand_slug={brand_slug} "
        f"brand={sources.get('brand')} competitors={sources.get('competitors')} "
        f"fields: {compact or '-'}"
    )


def _has_file_seed_values(file_brand: Dict[str, Any]) -> bool:
    return bool(
        _as_text_list(file_brand.get("brand_keywords"))
        or file_brand.get("brand_url")
        or file_brand.get("url")
        or file_brand.get("domains")
        or file_brand.get("competitors")
    )


def _is_effective_skeleton(brand: Dict[str, Any]) -> bool:
    return not _as_text_list(brand.get("brand_keywords")) and not (brand.get("competitors") or [])


def _warn_if_skeleton(brand_slug: str, brand: Dict[str, Any], file_brand: Dict[str, Any], sources: Dict[str, Any]) -> None:
    if sources.get("mode") != "db":
        return
    if not (sources.get("brand") == "db" and sources.get("competitors") == "db"):
        return
    if not (_is_effective_skeleton(brand) and _has_file_seed_values(file_brand)):
        return
    sources["skeleton_db"] = True
    sources["file_seed_available"] = True
    print("")
    print("  !!! [brandcfg] Supabase 설정 시딩 누락 감지")
    print(f"  !!! brand_slug={brand_slug}: DB effective config가 brand_keywords=0, competitors=0인 뼈대 상태입니다.")
    print("  !!! 파일에는 seed 가능한 값이 있으나 DB 정본 의미론 때문에 파일 값은 적용하지 않았습니다.")
    print("  !!! dashboard/scripts/brands-seed.ts 및 competitors/prompts import 후 다시 실행하세요.")
    print("")


def load_brand_config(path: str) -> Dict:
    """effective brand_config 반환.

    Supabase env가 있으면 DB(brands, competitors)를 먼저 읽고, 실패하거나 env가 없을 때만
    파일 값을 그대로 사용한다. `_config_sources` 는 publish snapshot 용 메타데이터다.
    """
    file_brand = _load_file_config(path)
    snapshot_info = trusted_config_snapshot_info(file_brand, path)
    if snapshot_info is not None:
        brand = dict(file_brand)
        brand_slug = _slug_from(path, brand)
        if brand_slug and not brand.get("brand_slug"):
            brand["brand_slug"] = brand_slug
        sources = brand.get("_config_sources")
        if not isinstance(sources, dict):
            sources = {
                "mode": "snapshot",
                "brand_config": "trusted_snapshot",
                "brand": "trusted_snapshot",
                "competitors": "trusted_snapshot",
                "fields": {},
            }
        _print_source_summary(brand_slug or "-", sources)
        print(
            "  [brandcfg] trusted effective snapshot "
            f"sha256={snapshot_info['effective_config_sha256']}"
        )
        return brand

    brand = dict(file_brand)
    brand_slug = _slug_from(path, brand)
    if brand_slug:
        brand["brand_slug"] = brand_slug

    sources: Dict[str, Any] = {
        "mode": "file",
        "brand_config": "file",
        "brand": "file",
        "competitors": "file",
        "fields": {},
    }

    supabase_url, supabase_key = _supabase_settings()
    if not (supabase_url and supabase_key and brand_slug):
        brand["_config_sources"] = sources
        _print_source_summary(brand_slug or "-", sources)
        return brand

    sources["mode"] = "db"
    try:
        ok, rows = _get_json(
            supabase_url,
            supabase_key,
            "brands",
            {
                "slug": f"eq.{brand_slug}",
                "select": "*",
                "limit": "1",
            },
        )
        if ok and rows:
            _apply_brand_row(brand, rows[0], sources["fields"])
            sources["brand"] = "db"
        elif ok:
            sources["brand"] = "file(db_miss)"
        else:
            sources["brand"] = f"file(db_error: {rows})"
    except Exception as exc:
        sources["brand"] = f"file(db_error: {exc})"

    try:
        ok, rows = _get_json(
            supabase_url,
            supabase_key,
            "competitors",
            {
                "brand_slug": f"eq.{brand_slug}",
                "order": "created_at.asc",
                "select": "*",
            },
        )
        if ok and not rows and sources["brand"] != "db":
            # 브랜드 행 자체가 DB 에 없음(온보딩 전 등) — 빈 결과를 "경쟁사 0개"로 보지 않고 파일 값을 유지.
            sources["competitors"] = "file(db_miss)"
        elif ok:
            competitors = []
            for row in rows:
                comp = _competitor_from_row(row)
                if comp:
                    competitors.append(comp)
            # 파일 전용 보충 필드(profile 등 — DB 스키마에 없는 파이프라인 전용 값)를 이름 기준으로 병합.
            _merge_file_competitor_extras(competitors, file_brand.get("competitors"))
            brand["competitors"] = competitors
            sources["competitors"] = "db"
            sources["fields"]["competitors"] = "db.competitors"
        else:
            sources["competitors"] = f"file(db_error: {rows})"
    except Exception as exc:
        sources["competitors"] = f"file(db_error: {exc})"

    if brand.get("brand_url") and not brand.get("official_domains"):
        brand["official_domains"] = _merge_domains(brand.get("brand_url"))
        if brand["official_domains"]:
            sources["fields"].setdefault("official_domains", "derived.brand_url")

    _warn_if_skeleton(brand_slug, brand, file_brand, sources)
    brand["_config_sources"] = sources
    _print_source_summary(brand_slug, sources)
    return brand
