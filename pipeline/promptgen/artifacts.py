"""promptgen.artifacts — 생성 완전성 검증·입력 해시 캐시·후보 산출물 스테이징·원자적 발행(publish_generation_result).

02_generate_prompts.py 에서 분리(동작 불변). 엔트리포인트·main 은 02 에 남아 있다.
"""

import csv
import hashlib
import json
import os
import shutil
import tempfile
from collections import Counter
from pathlib import Path
from typing import Any, Dict, List, Optional

from .settings import (
    ENTRYPOINT_FILE,
    PACKAGE_DIR,
    PIPELINE_DIR,
    PROMPT_GENERATION_MODEL,
    PROMPT_GENERATOR_VERSION,
    PROMPT_LOCALIZATION_MODEL,
    PROMPT_REQUIRED_FIELDS,
)
from .runtime import (
    _atomic_write_json,
    _persist_generation_failure,
    GenerationArtifactError,
    GenerationCompletenessError,
)
from .language import LANG_TAGS, localized_prompt_id, normalize_generation_languages
from .report import counter_to_plain


def validate_generation_completeness(
    *,
    base_rows: List[Dict],
    localized_rows: List[Dict],
    languages: List[str],
    targets: Dict[str, int],
    base_languages: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """Validate the publish contract using Korean base rows, never translations.

    Every configured category must meet its target in the Korean source set.  For
    each requested non-Korean language, there must then be exactly one localized
    row for every base prompt, with source metadata preserved.
    """
    normalized_languages = normalize_generation_languages(languages)
    required_languages = [lang for lang in normalized_languages if lang != "ko"]
    # [v9] language_mix 로 네이티브 생성한 base 행은 ko 외 언어도 base 다.
    allowed_base = [l.lower() for l in (base_languages or ["ko"])] or ["ko"]
    if required_languages and any(l != "ko" for l in allowed_base):
        raise GenerationCompletenessError(
            "language_mix base rows cannot be combined with a localization matrix"
        )

    tag_owners: Dict[str, str] = {}
    for lang in required_languages:
        tag = LANG_TAGS.get(lang, lang.upper()[:2])
        owner = tag_owners.get(tag)
        if owner and owner != lang:
            raise GenerationCompletenessError(
                f"localization languages {owner!r} and {lang!r} share prompt-id tag {tag!r}"
            )
        tag_owners[tag] = lang

    base_by_id: Dict[str, Dict] = {}
    base_category_counts: Counter = Counter()
    for row in base_rows:
        prompt_id = str(row.get("prompt_id") or "").strip()
        lang = str(row.get("lang") or "").strip().lower()
        if not prompt_id:
            raise GenerationCompletenessError("base Korean row has an empty prompt_id")
        if lang not in allowed_base:
            raise GenerationCompletenessError(
                f"base row {prompt_id!r} must have lang in {allowed_base}, got {lang!r}"
            )
        if prompt_id in base_by_id:
            raise GenerationCompletenessError(f"duplicate base Korean prompt_id: {prompt_id}")
        base_by_id[prompt_id] = row
        base_category_counts[str(row.get("category_code") or "")] += 1

    deficits = []
    target_compliance: Dict[str, Dict[str, Any]] = {}
    for code, raw_target in targets.items():
        target = int(raw_target)
        actual = int(base_category_counts.get(code, 0))
        ok = actual >= target
        target_compliance[code] = {
            "target": target,
            "actual": actual,
            "delta": actual - target,
            "ok": ok,
        }
        if not ok:
            deficits.append(f"{code}={actual}/{target}")
    if deficits:
        raise GenerationCompletenessError(
            "base Korean category deficit: " + ", ".join(deficits)
        )

    expected: Dict[tuple[str, str], Dict] = {}
    for lang in required_languages:
        for base_id, base_row in base_by_id.items():
            expected[(lang, localized_prompt_id(base_id, lang))] = base_row

    seen: Counter = Counter()
    identity_fields = (
        "category_code", "category", "subcategory", "target_competitor",
        "intent_id", "intent_source", "source_volume", "is_longtail",
        "value_axis",
    )
    for row in localized_rows:
        lang = str(row.get("lang") or "").strip().lower()
        prompt_id = str(row.get("prompt_id") or "").strip()
        key = (lang, prompt_id)
        if lang not in required_languages:
            raise GenerationCompletenessError(
                f"unexpected localized language {lang!r} for prompt {prompt_id!r}"
            )
        base_row = expected.get(key)
        if base_row is None:
            raise GenerationCompletenessError(
                f"unexpected localized prompt_id {prompt_id!r} for language {lang!r}"
            )
        seen[key] += 1
        if seen[key] > 1:
            raise GenerationCompletenessError(
                f"duplicate localization for {prompt_id!r} language {lang!r}"
            )
        if not str(row.get("prompt_text") or "").strip():
            raise GenerationCompletenessError(
                f"empty localization for {prompt_id!r} language {lang!r}"
            )
        for field in identity_fields:
            if str(row.get(field) or "") != str(base_row.get(field) or ""):
                raise GenerationCompletenessError(
                    f"localization {prompt_id!r} changed source field {field!r}"
                )

    missing = [key for key in expected if seen.get(key, 0) != 1]
    if missing:
        preview = ", ".join(f"{lang}:{prompt_id}" for lang, prompt_id in missing[:5])
        suffix = f" (+{len(missing) - 5} more)" if len(missing) > 5 else ""
        raise GenerationCompletenessError(
            f"incomplete localization matrix; missing {preview}{suffix}"
        )
    if len(localized_rows) != len(expected):
        raise GenerationCompletenessError(
            f"localization matrix size mismatch: {len(localized_rows)}/{len(expected)}"
        )

    return {
        "base_row_count": len(base_rows),
        "base_category_counts": counter_to_plain(base_category_counts),
        "target_compliance": target_compliance,
        "required_languages": required_languages,
        "localized_row_counts": {
            lang: sum(1 for row in localized_rows if str(row.get("lang") or "").lower() == lang)
            for lang in required_languages
        },
        "complete": True,
    }


def _generation_source_files(brand_path: Path) -> List[Path]:
    brand_dir = brand_path.parent
    names = (
        "keywords.json", "reviews.json", "reviews.csv", "inquiries.json", "inquiries.csv",
        "customer_inquiries.json", "customer_inquiries.csv",
    )
    files = [brand_path, *(brand_dir / name for name in names)]
    signal_dir = brand_dir / "customer_signals"
    if signal_dir.exists():
        files.extend(path for path in signal_dir.iterdir() if path.is_file() and path.name.startswith("raw_"))
    return sorted({path.resolve() for path in files if path.exists()}, key=str)


def _generator_code_files() -> List[Path]:
    return [ENTRYPOINT_FILE, *sorted(PACKAGE_DIR.glob("*.py"))]


def generation_input_hash(brand_path: Path, seed: int) -> str:
    brand_path = brand_path.resolve()
    brand_dir = brand_path.parent
    digest = hashlib.sha256()
    digest.update(PROMPT_GENERATOR_VERSION.encode("utf-8"))
    digest.update(str(seed).encode("ascii"))
    digest.update(PROMPT_GENERATION_MODEL.encode("utf-8"))
    digest.update(PROMPT_LOCALIZATION_MODEL.encode("utf-8"))
    # 생성기 코드(엔트리포인트 02 + promptgen 패키지 전 모듈)가 바뀌면 캐시를 무효화한다.
    # (분리 전에는 02 단일 파일 바이트였다 — 모듈로 쪼갠 뒤에도 같은 계약을 유지)
    for code_file in _generator_code_files():
        digest.update(code_file.read_bytes())
    # 축 정의·셀 플랜 코드가 바뀌면 캐시를 무효화한다
    digest.update((PIPELINE_DIR / "value_axes.py").read_bytes())
    for path in _generation_source_files(brand_path):
        digest.update(str(path.relative_to(brand_dir)).encode("utf-8"))
        digest.update(path.read_bytes())
    return digest.hexdigest()


def _prompt_artifact_metadata(prompts_file: Path) -> Optional[Dict[str, Any]]:
    try:
        raw = prompts_file.read_bytes()
        with prompts_file.open("r", encoding="utf-8-sig", newline="") as handle:
            reader = csv.DictReader(handle)
            schema = list(reader.fieldnames or [])
            rows = list(reader)
    except (OSError, UnicodeDecodeError, csv.Error):
        return None
    if not PROMPT_REQUIRED_FIELDS.issubset(schema):
        return None
    if any(not str(row.get(field) or "").strip() for row in rows for field in PROMPT_REQUIRED_FIELDS):
        return None
    return {
        "prompts_sha256": hashlib.sha256(raw).hexdigest(),
        "prompts_row_count": len(rows),
        "prompts_schema": schema,
    }


def generation_cache_hit(prompts_file: Path, report_file: Path, input_hash: str) -> bool:
    if not prompts_file.exists() or not report_file.exists():
        return False
    try:
        report = json.loads(report_file.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return False
    artifact = _prompt_artifact_metadata(prompts_file)
    if not artifact or artifact["prompts_row_count"] <= 0:
        return False
    try:
        expected_rows = int(report.get("prompts_row_count") or 0)
        total_prompts = int(report.get("total_prompts") or 0)
    except (TypeError, ValueError):
        return False
    return (
        report.get("generation_input_hash") == input_hash
        and report.get("prompts_sha256") == artifact["prompts_sha256"]
        and expected_rows == artifact["prompts_row_count"] == total_prompts
        and report.get("prompts_schema") == artifact["prompts_schema"]
    )


def _atomic_write_prompts(path: Path, fieldnames: List[str], rows: List[Dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent), text=True)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=fieldnames, quoting=csv.QUOTE_ALL)
            writer.writeheader()
            writer.writerows(rows)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def _new_stage_path(target: Path, label: str) -> Path:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(
        prefix=f".{target.name}.{label}.",
        dir=str(target.parent),
    )
    os.close(fd)
    return Path(name)


def _stage_and_validate_generation_artifacts(
    *,
    prompts_file: Path,
    report_file: Path,
    fieldnames: List[str],
    base_rows: List[Dict],
    localized_rows: List[Dict],
    languages: List[str],
    targets: Dict[str, int],
    report: Dict[str, Any],
    base_languages: Optional[List[str]] = None,
) -> tuple[Path, Path, Dict[str, Any]]:
    """Serialize candidate artifacts away from live paths, then validate them."""
    staged_prompts: Optional[Path] = None
    staged_report: Optional[Path] = None
    all_rows = [*base_rows, *localized_rows]
    try:
        staged_prompts = _new_stage_path(prompts_file, "candidate")
        staged_report = _new_stage_path(report_file, "candidate")
        _atomic_write_prompts(staged_prompts, fieldnames, all_rows)
        completeness = validate_generation_completeness(
            base_rows=base_rows,
            localized_rows=localized_rows,
            languages=languages,
            targets=targets,
            base_languages=base_languages,
        )
        artifact = _prompt_artifact_metadata(staged_prompts)
        if not artifact or artifact["prompts_row_count"] != len(all_rows):
            raise GenerationArtifactError(
                "staged prompts.csv failed schema or row-count validation"
            )

        final_report = dict(report)
        final_report["generation_completeness"] = completeness
        final_report["target_compliance"] = completeness["target_compliance"]
        final_report["base_category_counts"] = completeness["base_category_counts"]
        final_report.update(artifact)
        _atomic_write_json(staged_report, final_report)

        try:
            decoded_report = json.loads(staged_report.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise GenerationArtifactError("staged generation report is unreadable") from exc
        if (
            decoded_report.get("prompts_sha256") != artifact["prompts_sha256"]
            or int(decoded_report.get("prompts_row_count") or -1) != len(all_rows)
            or int(decoded_report.get("total_prompts") or -1) != len(all_rows)
        ):
            raise GenerationArtifactError(
                "staged generation report does not match staged prompts.csv"
            )
        return staged_prompts, staged_report, final_report
    except (GenerationCompletenessError, GenerationArtifactError):
        # 후보 CSV 는 검토용으로 남긴다(라이브 prompts.csv 는 건드리지 않음). 리포트는 폐기.
        if staged_prompts is not None and staged_prompts.exists():
            keep = prompts_file.parent / "prompts_failed_candidate.csv"
            try:
                os.replace(staged_prompts, keep)
                print(f"  ↪ 실패 후보 보존: {keep}", flush=True)
            except OSError:
                staged_prompts.unlink(missing_ok=True)
        if staged_report is not None:
            staged_report.unlink(missing_ok=True)
        raise
    except Exception as exc:
        if staged_prompts is not None:
            staged_prompts.unlink(missing_ok=True)
        if staged_report is not None:
            staged_report.unlink(missing_ok=True)
        raise GenerationArtifactError(f"failed to stage generation artifacts: {exc}") from exc


def _publish_staged_generation_artifacts(
    staged_prompts: Path,
    prompts_file: Path,
    staged_report: Path,
    report_file: Path,
) -> None:
    """Publish a validated pair and roll back both paths on a caught I/O error."""
    targets = (prompts_file, report_file)
    backups: Dict[Path, Optional[Path]] = {}
    published: List[Path] = []
    preserved_backups: set[Path] = set()
    try:
        for target in targets:
            if target.exists():
                backup = _new_stage_path(target, "backup")
                shutil.copy2(target, backup)
                backups[target] = backup
            else:
                backups[target] = None

        os.replace(staged_prompts, prompts_file)
        published.append(prompts_file)
        os.replace(staged_report, report_file)
        published.append(report_file)
    except Exception as exc:
        rollback_errors = []
        for target in reversed(targets):
            backup = backups.get(target)
            try:
                if backup is not None and backup.exists():
                    os.replace(backup, target)
                elif target in published:
                    target.unlink(missing_ok=True)
            except OSError as rollback_exc:
                rollback_errors.append(str(rollback_exc))
                if backup is not None and backup.exists():
                    preserved_backups.add(backup)
        detail = f"; rollback errors: {'; '.join(rollback_errors)}" if rollback_errors else ""
        raise GenerationArtifactError(f"failed to publish generation artifacts: {exc}{detail}") from exc
    finally:
        staged_prompts.unlink(missing_ok=True)
        staged_report.unlink(missing_ok=True)
        for backup in backups.values():
            if backup is not None and backup not in preserved_backups:
                backup.unlink(missing_ok=True)


def publish_generation_result(
    *,
    prompts_file: Path,
    report_file: Path,
    fieldnames: List[str],
    base_rows: List[Dict],
    localized_rows: List[Dict],
    languages: List[str],
    targets: Dict[str, int],
    report: Dict[str, Any],
    base_languages: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """Fail closed while keeping any previous known-good artifact pair intact."""
    try:
        staged_prompts, staged_report, final_report = _stage_and_validate_generation_artifacts(
            prompts_file=prompts_file,
            report_file=report_file,
            fieldnames=fieldnames,
            base_rows=base_rows,
            localized_rows=localized_rows,
            languages=languages,
            targets=targets,
            report=report,
            base_languages=base_languages,
        )
        _publish_staged_generation_artifacts(
            staged_prompts,
            prompts_file,
            staged_report,
            report_file,
        )
        return final_report
    except (GenerationCompletenessError, GenerationArtifactError) as exc:
        _persist_generation_failure(str(exc), ambiguous=False)
        raise

