"""AI 오답 감시 DB 읽기·쓰기. ops 의 PostgREST 얇은 클라이언트(ops.db.OpsDb 또는 같은 모양의 대역)를 그대로 쓴다.

표는 마이그레이션 0027_ai_fact_watch.sql 이 만든다. 표가 아직 없으면(미적용) 호출자가 기능을 조용히 끈다 —
missing_table(exc) 로 가린다.
"""
from __future__ import annotations

import json
from typing import Any, Dict, Iterable, List, Optional, Set

CHECKS = "ai_fact_checks"
DISMISSALS = "ai_fact_dismissals"
ONBOARDING = "brand_onboarding"

CHECK_COLUMNS = (
    "brand_slug", "run_id", "status", "attempts", "last_attempt_at", "checked_at", "error", "answers_total",
    "answers_checked", "cost_usd", "model", "extractor_version", "reference_hash", "reference_snapshot",
    "claims", "findings",
)


def missing_table(exc: BaseException) -> bool:
    """PostgREST 가 '표 없음'(0027 미적용)으로 거절했는지. 그 밖의 오류는 False."""
    text = str(exc)
    if not any(name in text for name in (CHECKS, DISMISSALS, "operator_facts")):
        return False
    return any(sign in text for sign in ("PGRST205", "PGRST204", "42P01", "42703", "does not exist",
                                         "Could not find", "HTTP 404"))


def _obj(value: Any) -> Any:
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError:
            return value
    return value


def load_onboarding(db: Any, slug: str) -> Optional[Dict[str, Any]]:
    """기준 원자료가 든 brand_onboarding 행. select=* 라 operator_facts 열이 아직 없어도(0027 전) 읽힌다."""
    rows = db.select(ONBOARDING, {"select": "*", "brand_slug": f"eq.{slug}", "limit": "1"})
    return rows[0] if rows else None


def load_check(db: Any, slug: str, run_id: str) -> Optional[Dict[str, Any]]:
    rows = db.select(CHECKS, {"select": "*", "brand_slug": f"eq.{slug}", "run_id": f"eq.{run_id}", "limit": "1"})
    if not rows:
        return None
    row = dict(rows[0])
    for key in ("claims", "findings", "reference_snapshot"):
        row[key] = _obj(row.get(key))
    for key in ("claims", "findings"):
        if not isinstance(row.get(key), list):
            row[key] = []
    return row


def load_checks(db: Any, slug: str, status: Optional[str] = None) -> List[Dict[str, Any]]:
    """병원의 확인 기록(최근 checked_at 순). 병원마다 회차당 한 행이라 많지 않다."""
    params = {"select": "run_id,status,checked_at,findings", "brand_slug": f"eq.{slug}"}
    if status:
        params["status"] = f"eq.{status}"
    rows = [dict(r) for r in db.select(CHECKS, params)]
    for row in rows:
        row["findings"] = _obj(row.get("findings")) if isinstance(_obj(row.get("findings")), list) else []
    rows.sort(key=lambda r: str(r.get("checked_at") or ""), reverse=True)
    return rows


def load_dismissed_keys(db: Any, slug: str) -> Set[str]:
    rows = db.select(DISMISSALS, {"select": "finding_key", "brand_slug": f"eq.{slug}"})
    return {str(r.get("finding_key")) for r in rows if r.get("finding_key")}


def save_check(db: Any, row: Dict[str, Any]) -> Dict[str, Any]:
    """ai_fact_checks upsert(PK brand_slug, run_id). 계약 열만 보낸다."""
    data = {k: row[k] for k in CHECK_COLUMNS if k in row}
    if "cost_usd" in data:
        data["cost_usd"] = round(float(data["cost_usd"] or 0), 4)
    out = db.upsert(CHECKS, [data], on_conflict="brand_slug,run_id")
    return out[0] if out else data


def wrong_keys(findings: Iterable[Dict[str, Any]], dismissed: Iterable[str] = ()) -> List[str]:
    """숨기지 않은 1·2단계 finding_key(홈 카드 '틀린 정보 N건'과 같은 셈)."""
    hidden = set(dismissed or ())
    return [str(f.get("finding_key")) for f in findings or []
            if f.get("verdict") == "wrong" and f.get("finding_key") not in hidden]
