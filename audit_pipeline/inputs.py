"""Stage input-hash components: collector manifests, judge observations,
prompt execution contract, and non-secret runtime snapshots (03/04 routing)."""

from __future__ import annotations

import csv
import hashlib
import importlib.util
import json
import os
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

from audit_pipeline import settings
from audit_pipeline.settings import (
    COLLECTOR_DEPENDENCY_PATHS,
    COLLECTOR_FINGERPRINT_VERSION,
    _pipeline_import_path,
)
from audit_pipeline.state import _sha256_file, _stable_hash
from common.registry import ENGINE_API_KEY_ENV, ENGINE_SDK_MODULE
from tech_audit._config import get


def _collector_dependency_files(
    stage: str, source_file: Optional[str] = None
) -> Tuple[str, ...]:
    """Return the complete, deterministic source manifest for a collector.

    Collection output depends on helper modules, runtime configuration, and
    dependency versions as well as ``collect.py`` itself. Keep those files in a
    stage-specific manifest so a changed crawler/parser cannot inherit a
    checkpoint created by different code. ``source_file`` remains accepted for
    callers that use a custom collector stage.
    """
    files = [
        os.path.join(settings.REPO_ROOT, relative)
        for relative in COLLECTOR_DEPENDENCY_PATHS.get(stage, ())
    ]
    if source_file:
        absolute_source = os.path.abspath(source_file)
        if absolute_source not in files:
            files.append(absolute_source)
    return tuple(files)


def _collector_fingerprint(stage: str, source_file: Optional[str] = None) -> str:
    """Fingerprint every source/config/requirements input for one collector."""
    return _stable_hash(
        files=_collector_dependency_files(stage, source_file),
        values={"stage": stage, "version": COLLECTOR_FINGERPRINT_VERSION},
    )


def _collection_input_hash(
    cfg_path: str,
    intake_path: str,
    stage: str,
    source_file: Optional[str] = None,
) -> str:
    """Build the checkpoint identity for a live collection invocation."""
    return _stable_hash(
        files=[cfg_path, intake_path],
        values={
            "stage": stage,
            "collector_fingerprint": _collector_fingerprint(stage, source_file),
        },
    )


def _audit_observation_payload(raw_path: str, kind: str) -> Dict[str, Any]:
    """Return only the stable observations consumed by a deterministic judge.

    Live collection intentionally creates a new run even when the remote site
    did not change. ``run_id``, timestamps, request latency, and immutable
    snapshot paths must not turn that healthy refresh into a new paid report.
    The payload below follows the fields read by tech/blog ``judge.evaluate``
    and their report renderers while retaining scope and measurement failures.
    """
    try:
        data = json.loads(Path(raw_path).read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError):
        return {"kind": kind, "invalid_raw_sha256": _sha256_file(raw_path)}
    if not isinstance(data, dict):
        return {"kind": kind, "invalid_raw_sha256": _sha256_file(raw_path)}

    common = {
        "kind": kind,
        "schema_version": data.get("schema_version"),
        "protocol_version": data.get("protocol_version"),
        "brand_name": data.get("brand_name"),
        "brand_slug": data.get("brand_slug"),
    }
    if kind == "tech_audit":
        inputs = data.get("inputs") if isinstance(data.get("inputs"), dict) else {}
        pages = []
        for page in data.get("sampled_pages") or []:
            if not isinstance(page, dict):
                continue
            pages.append(
                {
                    "url": page.get("url"),
                    "requested_url": page.get("requested_url"),
                    "page_type": page.get("page_type"),
                    "status_code": page.get("status_code"),
                    "checks": page.get("checks") or [],
                }
            )
        return {
            **common,
            "inputs": {
                "site_url": inputs.get("site_url"),
                "platform": inputs.get("platform"),
                "url_source": inputs.get("url_source"),
                "extra_urls": inputs.get("extra_urls") or [],
            },
            "host_checks": data.get("host_checks") or [],
            "sampled_pages": pages,
            "sitemap_url_count": data.get("sitemap_url_count"),
            "sample_coverage": data.get("sample_coverage"),
            "blog_discovery": data.get("blog_discovery") or {},
        }

    if kind == "blog_audit":
        return {
            **common,
            "blog": data.get("blog") or {},
            "frequency": data.get("frequency") or {},
            "length": data.get("length") or {},
            "keyword_coverage": data.get("keyword_coverage") or [],
            "duplicates": data.get("duplicates") or {},
            "h1_pattern": data.get("h1_pattern") or {},
            "meta_status": data.get("meta_status") or [],
            "internal_link_graph": data.get("internal_link_graph") or {},
        }

    return {**common, "raw_sha256": _sha256_file(raw_path)}


def _audit_observation_hash(raw_path: str, kind: str) -> str:
    """Hash semantic audit observations, excluding per-run transport metadata."""
    return _stable_hash(values=_audit_observation_payload(raw_path, kind))


def _prompt_execution_contract_sha256(path: str) -> str:
    """Hash only prompt fields that can change a paid provider request.

    Intent/source metadata is an analysis overlay. Updating it must invalidate 04
    and downstream artifacts, but must not invalidate a successful 03 checkpoint
    or create a second paid audit run. The normalization mirrors 03's
    ``load_prompts``/``prompt_hash`` contract.
    """
    if not path or not os.path.isfile(path):
        return ""
    try:
        rows = []
        with open(path, "r", encoding="utf-8-sig", newline="") as handle:
            for row in csv.DictReader(handle):
                if not any(str(value or "").strip() for value in row.values()):
                    continue
                canonical = {
                    "prompt_id": str(row.get("prompt_id") or "").strip(),
                    "prompt_text": str(row.get("prompt_text") or "").strip(),
                    "category_code": str(row.get("category_code") or "").strip().upper(),
                    "category": str(row.get("category") or "").strip(),
                    "subcategory": str(
                        row.get("subcategory") or row.get("sub_angle") or ""
                    ).strip(),
                    "target_competitor": str(
                        row.get("target_competitor") or ""
                    ).strip(),
                }
                rows.append(canonical)
        # Keep duplicate rows in the digest so introducing an invalid duplicate
        # forces 03 preflight to run and reject it. Order itself is not part of
        # provider identity; 03 constructs a deterministic stratified plan.
        payload = sorted(
            json.dumps(
                row,
                ensure_ascii=False,
                sort_keys=True,
                separators=(",", ":"),
            )
            for row in rows
        )
        return hashlib.sha256("".join(payload).encode("utf-8")).hexdigest()
    except (OSError, csv.Error, UnicodeError):
        # A malformed cache must not inherit a paid-stage checkpoint. Falling
        # back to the literal file hash makes 03 run its fail-closed validation.
        return f"invalid:{_sha256_file(path)}"


def _audit_runtime_snapshot(brand_cfg: Dict[str, Any], geo_cfg: Dict[str, Any]) -> Dict[str, Any]:
    audit_settings = brand_cfg.get("audit_settings") or {}
    engines = get("ENGINES", {}) or {}
    engine_filter = {
        item.strip()
        for item in str(geo_cfg.get("engines") or "").split(",")
        if item.strip()
    }
    candidate_engines = {
        str(name): cfg
        for name, cfg in engines.items()
        if isinstance(cfg, dict)
        and cfg.get("enabled", True)
        and (not engine_filter or str(name) in engine_filter)
    }
    public_engines = {
        str(name): {
            key: value
            for key, value in (cfg or {}).items()
            if key not in {"client", "api_key", "key", "token"}
        }
        for name, cfg in candidate_engines.items()
    }
    # 정본: common/registry.json. API 엔진만 키·SDK 가 있다 — 브라우저 수집 엔진(rufus)은
    # 03 이 호출하지 않으므로 여기 없고, config.ENGINES 에 넣어도 has_key=False 로 보고된다.
    key_names = ENGINE_API_KEY_ENV
    sdk_names = ENGINE_SDK_MODULE

    def key_available(name: str) -> bool:
        env_name = key_names.get(name, "")
        value = str(os.environ.get(env_name) or get(env_name, "") or "") if env_name else ""
        return bool(value) and not value.startswith(("sk-...", "sk-ant-..."))

    def sdk_available(name: str) -> bool:
        module_name = sdk_names.get(name)
        if not module_name:
            return False
        try:
            return importlib.util.find_spec(module_name) is not None
        except (ImportError, AttributeError, ValueError):
            return False

    def pricing_available(name: str, cfg: Dict[str, Any]) -> bool:
        try:
            _pipeline_import_path()
            from cost_utils import pricing_error

            return not pricing_error(str(cfg.get("model") or ""), name)
        except Exception:
            return False

    capabilities = {
        str(name): {
            "has_key": key_available(str(name)),
            "sdk_available": sdk_available(str(name)),
            "pricing_available": pricing_available(str(name), cfg),
        }
        for name, cfg in sorted(candidate_engines.items())
    }
    return {
        "engines": public_engines,
        "engine_capabilities": capabilities,
        "engine_filter": ",".join(sorted(engine_filter)),
        "primary_engine": get("PRIMARY_ENGINE", "openai"),
        "repeat_count": audit_settings.get("repeat_count", get("REPEAT_COUNT", 1)),
        "repeat_count_by_category": audit_settings.get("repeat_count_by_category")
        or get("AUDIT_REPEAT_COUNT_BY_CATEGORY", {}),
        "secondary_sample_size": audit_settings.get("secondary_sample_size", get("AUDIT_SECONDARY_SAMPLE_SIZE", 30)),
        "temperature": get("TEMPERATURE", None),
        "seed_base": get("SEED_BASE", None),
        "user_location": get("USER_LOCATION", False),
        "raw_schema_version": get("RAW_SCHEMA_VERSION", "2.0"),
    }


def _parser_runtime_contract() -> Dict[str, Any]:
    """Non-secret 04 routing inputs that live in ignored runtime config."""
    api_key = str(os.environ.get("ANTHROPIC_API_KEY") or get("ANTHROPIC_API_KEY", "") or "")
    default_model = str(
        get("PARSER_CLAUDE_MODEL", get("CLAUDE_MODEL", "")) or ""
    )
    raw_mapping = get("PARSER_MODEL_BY_CATEGORY", {})
    mapping = (
        {str(key): str(value) for key, value in sorted(raw_mapping.items())}
        if isinstance(raw_mapping, dict)
        else {}
    )
    return {
        "has_parser_key": bool(api_key) and not api_key.startswith("sk-ant-..."),
        "default_model": default_model,
        "model_by_category": mapping,
    }
