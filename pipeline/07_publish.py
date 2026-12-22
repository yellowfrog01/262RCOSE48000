#!/usr/bin/env python3
"""
GEO audit run publish 단계.

설계 원칙:
1. 로컬 brands/ 폴더는 정본이 아니라 파이프라인 workspace다.
2. Supabase에 publish된 run이 정본이다.
3. 모든 지표와 결과는 run_id에 귀속된 불변 데이터다.
4. 최신값은 덮어쓰지 않고 brands.latest_published_run_id 포인터로 관리한다.
5. raw/PDF/CSV 등 무거운 파일은 Storage에, 대시보드용 요약은 run_metrics에 사전 계산해 저장한다.
6. 실행 당시 설정은 audit_runs.config_snapshot에 저장한다. 과거 run은 현재 competitors/prompts 변경의 영향을 받으면 안 된다.
7. git은 코드와 migration 관리용이다. 진단 결과 데이터 공유용이 아니다.
8. Storage 업로드 뒤 DB child rows/report 상태/latest 포인터는 service-role 전용 RPC로 원자 반영한다.

멱등성/원자성:
- Storage key는 create-only다. 재시도에서 key가 이미 있으면 원격/로컬 SHA256이 같을 때만 재사용한다.
- DB child 테이블(report_files, prompt_results, run_metrics)의 교체, audit_runs published 전이,
  brands.latest_published_run_id 갱신은 publish_audit_run RPC의 단일 PostgreSQL 트랜잭션이다.
- RPC migration이 없으면 부분 반영 위험이 있는 REST delete/insert로 폴백하지 않고 중단한다.

사용:
  python pipeline/07_publish.py --brand brands/example_clinic/brand_config.json --dry-run
  python pipeline/07_publish.py --brand brands/example_clinic/brand_config.json --env dev
  python pipeline/07_publish.py --brand brands/example_clinic/brand_config.json --run-id 20260630-091417 --env dev
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import os
import re
import sys
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple
from urllib.parse import quote, urlparse

from run_paths import is_safe_run_id, resolve_run_dir

try:
    import requests
except ImportError as exc:  # pragma: no cover - requests는 기존 파이프라인 의존성
    raise SystemExit("requests 패키지가 필요합니다. 기존 파이프라인 환경에서 실행하세요.") from exc

from _brandcfg import load_brand_config

_REPO_ROOT = str(Path(__file__).resolve().parent.parent)
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)
from common.registry import ENGINES as _REGISTRY_ENGINES, LANGS as _REGISTRY_LANGS  # noqa: E402


# 04_parse_responses.strip_reference_footnotes와 동일한 규칙 (04 임포트는 dotenv 등
# 부수효과가 있어 로컬 복제). parsed response_preview는 각주 제거 후 텍스트라서,
# provenance 대조 시 원문/각주제거 두 변형을 모두 기대값으로 허용해야 한다.
_REFERENCE_FOOTNOTE_RE = re.compile(r"^\s*\[?\[\d+\]\s*[-–]")


def _strip_reference_footnotes(text: str) -> str:
    return "\n".join(
        line for line in (text or "").split("\n")
        if not _REFERENCE_FOOTNOTE_RE.match(line.strip())
    )


ARTIFACT_BUCKET = "aieo-artifacts"
ARTIFACT_PREFIX = "brands"
# 엔진·언어 정본은 common/registry.json — 여기 하드코딩하지 않는다.
SUPPORTED_ENGINES = set(_REGISTRY_ENGINES)
ENGINE_ORDER = list(_REGISTRY_ENGINES)
PARSE_VERSION = 1
PUBLISH_SCHEMA_VERSION = "run_publish_v2"
ATOMIC_PUBLISH_RPC = "publish_audit_run"
ATOMIC_PUBLISH_MIGRATION = "dashboard/supabase/migrations/0011_atomic_publish.sql"
DASHBOARD_MANIFEST_NAME = "dashboard_manifest.json"
DASHBOARD_CSV_FILES = [
    "category_cards.csv",
    "by_prompt.csv",
    "by_prompt_type.csv",
    "h2h_by_competitor.csv",
    "comp_only_by_competitor.csv",
    "neutral_by_subcategory.csv",
]
PAYLOAD_CSV_BLOCKS = [name for name in DASHBOARD_CSV_FILES if name != "by_prompt.csv"]
DASHBOARD_JSON_BLOCKS = [
    "neutral_brand_ranking.json",
    "comp_only_brand_ranking.json",
]
DASHBOARD_OPTIONAL_CSV_FILES = [
    "by_language.csv",
    "opportunity.csv",
    "fanout_prompts.csv",
    "owned_citation_gap.csv",
    "stability_by_prompt.csv",
    "formulation_agreement_by_intent.csv",
    "fanout_by_call.csv",
    "citations_by_call.csv",
]
DASHBOARD_ALLOWED_FILES = {
    *DASHBOARD_CSV_FILES,
    *DASHBOARD_OPTIONAL_CSV_FILES,
    *DASHBOARD_JSON_BLOCKS,
    "summary.json",
}
DASHBOARD_REQUIRED_FILES = {
    "category_cards.csv",
    "by_prompt.csv",
    "by_prompt_type.csv",
    "h2h_by_competitor.csv",
    "comp_only_by_competitor.csv",
    "summary.json",
}
RUN_LEVEL_JSON_FILES = [
    "citation_pages.json",
    "audit_metadata.json",
    "citation_trend.json",
]
RESULT_RAW_COMPAT_NAMES = ["raw_all.json", "raw_responses.json"]
PROMPT_ANALYSIS_FIELDS = (
    "intent_id",
    "intent_source",
    "source_volume",
    "is_longtail",
    "lang",
)
PROMPT_CURRENT_ANALYSIS_FIELDS = (
    *PROMPT_ANALYSIS_FIELDS,
    "prompt_analysis_contract_status",
)
VALID_PROMPT_LANGS = set(_REGISTRY_LANGS)
VALID_LONGTAIL_VALUES = {"Y", "N", "T", "F", "TRUE", "FALSE", "1", "0"}


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def fail(message: str, code: int = 1) -> None:
    raise SystemExit(f"✗ {message}") from None


@dataclass(frozen=True)
class SupabaseSettings:
    source: str
    env: str
    url: str
    key: str

    @property
    def host(self) -> str:
        return urlparse(self.url).netloc or self.url


def parse_env_file(env_path: Path) -> Dict[str, str]:
    """dotenv 파일을 os.environ에 섞지 않고 source 단위 후보로만 읽는다."""
    values: Dict[str, str] = {}
    if not env_path.exists():
        return values
    for line in env_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if (value.startswith('"') and value.endswith('"')) or (value.startswith("'") and value.endswith("'")):
            value = value[1:-1]
        if key:
            values[key] = value
    return values


def load_config_module():
    import config  # type: ignore

    return config


def cfg_attr(config_module: Any, name: str, default: str = "") -> str:
    return str(getattr(config_module, name, default) or "")


def normalize_supabase_url(raw: str) -> str:
    return raw.strip().rstrip("/").removesuffix("/rest/v1")


def settings_from_mapping(source: str, mapping: Dict[str, str]) -> Optional[SupabaseSettings]:
    url = normalize_supabase_url(mapping.get("SUPABASE_URL", ""))
    key = mapping.get("SUPABASE_SERVICE_ROLE_KEY", "").strip()
    env = mapping.get("SUPABASE_ENV", "").strip()
    if not (url and key and env):
        return None
    return SupabaseSettings(source=source, env=env, url=url, key=key)


def credential_source_notes(config_module: Any) -> List[str]:
    root = Path(__file__).resolve().parents[1]
    sources = [
        (
            "process env",
            {
                "SUPABASE_URL": os.getenv("SUPABASE_URL", ""),
                "SUPABASE_SERVICE_ROLE_KEY": os.getenv("SUPABASE_SERVICE_ROLE_KEY", ""),
                "SUPABASE_ENV": os.getenv("SUPABASE_ENV", ""),
            },
        ),
        (
            "pipeline/config.py",
            {
                "SUPABASE_URL": cfg_attr(config_module, "SUPABASE_URL", ""),
                "SUPABASE_SERVICE_ROLE_KEY": cfg_attr(config_module, "SUPABASE_SERVICE_ROLE_KEY", ""),
                "SUPABASE_ENV": cfg_attr(config_module, "SUPABASE_ENV", ""),
            },
        ),
        ("dashboard/.env.local", parse_env_file(root / "dashboard" / ".env.local")),
    ]
    notes = []
    for source, mapping in sources:
        has_url = bool(str(mapping.get("SUPABASE_URL", "")).strip())
        has_key = bool(str(mapping.get("SUPABASE_SERVICE_ROLE_KEY", "")).strip())
        has_env = bool(str(mapping.get("SUPABASE_ENV", "")).strip())
        if has_url or has_key or has_env:
            host = urlparse(normalize_supabase_url(str(mapping.get("SUPABASE_URL", "")))).netloc or "-"
            notes.append(
                f"{source}: host={host}, env={mapping.get('SUPABASE_ENV') or '(unset)'}, "
                f"url={'set' if has_url else 'unset'}, key={'set' if has_key else 'unset'}"
            )
    return notes


def resolve_publish_settings(config_module: Any, requested_env: str, dry_run: bool) -> Optional[SupabaseSettings]:
    """SUPABASE_URL/KEY/ENV가 같은 source에 함께 있는 경우만 publish 대상 credential로 인정한다."""
    root = Path(__file__).resolve().parents[1]
    candidates = [
        settings_from_mapping(
            "process env",
            {
                "SUPABASE_URL": os.getenv("SUPABASE_URL", ""),
                "SUPABASE_SERVICE_ROLE_KEY": os.getenv("SUPABASE_SERVICE_ROLE_KEY", ""),
                "SUPABASE_ENV": os.getenv("SUPABASE_ENV", ""),
            },
        ),
        settings_from_mapping(
            "pipeline/config.py",
            {
                "SUPABASE_URL": cfg_attr(config_module, "SUPABASE_URL", ""),
                "SUPABASE_SERVICE_ROLE_KEY": cfg_attr(config_module, "SUPABASE_SERVICE_ROLE_KEY", ""),
                "SUPABASE_ENV": cfg_attr(config_module, "SUPABASE_ENV", ""),
            },
        ),
        settings_from_mapping("dashboard/.env.local", parse_env_file(root / "dashboard" / ".env.local")),
    ]
    complete = [c for c in candidates if c is not None]
    matching = [c for c in complete if c.env == requested_env]
    if matching:
        return matching[0]

    notes = "\n  - ".join(credential_source_notes(config_module)) or "complete credential source 없음"
    if dry_run:
        print(
            f"  ! --env {requested_env}와 같은 source 안에서 일치하는 Supabase URL/KEY/ENV 묶음을 찾지 못했습니다.\n"
            f"  - {notes}"
        )
        return None

    fail(
        f"--env {requested_env}와 같은 source 안에서 일치하는 Supabase URL/KEY/ENV 묶음을 찾지 못했습니다.\n"
        f"  - {notes}\n"
        "SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ENV를 process env / pipeline/config.py / "
        "dashboard/.env.local 중 한 곳에 함께 두세요. prod publish는 SUPABASE_ENV=prod와 --env prod가 모두 필요합니다."
    )
    return None


def content_type(path: Path) -> str:
    suffix = path.suffix.lower()
    if suffix == ".json":
        return "application/json; charset=utf-8"
    if suffix == ".jsonl":
        return "application/x-ndjson; charset=utf-8"
    if suffix == ".csv":
        return "text/csv; charset=utf-8"
    if suffix == ".pdf":
        return "application/pdf"
    if suffix == ".txt":
        return "text/plain; charset=utf-8"
    return "application/octet-stream"


def file_hash(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def stable_json_hash(value: Any) -> str:
    payload = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def normalized_prompt_text(value: Any) -> str:
    """프롬프트 문구 변경 감지는 앞뒤 공백 제거 + 내부 공백 1칸 압축 기준으로 한다."""
    return re.sub(r"\s+", " ", str(value or "")).strip()


def prompt_text_hash(value: Any) -> Optional[str]:
    text = normalized_prompt_text(value)
    if not text:
        return None
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def read_json(path: Path) -> Dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def read_csv_rows(path: Path) -> List[Dict[str, str]]:
    with path.open("r", encoding="utf-8-sig", newline="") as f:
        return [dict(row) for row in csv.DictReader(f)]


def csv_header(path: Path) -> List[str]:
    with path.open("r", encoding="utf-8-sig", newline="") as f:
        reader = csv.reader(f)
        return next(reader, [])


def fmt_bytes(n: int) -> str:
    if n < 1024:
        return f"{n}B"
    if n < 1024 * 1024:
        return f"{n / 1024:.1f}KB"
    return f"{n / 1024 / 1024:.1f}MB"


def metric_payload_bytes(metric_rows: Sequence[Dict[str, Any]]) -> int:
    total = 0
    for row in metric_rows:
        total += len(json.dumps(row.get("payload") or {}, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
    return total


def to_int(value: Any) -> Optional[int]:
    if value is None:
        return None
    raw = str(value).strip()
    if raw == "":
        return None
    try:
        return int(float(raw))
    except ValueError:
        return None


def to_float(value: Any) -> Optional[float]:
    if value is None:
        return None
    raw = str(value).strip()
    if raw == "":
        return None
    try:
        n = float(raw)
    except ValueError:
        return None
    return n if math.isfinite(n) else None


def yn_to_bool(value: Any) -> Optional[bool]:
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    raw = str(value).strip().upper()
    if raw in {"Y", "YES", "TRUE", "1"}:
        return True
    if raw in {"N", "NO", "FALSE", "0"}:
        return False
    return None


def parse_domains(value: Any) -> List[str]:
    if value is None:
        return []
    raw = str(value).strip()
    if not raw:
        return []
    if raw.startswith("["):
        try:
            data = json.loads(raw)
            if isinstance(data, list):
                return [str(item).strip() for item in data if str(item).strip()]
        except json.JSONDecodeError:
            pass
    return [part.strip() for part in raw.replace(";", ",").split(",") if part.strip()]


def wilson_ci95_pct(successes: Optional[int], n: Optional[int]) -> Tuple[Optional[float], Optional[float]]:
    if not successes or not n or n <= 0:
        return None, None
    k = max(0, min(successes, n))
    z = 1.96
    p = k / n
    z2 = z * z
    denom = 1 + z2 / n
    center = (p + z2 / (2 * n)) / denom
    half = (z * math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom
    return round(max(0, center - half) * 100, 4), round(min(1, center + half) * 100, 4)


class RestClient:
    def __init__(self, supabase_url: str, service_role_key: str) -> None:
        self.base = normalize_supabase_url(supabase_url)
        self.key = service_role_key

    def _headers(self, prefer: Optional[str] = None) -> Dict[str, str]:
        headers = {
            "apikey": self.key,
            "Authorization": f"Bearer {self.key}",
            "Content-Type": "application/json",
        }
        if prefer:
            headers["Prefer"] = prefer
        return headers

    def request(
        self,
        method: str,
        table: str,
        *,
        params: Optional[Dict[str, str]] = None,
        payload: Any = None,
        prefer: Optional[str] = None,
    ) -> Any:
        url = f"{self.base}/rest/v1/{table}"
        resp = requests.request(
            method,
            url,
            headers=self._headers(prefer),
            params=params or {},
            json=payload,
            timeout=30,
        )
        if resp.status_code >= 400:
            body = resp.text[:1000] if resp.text else ""
            raise RuntimeError(f"{method} {table} failed: HTTP {resp.status_code} {body}")
        if not resp.text:
            return None
        try:
            return resp.json()
        except ValueError:
            return resp.text

    def upsert(self, table: str, rows: Sequence[Dict[str, Any]], on_conflict: str) -> None:
        if not rows:
            return
        self.request(
            "POST",
            table,
            params={"on_conflict": on_conflict},
            payload=list(rows),
            prefer="resolution=merge-duplicates,return=minimal",
        )

    def select(
        self,
        table: str,
        filters: Dict[str, str],
        columns: str = "*",
    ) -> List[Dict[str, Any]]:
        data = self.request("GET", table, params={"select": columns, **filters})
        return list(data) if isinstance(data, list) else []

    def insert_many(self, table: str, rows: Sequence[Dict[str, Any]], chunk_size: int = 500) -> None:
        for start in range(0, len(rows), chunk_size):
            chunk = list(rows[start : start + chunk_size])
            if not chunk:
                continue
            self.request("POST", table, payload=chunk, prefer="return=minimal")

    def patch(self, table: str, filters: Dict[str, str], payload: Dict[str, Any]) -> None:
        self.request("PATCH", table, params=filters, payload=payload, prefer="return=minimal")

    def delete(self, table: str, filters: Dict[str, str]) -> None:
        self.request("DELETE", table, params=filters, prefer="return=minimal")

    def rpc(self, function_name: str, payload: Dict[str, Any]) -> Any:
        return self.request("POST", f"rpc/{function_name}", payload=payload)


class StorageClient:
    def __init__(self, supabase_url: str, service_role_key: str, bucket: str) -> None:
        self.base = normalize_supabase_url(supabase_url)
        self.key = service_role_key
        self.bucket = bucket

    def object_url(self, key: str) -> str:
        encoded_key = "/".join(quote(part, safe="") for part in key.split("/"))
        return f"{self.base}/storage/v1/object/{quote(self.bucket, safe='')}/{encoded_key}"

    def upload_file(self, key: str, path: Path) -> None:
        headers = {
            "apikey": self.key,
            "Authorization": f"Bearer {self.key}",
            "x-upsert": "false",
            "cache-control": "max-age=3600",
            "content-type": content_type(path),
        }
        with path.open("rb") as f:
            resp = requests.post(self.object_url(key), headers=headers, data=f, timeout=120)
        if resp.status_code < 400:
            return

        body = resp.text[:1000] if resp.text else ""
        duplicate = resp.status_code == 409 or (
            resp.status_code == 400
            and any(
                marker in body.lower()
                for marker in ("duplicate", "already exists", "resource already exists")
            )
        )
        if duplicate:
            remote_hash = self.object_hash(key)
            local_hash = file_hash(path)
            if remote_hash == local_hash:
                return
            raise RuntimeError(
                f"immutable Storage key collision: {key} remote sha256:{remote_hash} "
                f"!= local sha256:{local_hash}. 새 run_id로 publish하세요."
            )
        raise RuntimeError(f"Storage upload failed: {key} HTTP {resp.status_code} {body}")

    def object_hash(self, key: str) -> str:
        headers = {
            "apikey": self.key,
            "Authorization": f"Bearer {self.key}",
        }
        resp = requests.get(self.object_url(key), headers=headers, stream=True, timeout=120)
        if resp.status_code >= 400:
            body = resp.text[:1000] if resp.text else ""
            raise RuntimeError(f"Storage verify failed: {key} HTTP {resp.status_code} {body}")
        digest = hashlib.sha256()
        for chunk in resp.iter_content(chunk_size=1024 * 1024):
            if chunk:
                digest.update(chunk)
        return digest.hexdigest()


@dataclass(frozen=True)
class UploadItem:
    kind: str
    path: Path
    storage_key: str


@dataclass
class PublishPlan:
    brand_slug: str
    brand_name: str
    brand_root: Path
    results_dir: Path
    run_id: str
    run_dir: Path
    manifest: Dict[str, Any]
    responses_storage_key: str
    upload_items: List[UploadItem]
    report_file_rows: List[Dict[str, Any]]
    prompt_result_rows: List[Dict[str, Any]]
    prompt_source_files: List[str]
    prompt_source_row_count: int
    prompt_duplicate_count: int
    raw_match_count: int
    raw_match_rate: float
    metric_rows: List[Dict[str, Any]]
    metric_scopes: List[str]
    audit_row: Dict[str, Any]
    brand_row: Dict[str, Any]
    warnings: List[str]
    content_hash: str


def brand_config_path(arg: str) -> Path:
    p = Path(arg).expanduser()
    if p.is_dir():
        p = p / "brand_config.json"
    if not p.exists():
        fail(f"brand_config.json을 찾을 수 없습니다: {p}")
    return p.resolve()


def resolve_run_id(results_dir: Path, requested: Optional[str]) -> str:
    if requested:
        run_id = requested.strip()
    else:
        latest_path = results_dir / "latest_run.txt"
        if not latest_path.exists():
            fail(f"{latest_path}가 없습니다. --run-id를 지정하세요.")
        run_id = latest_path.read_text(encoding="utf-8").strip()
    if not run_id:
        fail("run_id가 비어 있습니다. --run-id를 지정하세요.")
    if not is_safe_run_id(run_id):
        fail(f"안전하지 않은 run_id입니다: {run_id!r}")
    return run_id


def safe_run_artifact_path(run_dir: Path, relative: Any, label: str) -> Path:
    raw = str(relative or "").strip().replace("\\", "/")
    parts = Path(raw).parts
    if not raw or Path(raw).is_absolute() or ".." in parts:
        fail(f"manifest artifacts.{label}에 안전하지 않은 상대경로가 있습니다: {relative!r}")
    path = (run_dir / raw).resolve()
    try:
        path.relative_to(run_dir.resolve())
    except ValueError:
        fail(f"manifest artifacts.{label}가 run 디렉터리 밖을 가리킵니다: {relative!r}")
    return path


def manifest_responses_path(run_dir: Path, manifest: Dict[str, Any]) -> Path:
    artifacts = manifest.get("artifacts") or {}
    relative = artifacts.get("responses_jsonl") if isinstance(artifacts, dict) else None
    return safe_run_artifact_path(run_dir, relative or "responses.jsonl", "responses_jsonl")


def manifest_raw_engine_paths(run_dir: Path, manifest: Dict[str, Any]) -> Dict[str, Path]:
    artifacts = manifest.get("artifacts") or {}
    declared = artifacts.get("raw_by_engine") if isinstance(artifacts, dict) else None
    declared = declared if isinstance(declared, dict) else {}
    paths: Dict[str, Path] = {}
    for engine in manifest_engines(manifest):
        relative = declared.get(engine) or f"raw_{engine}.json"
        path = safe_run_artifact_path(run_dir, relative, f"raw_by_engine.{engine}")
        if path.exists():
            paths[engine] = path
    return paths


def has_run_scoped_all_contract(manifest: Dict[str, Any]) -> bool:
    return manifest.get("run_scoped_downstream") is True


def manifest_raw_all_path(
    run_dir: Path,
    manifest: Dict[str, Any],
) -> Optional[Path]:
    """Resolve the immutable run-scoped combined success view when present."""
    artifacts = manifest.get("artifacts") or {}
    relative = artifacts.get("raw_all") if isinstance(artifacts, dict) else None
    if not relative:
        legacy = run_dir / "raw_all.json"
        return legacy if legacy.is_file() else None
    path = safe_run_artifact_path(run_dir, relative, "raw_all")
    if not path.is_file():
        fail(f"{path}가 없습니다. manifest artifacts.raw_all 원본이 필요합니다.")
    return path


def ensure_run_artifacts(results_dir: Path, run_id: str) -> Tuple[Path, Path, Path, Dict[str, Any]]:
    resolved = resolve_run_dir(
        str(results_dir / "runs"), run_id, require_directory=True
    )
    run_dir = Path(resolved) if resolved else results_dir / "runs" / run_id
    if not resolved:
        fail(
            f"{run_dir}가 없습니다. 이번 publish 단계는 runs/<run_id>/responses.jsonl 기반 run만 지원합니다. "
            "레거시 raw_responses.json 백필은 범위 밖입니다."
        )
    manifest = run_dir / "manifest.json"
    if not manifest.exists():
        fail(f"{manifest}가 없습니다. runs/<run_id>/manifest.json이 필요합니다.")
    manifest_data = read_json(manifest)
    responses = manifest_responses_path(run_dir, manifest_data)
    if not responses.exists():
        fail(f"{responses}가 없습니다. manifest artifacts.responses_jsonl이 publish 원천이어야 합니다.")
    return run_dir, responses, manifest, manifest_data


def domain_from_url(value: str) -> List[str]:
    if not value:
        return []
    parsed = urlparse(value if "://" in value else f"https://{value}")
    host = (parsed.netloc or parsed.path).strip().lower()
    return [host] if host else []


def build_brand_row(brand_slug: str, brand: Dict[str, Any]) -> Dict[str, Any]:
    name = str(brand.get("brand_name") or brand.get("name") or brand_slug)
    variants = []
    for value in [brand.get("brand_name"), brand.get("brand_name_en"), *(brand.get("brand_keywords") or [])]:
        text = str(value or "").strip()
        if text and text not in variants:
            variants.append(text)
    domains = []
    for value in [brand.get("brand_url"), brand.get("url"), *(brand.get("domains") or [])]:
        for domain in domain_from_url(str(value or "")):
            if domain not in domains:
                domains.append(domain)
    brand_url_domains = domain_from_url(str(brand.get("brand_url") or brand.get("url") or ""))
    return {
        "slug": brand_slug,
        "name": name,
        "name_variants": variants,
        "domains": domains,
        "category": brand.get("product_category") or brand.get("category"),
        "brand_url": brand_url_domains[0] if brand_url_domains else None,
        "brand_keywords": [str(value).strip() for value in (brand.get("brand_keywords") or []) if str(value).strip()],
        # publish는 운영 복귀 신호다. archived 브랜드도 재-publish되면 active로 되돌린다.
        "status": "active",
    }


def load_responses_index(
    responses_path: Path,
) -> Tuple[
    Dict[Tuple[str, str, str], str],
    Dict[Tuple[str, str, str], Tuple[str, str]],
    Dict[str, Dict[str, Any]],
    Dict[str, int],
]:
    # responses.jsonl is append-only: a resumed call can therefore have more
    # than one terminal record.  All publish-facing views must agree on the
    # last record for that call rather than mixing attempts.
    latest_records: Dict[Tuple[str, ...], Tuple[int, Dict[str, Any]]] = {}
    with responses_path.open("r", encoding="utf-8") as f:
        for line_no, line in enumerate(f, start=1):
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError as exc:
                raise RuntimeError(f"{responses_path}:{line_no} JSONL 파싱 실패: {exc}") from exc
            prompt_id = str(row.get("prompt_id") or "").strip()
            engine = str(row.get("engine") or "").strip().lower()
            run_number = str(row.get("run_number") or "").strip()
            call_key = str(row.get("call_key") or "").strip()
            if call_key:
                identity = ("call_key", call_key)
            elif prompt_id and engine and run_number:
                identity = ("call", prompt_id, engine, run_number)
            else:
                # Malformed legacy rows cannot be collapsed safely.  Retain
                # each one so their status/contract is not silently discarded.
                identity = ("unbound", str(line_no))
            latest_records[identity] = (line_no, row)

    call_keys: Dict[Tuple[str, str, str], str] = {}
    response_previews: Dict[Tuple[str, str, str], Tuple[str, str]] = {}
    prompts: Dict[str, Dict[str, Any]] = {}
    status_counts: Dict[str, int] = {}
    for _line_no, row in sorted(latest_records.values(), key=lambda item: item[0]):
        prompt_id = str(row.get("prompt_id") or "").strip()
        engine = str(row.get("engine") or "").strip().lower()
        run_number = str(row.get("run_number") or "").strip()
        if prompt_id and engine and run_number:
            key = (prompt_id, engine, run_number)
            call_keys[key] = str(row.get("call_key") or "")
            raw_text = str(row.get("response") or "")
            response_previews[key] = (
                raw_text[:800].replace("\n", " "),
                _strip_reference_footnotes(raw_text)[:800].replace("\n", " "),
            )

        status = str(row.get("status") or "unknown").strip().lower() or "unknown"
        status_counts[status] = status_counts.get(status, 0) + 1
        if not prompt_id:
            continue

        if prompt_id not in prompts:
            prompts[prompt_id] = {
                "prompt_id": prompt_id,
                "category_code": row.get("category_code") or "",
                "category": row.get("category") or "",
                "subcategory": row.get("subcategory") or "",
                "target_competitor": row.get("target_competitor") or "",
                "prompt_text": row.get("prompt_text") or "",
                "observation_contract_version": (
                    row.get("observation_contract_version") or ""
                ),
                "prompt_analysis_contract_status": (
                    row.get("prompt_analysis_contract_status") or ""
                ),
                **{field: row.get(field) for field in PROMPT_ANALYSIS_FIELDS},
            }

        # One prompt can span several engines/runs.  Any degraded latest call
        # must make the prompt unsafe even when its first call was complete.
        prompt = prompts[prompt_id]
        row_version = str(row.get("observation_contract_version") or "").strip()
        row_contract_status = str(
            row.get("prompt_analysis_contract_status") or ""
        ).strip()
        if row_version == "m0b-v1":
            prompt["observation_contract_version"] = row_version
        if (
            row_contract_status == "degraded_contract"
            or (row_version == "m0b-v1" and row_contract_status != "complete")
        ):
            prompt["prompt_analysis_contract_status"] = "degraded_contract"
        elif (
            row_contract_status == "complete"
            and prompt.get("prompt_analysis_contract_status") != "degraded_contract"
        ):
            prompt["prompt_analysis_contract_status"] = "complete"
    return call_keys, response_previews, prompts, status_counts


def load_prompts_csv_contract(
    prompts_path: Path,
    *,
    required_prompt_ids: Sequence[str] = (),
) -> Tuple[Dict[str, Dict[str, Any]], str, List[str]]:
    """Load the current prompt metadata and validate the M0-B contract.

    07 publishes only run-scoped ``responses.jsonl`` runs, so an M0-B derived
    prompt snapshot must be anchored to the current execution cache.  The
    caller retains the documented pure-legacy raw-only exception, while any
    current contract is fail-closed when prompts.csv is absent or incomplete.
    """
    if not prompts_path.exists():
        return {}, "degraded_contract", ["prompts.csv 없음"]

    issues: List[str] = []
    prompts: Dict[str, Dict[str, Any]] = {}
    with prompts_path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        fieldnames = {
            str(field or "").strip()
            for field in (reader.fieldnames or [])
            if str(field or "").strip()
        }
        missing_headers = sorted(
            ({"prompt_id"} | set(PROMPT_ANALYSIS_FIELDS)) - fieldnames
        )
        if missing_headers:
            issues.append("필수 컬럼 누락: " + ", ".join(missing_headers))

        for row_number, row in enumerate(reader, start=2):
            if not any(str(value or "").strip() for value in row.values()):
                continue
            prompt_id = str(row.get("prompt_id") or "").strip()
            if not prompt_id:
                issues.append(f"{row_number}행 prompt_id 누락")
                continue
            if prompt_id in prompts:
                issues.append(f"prompt_id 중복: {prompt_id}")
                continue

            prompt = {
                "prompt_id": prompt_id,
                "category_code": (row.get("category_code") or "").strip(),
                "category": (row.get("category") or "").strip(),
                "subcategory": (
                    row.get("subcategory") or row.get("sub_angle") or ""
                ).strip(),
                "target_competitor": (row.get("target_competitor") or "").strip(),
                "prompt_text": (row.get("prompt_text") or "").strip(),
                "persona": (row.get("persona") or "").strip(),
                "change_note": (row.get("change_note") or "").strip(),
                **{
                    field: (row.get(field) or "").strip()
                    for field in PROMPT_ANALYSIS_FIELDS
                },
            }
            prompt["lang"] = str(prompt.get("lang") or "").lower()
            prompts[prompt_id] = prompt

            if not missing_headers:
                if prompt["lang"] not in VALID_PROMPT_LANGS:
                    issues.append(
                        f"{row_number}행 lang 오류: {prompt['lang'] or '(blank)'}"
                    )
                if str(prompt.get("is_longtail") or "").upper() not in VALID_LONGTAIL_VALUES:
                    issues.append(
                        f"{row_number}행 is_longtail 오류: "
                        f"{prompt.get('is_longtail') or '(blank)'}"
                    )

    if not prompts:
        issues.append("분석 메타데이터를 가진 prompt 행 없음")
    missing_prompt_ids = sorted(
        {
            str(prompt_id or "").strip()
            for prompt_id in required_prompt_ids
            if str(prompt_id or "").strip()
        }
        - set(prompts)
    )
    if missing_prompt_ids:
        issues.append(
            "현재 prompts.csv에서 raw prompt_id 누락: "
            + ", ".join(missing_prompt_ids)
        )

    status = "degraded_contract" if issues else "complete"
    for prompt in prompts.values():
        prompt["prompt_analysis_contract_status"] = status
    return prompts, status, issues


def load_prompts_csv(prompts_path: Path) -> Dict[str, Dict[str, Any]]:
    prompts, _status, _issues = load_prompts_csv_contract(prompts_path)
    return prompts


def build_prompts_snapshot(brand_root: Path, raw_prompts: Dict[str, Dict[str, Any]]) -> Tuple[List[Dict[str, Any]], str]:
    prompts_path = brand_root / "prompts.csv"
    prompts_csv, prompts_csv_contract_status, _contract_issues = (
        load_prompts_csv_contract(
            prompts_path,
            required_prompt_ids=raw_prompts.keys(),
        )
    )
    historical_raw_only = (
        not prompts_path.exists()
        and bool(raw_prompts)
        and not any(
            str(prompt.get("observation_contract_version") or "").strip()
            or str(prompt.get("prompt_analysis_contract_status") or "").strip()
            for prompt in raw_prompts.values()
        )
    )
    merged = dict(prompts_csv)
    for prompt_id, raw in raw_prompts.items():
        current = merged.get(prompt_id, {})
        if normalized_prompt_text(raw.get("prompt_text")):
            row = {**current, **raw}
        else:
            row = {**raw, **current}
        # Raw call fields are immutable run provenance.  Analysis metadata is
        # deliberately derived: a metadata-only prompts.csv correction must
        # win without rewriting or re-running the paid call.
        for field in PROMPT_CURRENT_ANALYSIS_FIELDS:
            if field in current:
                row[field] = current[field]
        merged[prompt_id] = row

    # A reused 03 run must not let an old complete envelope hide that today's
    # execution cache is missing the M0-B headers.  Apply the file-level status
    # to every snapshot row so build_plan can fail closed even for an empty or
    # partially matching prompts.csv.
    if (
        prompts_csv_contract_status == "degraded_contract"
        and not historical_raw_only
    ):
        for row in merged.values():
            row["prompt_analysis_contract_status"] = "degraded_contract"
    if raw_prompts and prompts_path.exists():
        source = "responses.jsonl+prompts.csv"
    elif raw_prompts:
        source = "responses.jsonl"
    elif prompts_csv:
        source = "prompts.csv"
    else:
        source = "none"
    rows = []
    for prompt_id in sorted(merged):
        row = dict(merged[prompt_id])
        row["prompt_text_hash"] = prompt_text_hash(row.get("prompt_text"))
        rows.append(row)
    return rows, source


def degraded_prompt_contract_ids(
    raw_prompts: Dict[str, Dict[str, Any]],
) -> List[str]:
    """Return prompts with an explicit degraded current or M0-B contract."""
    return sorted(
        prompt_id
        for prompt_id, prompt in raw_prompts.items()
        if (
            str(prompt.get("prompt_analysis_contract_status") or "").strip()
            == "degraded_contract"
            or (
                str(prompt.get("observation_contract_version") or "").strip()
                == "m0b-v1"
                and str(
                    prompt.get("prompt_analysis_contract_status") or ""
                ).strip()
                != "complete"
            )
        )
    )


def manifest_engines(manifest: Dict[str, Any]) -> List[str]:
    engines = manifest.get("engines") or {}
    if isinstance(engines, dict):
        values = [str(k).strip().lower() for k in engines.keys()]
    elif isinstance(engines, list):
        values = [str(v).strip().lower() for v in engines]
    else:
        values = []
    declared = set(values)
    return [engine for engine in ENGINE_ORDER if engine in declared]


def validate_manifest_engines(manifest: Dict[str, Any]) -> None:
    raw = manifest.get("engines") or {}
    values = list(raw.keys()) if isinstance(raw, dict) else raw if isinstance(raw, list) else []
    declared = {str(value).strip().lower() for value in values if str(value).strip()}
    unknown = sorted(declared - SUPPORTED_ENGINES)
    if unknown:
        fail(f"manifest.json에 지원하지 않는 엔진이 있습니다: {', '.join(unknown)}")
    if not declared:
        fail("manifest.json에 지원 엔진이 없습니다.")
    primary = str(manifest.get("primary_engine") or "").strip().lower()
    if primary and primary not in declared:
        fail(f"manifest primary_engine({primary})이 engines allowlist에 없습니다.")


def manifest_planned_calls(manifest: Dict[str, Any]) -> Optional[int]:
    engines = manifest.get("engines") or {}
    if not isinstance(engines, dict):
        return None
    total = 0
    found = False
    for info in engines.values():
        if isinstance(info, dict) and info.get("planned_calls") is not None:
            planned = to_int(info.get("planned_calls"))
            if planned is not None:
                total += planned
                found = True
    return total if found else None


def allowed_parsed_csvs(
    results_dir: Path,
    manifest: Dict[str, Any],
    run_dir: Optional[Path] = None,
) -> List[Path]:
    paths: List[Path] = []
    strict_run = bool(run_dir) and has_run_scoped_all_contract(manifest)
    run_primary = run_dir / "parsed_results.csv" if run_dir else None
    if run_primary and run_primary.is_file():
        paths.append(run_primary)
    elif not strict_run and (results_dir / "parsed_results.csv").is_file():
        paths.append(results_dir / "parsed_results.csv")
    names = ["parsed_results_all.csv"]
    names.extend(f"parsed_results_{engine}.csv" for engine in manifest_engines(manifest))
    for name in names:
        run_path = run_dir / name if run_dir else None
        results_path = results_dir / name
        if run_path and run_path.is_file():
            paths.append(run_path)
        elif not strict_run and results_path.is_file():
            paths.append(results_path)
    return paths


def parsed_db_sources(
    results_dir: Path,
    manifest: Dict[str, Any],
    allowed_paths: Sequence[Path],
) -> List[Path]:
    allowed_by_name = {path.name: path for path in allowed_paths}
    all_path = allowed_by_name.get("parsed_results_all.csv")
    if all_path and "engine" in csv_header(all_path):
        return [all_path]

    single_engine = []
    for engine in manifest_engines(manifest):
        p = allowed_by_name.get(f"parsed_results_{engine}.csv")
        if p:
            single_engine.append(p)
    if single_engine:
        return single_engine

    primary = allowed_by_name.get("parsed_results.csv")
    return [primary] if primary else []


def validate_parsed_run_provenance(
    paths: Sequence[Path],
    manifest_path: Path,
    manifest: Dict[str, Any],
    response_previews: Dict[Tuple[str, str, str], Tuple[str, str]],
    raw_call_keys: Dict[Tuple[str, str, str], str],
) -> None:
    manifest_mtime = manifest_path.stat().st_mtime
    strict_run = has_run_scoped_all_contract(manifest)
    selected_run_id = str(manifest.get("run_id") or manifest_path.parent.name).strip()
    for path in paths:
        if path.stat().st_mtime + 1.0 < manifest_mtime:
            fail(f"{path}가 선택 run manifest보다 오래되었습니다. 04/rebuild를 해당 run으로 다시 실행하세요.")
        rows = read_csv_rows(path)
        if strict_run:
            raw_engine_paths = manifest_raw_engine_paths(
                manifest_path.parent, manifest
            )
            if path.name == "parsed_results_all.csv":
                expected_raw_path = manifest_raw_all_path(
                    manifest_path.parent, manifest
                )
                fallback_engine = ""
            elif path.name == "parsed_results.csv":
                fallback_engine = str(
                    manifest.get("primary_engine") or ""
                ).strip().lower()
                expected_raw_path = raw_engine_paths.get(fallback_engine)
            else:
                fallback_engine = (
                    path.stem.removeprefix("parsed_results_").strip().lower()
                )
                expected_raw_path = raw_engine_paths.get(fallback_engine)
            if expected_raw_path is None:
                fail(
                    f"{path}에 대응하는 선택 run raw success view가 없습니다."
                )
            expected_rows = read_json(expected_raw_path)
            if not isinstance(expected_rows, list):
                fail(f"{expected_raw_path}는 JSON 배열이어야 합니다.")

            def identity(
                row: Dict[str, Any],
                engine_fallback: str = "",
            ) -> Tuple[str, str, str]:
                return (
                    str(row.get("prompt_id") or "").strip(),
                    str(row.get("engine") or engine_fallback).strip().lower(),
                    str(row.get("run_number") or "").strip(),
                )

            expected_identities = [
                identity(row, fallback_engine)
                for row in expected_rows
                if isinstance(row, dict)
            ]
            parsed_identities = [
                identity(row, fallback_engine) for row in rows
            ]
            if (
                len(expected_identities) != len(expected_rows)
                or any(not all(key) for key in expected_identities)
                or len(set(expected_identities)) != len(expected_identities)
            ):
                fail(f"{expected_raw_path} raw success identity 계약이 잘못되었습니다.")
            if len(set(parsed_identities)) != len(parsed_identities):
                fail(f"{path} parsed identity가 중복되었습니다.")
            if set(parsed_identities) != set(expected_identities):
                missing = len(set(expected_identities) - set(parsed_identities))
                extra = len(set(parsed_identities) - set(expected_identities))
                fail(
                    f"{path} parsed/raw success identity 집합 불일치: "
                    f"missing={missing}, extra={extra}"
                )
        if not rows:
            continue
        matched = 0
        for row in rows:
            prompt_id = str(row.get("prompt_id") or "").strip()
            run_number = to_int(row.get("run_number"))
            if not prompt_id or run_number is None:
                continue
            engine = infer_engine(row, path, manifest)
            key = (prompt_id, engine, str(run_number))
            expected = response_previews.get(key)
            actual = str(row.get("response_preview") or "")
            if expected is not None and actual in expected:
                matched += 1
            if strict_run:
                row_run_id = str(row.get("run_id") or "").strip()
                if row_run_id != selected_run_id:
                    fail(
                        f"{path} run_id가 선택 run과 다릅니다: "
                        f"{row_run_id!r} != {selected_run_id!r}"
                    )
                expected_call_key = raw_call_keys.get(key)
                row_call_key = str(row.get("call_key") or "").strip()
                if not expected_call_key or row_call_key != expected_call_key:
                    fail(
                        f"{path} call_key가 선택 run responses.jsonl과 다릅니다: "
                        f"{row_call_key!r}"
                    )
        match_rate = matched / len(rows)
        minimum_match_rate = 1.0 if strict_run else 0.95
        if match_rate < minimum_match_rate:
            fail(
                f"{path} response_preview가 선택 run responses.jsonl과 일치하지 않습니다: "
                f"{matched}/{len(rows)} ({match_rate * 100:.1f}%). stale parsed/dashboard 가능성이 있습니다."
            )


def select_run_bound_parsed_csvs(
    results_dir: Path,
    run_dir: Path,
    manifest_path: Path,
    manifest: Dict[str, Any],
    response_previews: Dict[Tuple[str, str, str], Tuple[str, str]],
    raw_call_keys: Dict[Tuple[str, str, str], str],
) -> Tuple[List[Path], List[str]]:
    selected: List[Path] = []
    warnings: List[str] = []
    for path in allowed_parsed_csvs(results_dir, manifest, run_dir):
        try:
            validate_parsed_run_provenance(
                [path],
                manifest_path,
                manifest,
                response_previews,
                raw_call_keys,
            )
        except SystemExit as exc:
            warnings.append(f"stale parsed 제외: {path.name}: {exc}")
            continue
        selected.append(path)
    return selected, warnings


def infer_engine(row: Dict[str, str], source_path: Path, manifest: Dict[str, Any]) -> str:
    row_engine = (row.get("engine") or "").strip().lower()
    if row_engine:
        return row_engine

    stem = source_path.stem
    prefix = "parsed_results_"
    if stem.startswith(prefix):
        suffix = stem[len(prefix) :].strip().lower()
        if suffix in SUPPORTED_ENGINES:
            return suffix
        if suffix == "all":
            engines = manifest_engines(manifest)
            if len(engines) == 1:
                return engines[0]
            raise RuntimeError(f"{source_path.name}에 engine 컬럼이 없어 엔진을 확정할 수 없습니다.")

    primary_engine = str(manifest.get("primary_engine") or "").strip().lower()
    if primary_engine:
        return primary_engine
    engines = manifest_engines(manifest)
    if len(engines) == 1:
        return engines[0]
    raise RuntimeError(f"{source_path.name} 행에 engine 컬럼이 없어 엔진을 확정할 수 없습니다.")


def build_prompt_result_rows(
    brand_slug: str,
    run_id: str,
    responses_storage_key: str,
    parsed_sources: Sequence[Path],
    manifest: Dict[str, Any],
    raw_call_keys: Dict[Tuple[str, str, str], str],
    prompt_hashes: Dict[str, Optional[str]],
) -> Tuple[List[Dict[str, Any]], int, int]:
    rows: List[Dict[str, Any]] = []
    seen: set[Tuple[str, str, int]] = set()
    source_row_count = 0
    duplicate_count = 0

    for source in parsed_sources:
        for csv_row in read_csv_rows(source):
            source_row_count += 1
            prompt_id = str(csv_row.get("prompt_id") or "").strip()
            run_number = to_int(csv_row.get("run_number"))
            if not prompt_id or run_number is None:
                raise RuntimeError(f"{source.name}에 prompt_id/run_number가 없는 행이 있습니다.")
            engine = infer_engine(csv_row, source, manifest)
            dedupe_key = (prompt_id, engine, run_number)
            if dedupe_key in seen:
                duplicate_count += 1
                continue
            seen.add(dedupe_key)

            call_key = raw_call_keys.get((prompt_id, engine, str(run_number)))
            raw_ref = {
                "storage_key": responses_storage_key,
                "parsed_source": source.name,
            }
            if call_key:
                raw_ref["call_key"] = call_key

            payload = dict(csv_row)
            payload["parsed_source"] = source.name
            payload["prompt_text_hash"] = prompt_hashes.get(prompt_id)
            rows.append(
                {
                    "run_id": run_id,
                    "brand_slug": brand_slug,
                    "prompt_id": prompt_id,
                    "engine": engine,
                    "run_number": run_number,
                    "category_code": csv_row.get("category_code") or None,
                    "category": csv_row.get("category") or None,
                    "subcategory": csv_row.get("subcategory") or None,
                    "target_competitor": csv_row.get("target_competitor") or None,
                    "surfacing_outcome": csv_row.get("surfacing_outcome") or None,
                    "h2h_verdict": csv_row.get("h2h_verdict") or None,
                    "our_brand_recommended": yn_to_bool(csv_row.get("our_brand_recommended")),
                    "our_brand_rank": to_int(csv_row.get("our_brand_rank")),
                    "evasion": yn_to_bool(csv_row.get("evasion")),
                    "off_topic": yn_to_bool(csv_row.get("off_topic")),
                    "insufficient_info": yn_to_bool(csv_row.get("insufficient_info")),
                    "cited_domains": parse_domains(csv_row.get("cited_domains")),
                    "prompt_text_hash": prompt_hashes.get(prompt_id),
                    "raw_ref": raw_ref,
                    "payload": payload,
                }
            )
    return rows, source_row_count, duplicate_count


def scope_from_dashboard_dir(path: Path) -> str:
    if path.name == "dashboard":
        return "primary"
    return path.name.removeprefix("dashboard_") or "primary"


def allowed_dashboard_scopes(manifest: Dict[str, Any]) -> List[str]:
    return ["primary", "all", *manifest_engines(manifest)]


def expected_dashboard_scopes(
    run_dir: Path,
    manifest: Dict[str, Any],
) -> List[str]:
    if not has_run_scoped_all_contract(manifest):
        return ["primary"]
    expected = ["primary", "all"]
    for engine, raw_path in manifest_raw_engine_paths(run_dir, manifest).items():
        try:
            rows = read_json(raw_path)
        except (OSError, json.JSONDecodeError):
            fail(f"{raw_path} engine raw 성공 뷰를 읽을 수 없습니다.")
        if not isinstance(rows, list):
            fail(f"{raw_path} engine raw 성공 뷰는 JSON 배열이어야 합니다.")
        if rows:
            expected.append(engine)
    return list(dict.fromkeys(expected))


def dashboard_dir_for_scope(results_dir: Path, scope: str) -> Path:
    return results_dir / ("dashboard" if scope == "primary" else f"dashboard_{scope}")


def selected_dashboard_dirs(
    results_dir: Path,
    manifest: Dict[str, Any],
    run_dir: Optional[Path] = None,
) -> List[Path]:
    dirs = []
    strict_run = bool(run_dir) and has_run_scoped_all_contract(manifest)
    for scope in allowed_dashboard_scopes(manifest):
        run_path = (
            run_dir / ("dashboard" if scope == "primary" else f"dashboard_{scope}")
            if run_dir
            else None
        )
        if run_path and (run_path / "summary.json").is_file():
            path: Optional[Path] = run_path
        elif strict_run:
            path = None
        else:
            path = dashboard_dir_for_scope(results_dir, scope)
        if path is not None and path.is_dir() and (path / "summary.json").is_file():
            dirs.append(path)
    return dirs


def dashboard_manifest_files(
    dashboard_dir: Path,
    allowed_parsed: Sequence[Path],
    allowed_raw: Sequence[Path] = (),
) -> List[Path]:
    manifest_path = dashboard_dir / DASHBOARD_MANIFEST_NAME
    if not manifest_path.exists():
        fail(
            f"{manifest_path}가 없습니다. stale dashboard publish를 막기 위해 같은 --parsed 입력으로 "
            "05와 06을 다시 실행하세요."
        )
    manifest = read_json(manifest_path)
    if manifest.get("schema_version") != "dashboard_artifacts_v1":
        fail(f"지원하지 않는 dashboard manifest 형식입니다: {manifest_path}")

    source = manifest.get("source") or {}
    source_name = str(source.get("name") or "").strip()
    allowed_by_name = {path.name: path for path in allowed_parsed}
    source_path = allowed_by_name.get(source_name)
    if source_path is None:
        fail(f"{manifest_path} source가 선택 run manifest allowlist 밖입니다: {source_name!r}")
    if str(source.get("sha256") or "") != file_hash(source_path):
        fail(f"{manifest_path} source hash가 현재 {source_path.name}과 다릅니다. 05/06을 다시 실행하세요.")
    raw_source = source.get("raw")
    if isinstance(raw_source, dict):
        raw_name = str(raw_source.get("name") or "").strip()
        raw_hash = str(raw_source.get("sha256") or "").strip()
        raw_matches = [
            path for path in allowed_raw
            if path.name == raw_name and file_hash(path) == raw_hash
        ]
        if not raw_matches:
            fail(
                f"{manifest_path} raw source가 선택 run manifest allowlist와 일치하지 않습니다: "
                f"{raw_name!r}"
            )
    trace_raw_source = source.get("trace_raw")
    if isinstance(trace_raw_source, dict):
        trace_name = str(trace_raw_source.get("name") or "").strip()
        trace_hash = str(trace_raw_source.get("sha256") or "").strip()
        trace_matches = [
            path for path in allowed_raw
            if path.name == trace_name and file_hash(path) == trace_hash
        ]
        if not trace_matches:
            fail(
                f"{manifest_path} trace raw source가 선택 run manifest allowlist와 "
                f"일치하지 않습니다: {trace_name!r}"
            )

    artifacts: Dict[str, Path] = {}
    for item in manifest.get("artifacts") or []:
        if not isinstance(item, dict):
            fail(f"{manifest_path} artifacts 항목 형식이 잘못되었습니다.")
        name = str(item.get("path") or "").strip()
        if name not in DASHBOARD_ALLOWED_FILES or Path(name).name != name:
            fail(f"{manifest_path}에 허용되지 않은 dashboard artifact가 있습니다: {name!r}")
        path = dashboard_dir / name
        if not path.is_file():
            fail(f"{manifest_path}가 선언한 파일이 없습니다: {path}")
        if str(item.get("sha256") or "") != file_hash(path):
            fail(f"{manifest_path} artifact hash가 현재 파일과 다릅니다: {path}")
        artifacts[name] = path

    missing = sorted(DASHBOARD_REQUIRED_FILES - set(artifacts))
    if missing:
        fail(f"{manifest_path} 필수 artifact allowlist 누락: {', '.join(missing)}")
    return [artifacts[name] for name in sorted(artifacts)]


def card_by_code(summary: Dict[str, Any], code: str) -> Dict[str, Any]:
    block = summary.get(code.lower())
    if isinstance(block, dict) and block:
        return block
    for card in summary.get("category_cards") or []:
        if str(card.get("category_code") or "").upper() == code:
            return card
    return {}


def build_metric_rows(
    brand_slug: str,
    run_id: str,
    dashboard_artifacts: Dict[Path, Sequence[Path]],
) -> Tuple[List[Dict[str, Any]], List[str]]:
    metric_rows: List[Dict[str, Any]] = []
    scopes: List[str] = []
    for dashboard_dir, artifact_paths in dashboard_artifacts.items():
        scope = scope_from_dashboard_dir(dashboard_dir)
        allowed_names = {path.name for path in artifact_paths}
        summary_path = dashboard_dir / "summary.json"
        summary = read_json(summary_path)
        csv_blocks: Dict[str, List[Dict[str, str]]] = {}
        for name in PAYLOAD_CSV_BLOCKS:
            p = dashboard_dir / name
            if name in allowed_names:
                csv_blocks[Path(name).stem] = read_csv_rows(p)
        json_blocks: Dict[str, Any] = {}
        for name in DASHBOARD_JSON_BLOCKS:
            p = dashboard_dir / name
            if name in allowed_names:
                json_blocks[Path(name).stem] = read_json(p)

        cards = summary.get("category_cards") or csv_blocks.get("category_cards") or []
        n_calls = sum(to_int(card.get("total_rows")) or 0 for card in cards if isinstance(card, dict))
        neutral = card_by_code(summary, "NEUTRAL")
        brand_only = card_by_code(summary, "BRAND_ONLY")
        comp_only = card_by_code(summary, "COMP_ONLY")
        neutral_count = to_int(neutral.get("primary_metric_count"))
        neutral_denom = to_int(neutral.get("primary_metric_denom"))
        wilson_low, wilson_high = wilson_ci95_pct(neutral_count, neutral_denom)

        payload = {
            "summary": summary,
            "csv": csv_blocks,
            "json": json_blocks,
            "source_dir": dashboard_dir.name,
        }
        metric_rows.append(
            {
                "run_id": run_id,
                "brand_slug": brand_slug,
                "scope": scope,
                "n_calls": n_calls or None,
                "brand_only_rate": to_float(brand_only.get("primary_metric_value")),
                "positive_rate": to_float(brand_only.get("primary_metric_value")),
                "comp_only_rate": to_float(comp_only.get("primary_metric_value")),
                "neutral_rate": to_float(neutral.get("primary_metric_value")),
                "insufficient_info_rate": to_float(summary.get("insufficient_info_rate")),
                "wilson_low": wilson_low,
                "wilson_high": wilson_high,
                "payload": payload,
            }
        )
        scopes.append(scope)
    return metric_rows, scopes


def dashboard_upload_items(
    brand_slug: str,
    run_id: str,
    dashboard_artifacts: Dict[Path, Sequence[Path]],
) -> List[UploadItem]:
    base = f"{ARTIFACT_PREFIX}/{brand_slug}/runs/{run_id}"
    items: List[UploadItem] = []
    for dashboard_dir, artifact_paths in dashboard_artifacts.items():
        scope = scope_from_dashboard_dir(dashboard_dir)
        for path in artifact_paths:
            if path.suffix == ".csv":
                kind = "parsed_csv"
            elif path.name in DASHBOARD_JSON_BLOCKS:
                kind = "ranking_json"
            else:
                kind = "summary_json"
            items.append(UploadItem(kind, path, f"{base}/dashboard/{scope}/{path.name}"))
        manifest_path = dashboard_dir / DASHBOARD_MANIFEST_NAME
        items.append(UploadItem("summary_json", manifest_path, f"{base}/dashboard/{scope}/{DASHBOARD_MANIFEST_NAME}"))
    return items


def validate_results_raw(path: Path, run_id: str, known_call_keys: Sequence[str]) -> None:
    try:
        rows = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        fail(f"{path} raw JSON 검증 실패: {exc}")
    if not isinstance(rows, list):
        fail(f"{path}는 JSON 배열이어야 합니다.")
    allowed_keys = {key for key in known_call_keys if key}
    bound_rows = 0
    for row in rows:
        if not isinstance(row, dict):
            fail(f"{path}에 객체가 아닌 raw row가 있습니다.")
        row_run_id = str(row.get("run_id") or "").strip()
        if row_run_id and row_run_id != run_id:
            fail(f"{path}에 다른 run_id raw row가 있습니다: {row_run_id}")
        call_key = str(row.get("call_key") or "").strip()
        if call_key and call_key not in allowed_keys:
            fail(f"{path} call_key가 선택 run responses.jsonl에 없습니다: {call_key}")
        if row_run_id == run_id or (call_key and call_key in allowed_keys):
            bound_rows += 1
    if rows and bound_rows / len(rows) < 0.95:
        fail(f"{path} raw rows를 선택 run에 귀속할 수 없습니다: {bound_rows}/{len(rows)}")


def selected_results_raw_files(
    results_dir: Path,
    run_id: str,
    raw_call_keys: Dict[Tuple[str, str, str], str],
) -> Tuple[List[Path], List[str]]:
    selected: List[Path] = []
    warnings: List[str] = []
    for name in RESULT_RAW_COMPAT_NAMES:
        path = results_dir / name
        if not path.is_file():
            continue
        try:
            validate_results_raw(path, run_id, list(raw_call_keys.values()))
        except SystemExit as exc:
            warnings.append(f"stale raw 제외: {path.name}: {exc}")
            continue
        selected.append(path)
    return selected, warnings


def selected_run_level_files(
    results_dir: Path,
    manifest_path: Path,
    run_id: str,
    run_dir: Optional[Path] = None,
    manifest: Optional[Dict[str, Any]] = None,
) -> Tuple[List[Path], List[str]]:
    manifest_mtime = manifest_path.stat().st_mtime
    latest_path = results_dir / "latest_run.txt"
    latest_run_id = latest_path.read_text(encoding="utf-8").strip() if latest_path.exists() else ""
    paths: List[Path] = []
    warnings: List[str] = []
    for name in RUN_LEVEL_JSON_FILES:
        run_path: Optional[Path] = None
        if run_dir is not None:
            artifacts = (manifest or {}).get("artifacts") or {}
            relative = artifacts.get(name.removesuffix(".json"))
            if relative:
                run_path = safe_run_artifact_path(
                    run_dir, relative, name.removesuffix(".json")
                )
            else:
                candidate = run_dir / name
                if candidate.is_file():
                    run_path = candidate
        if run_path is not None and run_path.is_file():
            try:
                payload = read_json(run_path)
            except (OSError, json.JSONDecodeError):
                warnings.append(f"run-level artifact 제외(파싱 실패): {run_path.name}")
                continue
            artifact_run_id = str(payload.get("run_id") or "").strip()
            if artifact_run_id and artifact_run_id != run_id:
                warnings.append(
                    f"stale run-level artifact 제외: {run_path.name} "
                    f"run_id={artifact_run_id}"
                )
                continue
            paths.append(run_path)
            continue
        path = results_dir / name
        if not path.is_file() or path.stat().st_mtime + 0.001 < manifest_mtime:
            continue
        try:
            payload = read_json(path)
        except (OSError, json.JSONDecodeError):
            warnings.append(f"run-level artifact 제외(파싱 실패): {path.name}")
            continue
        artifact_run_id = str(payload.get("run_id") or "").strip()
        if artifact_run_id and artifact_run_id != run_id:
            warnings.append(f"stale run-level artifact 제외: {path.name} run_id={artifact_run_id}")
            continue
        if not artifact_run_id and latest_run_id != run_id:
            warnings.append(f"run 귀속 없는 artifact 제외(과거 run publish): {path.name}")
            continue
        paths.append(path)
    return paths, warnings


def build_upload_items(
    brand_slug: str,
    run_id: str,
    run_dir: Path,
    responses_path: Path,
    manifest: Dict[str, Any],
    allowed_parsed: Sequence[Path],
    raw_compat_paths: Sequence[Path],
    run_level_paths: Sequence[Path],
    dashboard_artifacts: Dict[Path, Sequence[Path]],
) -> List[UploadItem]:
    base = f"{ARTIFACT_PREFIX}/{brand_slug}/runs/{run_id}"
    items: List[UploadItem] = []

    required = [
        ("raw_jsonl", responses_path, f"{base}/responses.jsonl"),
        ("run_manifest", run_dir / "manifest.json", f"{base}/manifest.json"),
    ]
    for kind, path, key in required:
        if path.exists():
            items.append(UploadItem(kind, path, key))

    for path in allowed_parsed:
        items.append(UploadItem("parsed_csv", path, f"{base}/{path.name}"))

    run_raw_all = manifest_raw_all_path(run_dir, manifest)
    if run_raw_all:
        items.append(UploadItem("raw_json", run_raw_all, f"{base}/raw_all.json"))
    raw_engine_paths = manifest_raw_engine_paths(run_dir, manifest)
    for engine, path in raw_engine_paths.items():
        items.append(UploadItem("raw_json", path, f"{base}/raw_{engine}.json"))
    primary_engine = str(manifest.get("primary_engine") or "").strip().lower()
    primary_raw = raw_engine_paths.get(primary_engine)
    if primary_raw:
        items.append(
            UploadItem("raw_json", primary_raw, f"{base}/raw_responses.json")
        )
    for path in raw_compat_paths:
        if run_raw_all and path.name == "raw_all.json":
            continue
        if primary_raw and path.name == "raw_responses.json":
            continue
        items.append(UploadItem("raw_json", path, f"{base}/{path.name}"))

    for path in run_level_paths:
        kind = {
            "citation_pages.json": "citation_pages",
            "audit_metadata.json": "audit_metadata",
            "citation_trend.json": "citation_trend",
        }[path.name]
        items.append(UploadItem(kind, path, f"{base}/{path.name}"))

    items.extend(dashboard_upload_items(brand_slug, run_id, dashboard_artifacts))

    unique: Dict[str, UploadItem] = {}
    for item in items:
        unique[item.storage_key] = item
    return list(unique.values())


def dashboard_preflight_warnings(dashboard_artifacts: Dict[Path, Sequence[Path]]) -> List[str]:
    warnings: List[str] = []
    for dashboard_dir, artifact_paths in dashboard_artifacts.items():
        names = {path.name for path in artifact_paths}
        missing = [name for name in DASHBOARD_JSON_BLOCKS if name not in names]
        if missing:
            warnings.append(
                f"{dashboard_dir}에 브랜드 랭킹 JSON 누락: {', '.join(missing)}. "
                "06_brand_ranking.py 실행 여부를 확인하세요."
            )
    return warnings


def build_report_file_rows(brand_slug: str, run_id: str, upload_items: Sequence[UploadItem]) -> List[Dict[str, Any]]:
    rows: List[Dict[str, Any]] = []
    for item in upload_items:
        rows.append(
            {
                "brand_slug": brand_slug,
                "run_id": run_id,
                "kind": item.kind,
                "storage_bucket": ARTIFACT_BUCKET,
                "storage_key": item.storage_key,
                "bytes": item.path.stat().st_size,
                "content_hash": file_hash(item.path),
            }
        )
    return rows


def verify_planned_upload_files(plan: PublishPlan) -> None:
    """Fail closed if any source changed after the publish plan was built."""
    expected = {
        str(row["storage_key"]): (
            int(row.get("bytes") or 0),
            str(row.get("content_hash") or ""),
        )
        for row in plan.report_file_rows
    }
    for item in plan.upload_items:
        planned = expected.get(item.storage_key)
        if planned is None:
            raise RuntimeError(
                f"publish plan report_files에 upload source가 없습니다: {item.storage_key}"
            )
        try:
            actual = (item.path.stat().st_size, file_hash(item.path))
        except OSError as exc:
            raise RuntimeError(
                f"publish plan 이후 source가 유실되었습니다: {item.path}"
            ) from exc
        if actual != planned:
            raise RuntimeError(
                "publish plan 이후 source가 변경되었습니다. 같은 run의 03~06 실행을 "
                f"중지한 뒤 plan부터 다시 만드세요: {item.path}"
            )


def build_config_snapshot(
    *,
    brand_slug: str,
    brand: Dict[str, Any],
    manifest: Dict[str, Any],
    prompts: List[Dict[str, Any]],
    prompts_source: str,
    parsed_sources: Sequence[Path],
    raw_status_counts: Dict[str, int],
) -> Dict[str, Any]:
    classifier_spec_path = Path(brand.get("_brand_root", "")) / "results" / "classifier_spec.json"
    classifier_spec = read_json(classifier_spec_path) if classifier_spec_path.exists() else None
    return {
        "publish_schema_version": PUBLISH_SCHEMA_VERSION,
        "brand_slug": brand_slug,
        "brand": {k: v for k, v in brand.items() if not k.startswith("_")},
        "config_sources": brand.get("_config_sources") or {"mode": "file", "brand_config": "file"},
        "competitors": brand.get("competitors") or [],
        "prompts_source": prompts_source,
        "prompts": prompts,
        "engines": manifest.get("engines") or {},
        "manifest_schema_version": manifest.get("schema_version"),
        "manifest": manifest,
        "parse_version": PARSE_VERSION,
        "classifier_spec": classifier_spec,
        "parsed_sources": [p.name for p in parsed_sources],
        "raw_status_counts": raw_status_counts,
        "captured_at": utc_now(),
    }


def build_plan(args: argparse.Namespace) -> PublishPlan:
    brand_path = brand_config_path(args.brand)
    brand_root = brand_path.parent
    results_dir = brand_root / "results"
    if not results_dir.exists():
        fail(f"{results_dir}가 없습니다. 03~05 산출물을 먼저 생성하세요.")

    run_id = resolve_run_id(results_dir, args.run_id)
    run_dir, responses_path, manifest_path, manifest = ensure_run_artifacts(results_dir, run_id)
    if str(manifest.get("run_id") or "") and str(manifest.get("run_id")) != run_id:
        fail(f"manifest.json run_id({manifest.get('run_id')})와 요청 run_id({run_id})가 다릅니다.")
    validate_manifest_engines(manifest)
    if has_run_scoped_all_contract(manifest):
        status = str(manifest.get("status") or "").strip().lower()
        if status not in {"complete", "partial"}:
            fail(
                "완료되지 않은 modern audit run은 publish할 수 없습니다: "
                f"status={status or '(blank)'}"
            )
        if bool(manifest.get("interrupted")):
            fail("interrupted=true audit run은 publish할 수 없습니다.")

    brand = load_brand_config(str(brand_path))
    if (brand.get("_config_sources") or {}).get("skeleton_db") and not getattr(args, "force", False):
        fail(
            "Supabase effective config가 뼈대 상태입니다 "
            "(brand_keywords=0, competitors=0). 설정 시딩 후 publish 하세요. "
            "정말로 진행하려면 --force를 사용하세요."
        )
    brand["_brand_root"] = str(brand_root)
    brand_slug = str(brand.get("brand_slug") or brand_root.name).strip()
    brand_name = str(brand.get("brand_name") or brand_slug)
    brand_row = build_brand_row(brand_slug, brand)

    responses_storage_key = f"{ARTIFACT_PREFIX}/{brand_slug}/runs/{run_id}/responses.jsonl"
    raw_call_keys, response_previews, raw_prompts, raw_status_counts = load_responses_index(responses_path)
    raw_degraded_prompt_ids = degraded_prompt_contract_ids(raw_prompts)
    prompts, prompts_source = build_prompts_snapshot(brand_root, raw_prompts)
    snapshot_prompts = {
        str(prompt.get("prompt_id") or "").strip(): prompt
        for prompt in prompts
        if str(prompt.get("prompt_id") or "").strip()
    }
    degraded_prompt_ids = sorted(
        set(raw_degraded_prompt_ids)
        | set(degraded_prompt_contract_ids(snapshot_prompts))
    )
    if degraded_prompt_ids:
        preview = ", ".join(degraded_prompt_ids[:5])
        suffix = " ..." if len(degraded_prompt_ids) > 5 else ""
        fail(
            "M0-B intent 계약이 저하된 신규 run은 고객 publish할 수 없습니다: "
            f"{preview}{suffix}. 0012_prompt_intent_contract.sql 적용 및 prompts export 후 "
            "새 run으로 다시 측정하세요."
        )
    prompt_hashes = {
        str(row.get("prompt_id") or "").strip(): row.get("prompt_text_hash")
        for row in prompts
        if str(row.get("prompt_id") or "").strip()
    }
    allowed_parsed, provenance_warnings = select_run_bound_parsed_csvs(
        results_dir,
        run_dir,
        manifest_path,
        manifest,
        response_previews,
        raw_call_keys,
    )
    parsed_sources = parsed_db_sources(results_dir, manifest, allowed_parsed)
    if not parsed_sources:
        fail(f"{results_dir}/parsed_results*.csv를 찾을 수 없습니다. 04_parse_responses.py를 먼저 실행하세요.")
    prompt_rows, prompt_source_rows, duplicate_count = build_prompt_result_rows(
        brand_slug,
        run_id,
        responses_storage_key,
        parsed_sources,
        manifest,
        raw_call_keys,
        prompt_hashes,
    )
    raw_match_count = sum(1 for row in prompt_rows if (row.get("raw_ref") or {}).get("call_key"))
    raw_match_rate = raw_match_count / len(prompt_rows) if prompt_rows else 1.0

    raw_compat_paths, raw_warnings = selected_results_raw_files(results_dir, run_id, raw_call_keys)
    run_level_paths, run_level_warnings = selected_run_level_files(
        results_dir,
        manifest_path,
        run_id,
        run_dir,
        manifest,
    )
    run_raw_all = manifest_raw_all_path(run_dir, manifest)
    allowed_raw = [
        responses_path,
        *([run_raw_all] if run_raw_all else []),
        *manifest_raw_engine_paths(run_dir, manifest).values(),
        *raw_compat_paths,
    ]
    dashboard_dirs = selected_dashboard_dirs(results_dir, manifest, run_dir)
    if has_run_scoped_all_contract(manifest):
        expected_scopes = set(expected_dashboard_scopes(run_dir, manifest))
        actual_scopes = {scope_from_dashboard_dir(path) for path in dashboard_dirs}
        missing_scopes = sorted(expected_scopes - actual_scopes)
        if missing_scopes:
            fail(
                "선택 run의 dashboard scope가 누락되었습니다: "
                + ", ".join(missing_scopes)
            )
    primary_dashboard = next((path for path in dashboard_dirs if scope_from_dashboard_dir(path) == "primary"), None)
    if primary_dashboard is None:
        fail("선택 run의 primary dashboard 산출물이 없습니다. 05/06을 해당 run으로 실행하세요.")
    dashboard_artifacts: Dict[Path, Sequence[Path]] = {}
    dashboard_warnings: List[str] = []
    for dashboard_dir in dashboard_dirs:
        try:
            dashboard_artifacts[dashboard_dir] = dashboard_manifest_files(
                dashboard_dir,
                allowed_parsed,
                allowed_raw,
            )
        except SystemExit as exc:
            if (
                dashboard_dir == primary_dashboard
                or has_run_scoped_all_contract(manifest)
            ):
                raise
            dashboard_warnings.append(f"stale dashboard scope 제외: {dashboard_dir.name}: {exc}")
    if has_run_scoped_all_contract(manifest):
        validated_scopes = {
            scope_from_dashboard_dir(path) for path in dashboard_artifacts
        }
        missing_validated_scopes = sorted(expected_scopes - validated_scopes)
        if missing_validated_scopes:
            fail(
                "선택 run의 검증된 dashboard scope가 누락되었습니다: "
                + ", ".join(missing_validated_scopes)
            )
    warnings = [
        *provenance_warnings,
        *raw_warnings,
        *run_level_warnings,
        *dashboard_warnings,
        *dashboard_preflight_warnings(dashboard_artifacts),
    ]
    metric_rows, metric_scopes = build_metric_rows(brand_slug, run_id, dashboard_artifacts)
    upload_items = build_upload_items(
        brand_slug,
        run_id,
        run_dir,
        responses_path,
        manifest,
        allowed_parsed,
        raw_compat_paths,
        run_level_paths,
        dashboard_artifacts,
    )
    report_rows = build_report_file_rows(brand_slug, run_id, upload_items)

    calls_done = raw_status_counts.get("success", 0)
    calls_failed = sum(v for k, v in raw_status_counts.items() if k != "success")
    config_snapshot = build_config_snapshot(
        brand_slug=brand_slug,
        brand=brand,
        manifest=manifest,
        prompts=prompts,
        prompts_source=prompts_source,
        parsed_sources=parsed_sources,
        raw_status_counts=raw_status_counts,
    )
    content_hash = stable_json_hash({
        "brand": brand_row,
        "reports": report_rows,
        "prompt_results": prompt_rows,
        "run_metrics": metric_rows,
    })
    config_snapshot["publish_content_hash"] = content_hash
    audit_row = {
        "run_id": run_id,
        "brand_slug": brand_slug,
        "status": "publishing",
        "trigger": args.trigger,
        "engines": manifest_engines(manifest),
        "config_snapshot": config_snapshot,
        "parse_version": PARSE_VERSION,
        "schema_version": manifest.get("schema_version"),
        "calls_planned": manifest_planned_calls(manifest),
        "calls_done": calls_done,
        "calls_failed": calls_failed,
        "published_at": None,
        "failed_at": None,
        "error_message": None,
        "notes": args.notes,
    }

    return PublishPlan(
        brand_slug=brand_slug,
        brand_name=brand_name,
        brand_root=brand_root,
        results_dir=results_dir,
        run_id=run_id,
        run_dir=run_dir,
        manifest=manifest,
        responses_storage_key=responses_storage_key,
        upload_items=upload_items,
        report_file_rows=report_rows,
        prompt_result_rows=prompt_rows,
        prompt_source_files=[p.name for p in parsed_sources],
        prompt_source_row_count=prompt_source_rows,
        prompt_duplicate_count=duplicate_count,
        raw_match_count=raw_match_count,
        raw_match_rate=raw_match_rate,
        metric_rows=metric_rows,
        metric_scopes=metric_scopes,
        audit_row=audit_row,
        brand_row=brand_row,
        warnings=warnings,
        content_hash=content_hash,
    )


def print_dry_run(plan: PublishPlan, requested_env: str, settings: Optional[SupabaseSettings]) -> None:
    total_bytes = sum(row["bytes"] or 0 for row in plan.report_file_rows)
    payload_bytes = metric_payload_bytes(plan.metric_rows)
    print(f"▶ publish dry-run env={requested_env} brand={plan.brand_slug} run_id={plan.run_id}")
    if settings:
        print(f"  target: source={settings.source}, host={settings.host}, env={settings.env}")
    else:
        print("  target: no complete same-source Supabase credential bundle")
    print(f"  brand_root: {plan.brand_root}")
    print(f"  run_dir:    {plan.run_dir}")
    print(f"  content:    sha256:{plan.content_hash}")
    if not settings:
        print("  ! 같은 source의 SUPABASE_URL/KEY/ENV 묶음 없음: dry-run이므로 DB/Storage 쓰기는 생략합니다.")
    print_plan_warnings(plan)
    print(f"  uploads: {len(plan.upload_items)} files, {fmt_bytes(total_bytes)}")
    for item in plan.upload_items:
        print(f"    - {item.kind}: {item.storage_key} ({fmt_bytes(item.path.stat().st_size)})")
    print("  DB plan:")
    print("    - brands upsert 1 row (latest_published_run_id는 성공 시점에만 갱신)")
    print("    - audit_runs upsert 1 row status=publishing")
    print(f"    - report_files atomic replace {len(plan.report_file_rows)} rows")
    print(
        f"    - prompt_results atomic replace {len(plan.prompt_result_rows)} rows "
        f"(source rows={plan.prompt_source_row_count}, duplicates skipped={plan.prompt_duplicate_count}, "
        f"sources={', '.join(plan.prompt_source_files)})"
    )
    print(
        f"      raw call_key match: {plan.raw_match_count}/{len(plan.prompt_result_rows)} "
        f"({plan.raw_match_rate * 100:.1f}%)"
    )
    if plan.raw_match_rate < 0.95:
        print("      ! warning: parsed CSV가 runs/<run_id>/responses.jsonl과 거의 매칭되지 않습니다. run_id 정합성을 확인하세요.")
    print(
        f"    - run_metrics atomic replace {len(plan.metric_rows)} rows "
        f"(scopes={', '.join(plan.metric_scopes) or '-'}, payload={fmt_bytes(payload_bytes)})"
    )
    print(
        f"    - one DB transaction via {ATOMIC_PUBLISH_RPC}: child replace + "
        "audit_runs status=published + latest pointer"
    )


def print_plan_warnings(plan: PublishPlan) -> None:
    for warning in plan.warnings:
        print(f"  ! warning: {warning}")


def mark_failed(rest: Optional[RestClient], run_id: str, message: str) -> None:
    if not rest:
        return
    try:
        rest.patch(
            "audit_runs",
            {"run_id": f"eq.{run_id}"},
            {
                "status": "failed",
                "failed_at": utc_now(),
                "error_message": message[:4000],
            },
        )
    except Exception as exc:  # pragma: no cover - 실패 기록 실패도 최종 오류에 포함
        print(f"  ! failed 상태 기록 실패: {exc}", file=sys.stderr)


def existing_publish_state(
    rest: RestClient,
    plan: PublishPlan,
) -> Tuple[bool, Dict[str, str]]:
    audit_rows = rest.select(
        "audit_runs",
        {"run_id": f"eq.{plan.run_id}"},
        "brand_slug,status,config_snapshot",
    )
    report_rows = rest.select(
        "report_files",
        {"run_id": f"eq.{plan.run_id}"},
        "storage_key,content_hash",
    )
    existing_hashes = {
        str(row.get("storage_key") or ""): str(row.get("content_hash") or "")
        for row in report_rows
        if row.get("storage_key")
    }
    planned_hashes = {
        str(row["storage_key"]): str(row.get("content_hash") or "")
        for row in plan.report_file_rows
    }
    audit = audit_rows[0] if audit_rows else {}
    existing_brand_slug = str(audit.get("brand_slug") or "")
    if existing_brand_slug and existing_brand_slug != plan.brand_slug:
        raise RuntimeError(
            f"run_id {plan.run_id}은 이미 다른 브랜드({existing_brand_slug})에 귀속되어 있습니다."
        )
    snapshot = audit.get("config_snapshot") if isinstance(audit.get("config_snapshot"), dict) else {}
    same_content = snapshot.get("publish_content_hash") == plan.content_hash
    if audit.get("status") == "published" and not same_content:
        raise RuntimeError(
            f"published run {plan.run_id}은 immutable입니다. 변경된 산출물은 새 run_id로 publish하세요."
        )
    no_op = audit.get("status") == "published" and same_content and existing_hashes == planned_hashes
    return no_op, existing_hashes


def atomic_publish_payload(plan: PublishPlan) -> Dict[str, Any]:
    return {
        "p_brand": plan.brand_row,
        "p_audit_run": plan.audit_row,
        "p_report_files": plan.report_file_rows,
        "p_prompt_results": plan.prompt_result_rows,
        "p_run_metrics": plan.metric_rows,
    }


def commit_atomic_publish(rest: RestClient, plan: PublishPlan) -> Dict[str, Any]:
    """Commit all run-owned DB rows in the server-side transaction RPC."""
    try:
        result = rest.rpc(ATOMIC_PUBLISH_RPC, atomic_publish_payload(plan))
    except Exception as exc:
        detail = str(exc)
        missing_rpc = "PGRST202" in detail or "HTTP 404" in detail
        if missing_rpc:
            raise RuntimeError(
                f"atomic publish RPC가 없습니다. {ATOMIC_PUBLISH_MIGRATION} 적용 후 재시도하세요. "
                "부분 REST delete/insert 폴백은 실행하지 않았습니다."
            ) from exc
        raise RuntimeError(
            "atomic publish RPC가 실패했습니다. PostgreSQL 트랜잭션은 부분 child 교체를 커밋하지 않습니다. "
            f"재실행으로 상태를 확인하세요: {detail}"
        ) from exc

    if not isinstance(result, dict):
        raise RuntimeError(
            f"atomic publish RPC 응답 형식이 잘못되었습니다: {type(result).__name__}. "
            "커밋 여부가 불명확하므로 같은 run_id로 재실행하세요."
        )
    expected = {
        "report_files": len(plan.report_file_rows),
        "prompt_results": len(plan.prompt_result_rows),
        "run_metrics": len(plan.metric_rows),
    }
    if result.get("status") != "published" or result.get("run_id") != plan.run_id:
        raise RuntimeError(f"atomic publish RPC 응답 검증 실패: {result}")
    for key, count in expected.items():
        if result.get(key) != count:
            raise RuntimeError(
                f"atomic publish RPC row count 불일치: {key}={result.get(key)!r}, expected={count}. "
                "같은 run_id로 재실행해 DB 상태를 확인하세요."
            )
    return result


def publish(plan: PublishPlan, supabase_url: str, supabase_key: str) -> None:
    rest = RestClient(supabase_url, supabase_key)
    storage = StorageClient(supabase_url, supabase_key, ARTIFACT_BUCKET)
    started = time.monotonic()
    total_bytes = sum(row["bytes"] or 0 for row in plan.report_file_rows)
    payload_bytes = metric_payload_bytes(plan.metric_rows)
    if plan.raw_match_rate < 0.95:
        raise RuntimeError(
            "parsed CSV와 runs/<run_id>/responses.jsonl call_key 매칭률이 낮아 publish를 중단합니다: "
            f"{plan.raw_match_count}/{len(plan.prompt_result_rows)} ({plan.raw_match_rate * 100:.1f}%). "
            "04/05를 해당 run 직후 산출물로 다시 맞춘 뒤 publish하세요."
        )
    verify_planned_upload_files(plan)

    no_op, existing_hashes = existing_publish_state(rest, plan)
    if no_op:
        print(f"✓ publish no-op: {plan.brand_slug}/{plan.run_id} content hash unchanged")
        return

    planned_hashes = {
        str(row["storage_key"]): str(row.get("content_hash") or "")
        for row in plan.report_file_rows
    }
    changed_uploads = [
        item
        for item in plan.upload_items
        if existing_hashes.get(item.storage_key) != planned_hashes.get(item.storage_key)
    ]

    try:
        changed_bytes = sum(item.path.stat().st_size for item in changed_uploads)
        print(
            f"▶ Storage upload bucket={ARTIFACT_BUCKET} changed={len(changed_uploads)}/{len(plan.upload_items)} "
            f"bytes={fmt_bytes(changed_bytes)}"
        )
        for idx, item in enumerate(changed_uploads, start=1):
            print(f"  [{idx}/{len(changed_uploads)}] {item.kind} {item.storage_key} ({fmt_bytes(item.path.stat().st_size)})")
            storage.upload_file(item.storage_key, item.path)

        verify_planned_upload_files(plan)
        print(f"▶ DB atomic publish RPC={ATOMIC_PUBLISH_RPC}")
        commit_atomic_publish(rest, plan)
    except Exception:
        # Storage objects are run-scoped. Before the RPC they are unreferenced;
        # an RPC error rolls back every DB mutation. Never mark a previously
        # published immutable run failed after a rolled-back retry.
        raise

    elapsed = time.monotonic() - started
    print("✓ publish complete")
    print(f"  run_id: {plan.run_id}")
    print(f"  uploads: {len(plan.upload_items)} files, {fmt_bytes(total_bytes)}")
    print(
        f"  prompt_results: {len(plan.prompt_result_rows)} rows "
        f"(source rows={plan.prompt_source_row_count}, duplicates skipped={plan.prompt_duplicate_count}, "
        f"raw match={plan.raw_match_count}/{len(plan.prompt_result_rows)})"
    )
    print(
        f"  run_metrics: {len(plan.metric_rows)} rows, payload={fmt_bytes(payload_bytes)}, "
        f"scopes={', '.join(plan.metric_scopes) or '-'}"
    )
    print(f"  latest pointer: brands.{plan.brand_slug}.latest_published_run_id = {plan.run_id}")
    print(f"  latency: {elapsed:.2f}s")


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Publish one GEO audit run to Supabase DB/Storage")
    parser.add_argument("--brand", required=True, help="brands/<slug>/brand_config.json 또는 브랜드 디렉터리")
    parser.add_argument("--run-id", help="미지정 시 results/latest_run.txt 사용")
    parser.add_argument("--dry-run", action="store_true", help="DB/Storage에 쓰지 않고 작업 계획만 출력")
    parser.add_argument("--env", choices=["dev", "prod"], default="dev", help="config.SUPABASE_ENV와 반드시 일치해야 함")
    parser.add_argument("--trigger", choices=["manual", "dashboard", "scheduled", "api"], default="manual")
    parser.add_argument("--notes", default="", help="audit_runs.notes에 저장할 운영 메모")
    parser.add_argument("--force", action="store_true", help="DB 설정 뼈대 가드를 무시하고 publish")
    parser.add_argument(
        "--all-scopes",
        action="store_true",
        help=argparse.SUPPRESS,
    )
    return parser.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> None:
    args = parse_args(argv)
    config_module = load_config_module()
    settings = resolve_publish_settings(config_module, args.env, args.dry_run)
    if settings:
        # _brandcfg.load_brand_config()가 publish 대상과 같은 Supabase 프로젝트에서
        # brands/competitors 정본을 읽도록 이 프로세스 안에서만 config 모듈을 맞춘다.
        config_module.SUPABASE_URL = settings.url
        config_module.SUPABASE_SERVICE_ROLE_KEY = settings.key
    plan = build_plan(args)

    if args.dry_run:
        print_dry_run(plan, args.env, settings)
        return
    if settings is None:
        fail("Supabase publish 대상 설정을 확인할 수 없습니다.")
    print(f"▶ publish target source={settings.source} host={settings.host} env={settings.env}")
    print_plan_warnings(plan)
    publish(plan, settings.url, settings.key)


if __name__ == "__main__":
    main()
