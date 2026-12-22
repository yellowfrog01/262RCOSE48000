"""AI 오답 감시 공용 계약 — 상수와 형태 검증(순수 모듈).

정본은 `.superpowers/sdd/2026-11-16_handoff_model_switch_4_features/fact-watch-contracts.md`.
이 파일의 이름·값을 바꾸면 1b(추출·실행)·1c(운영자 화면)·3(지도 점검)이 함께 바뀐다.
"""
from __future__ import annotations

import hashlib
import json
from typing import Any, Dict, List, Mapping

EXTRACTOR_VERSION = "1"   # 추출 프롬프트·스키마가 바뀌면 올린다(1b).
COMPARATOR_VERSION = "2"  # 대조 규칙이 바뀌면 올린다. finding 마다 기록한다. 2: 값-인용문 검사·운영 상태 범위·지도 상호 접미어
REFERENCE_VERSION = 1     # reference_snapshot 의 version

FIELDS = ("address", "phone", "hours", "closed_days", "staff", "services", "price", "status", "name")
FIELD_LABELS = {
    "address": "주소", "phone": "전화", "hours": "진료시간", "closed_days": "휴진일", "staff": "의료진",
    "services": "진료 항목", "price": "가격", "status": "운영 상태", "name": "상호",
}
REFERENCE_FIELDS = ("address", "phone", "hours", "closed_days", "staff", "services", "price", "status")
REFERENCE_STATES = ("ok", "missing", "unparsed")
REFERENCE_SOURCES = ("operator", "customer", "research", "onboarding")

VERDICTS = ("match", "wrong", "needs_check", "no_reference")
STATUS_VALUES = ("closed", "moved", "suspended", "open")

# kind → 단계. 1·2 = wrong, 3 = needs_check.
SEVERITY: Dict[str, int] = {
    "closed_or_moved": 1,
    "phone_wrong": 1,
    "address_wrong": 1,
    "open_on_closed_day": 1,
    "opens_later": 1,
    "closed_on_open_day": 2,
    "closes_earlier": 2,
    "staff_mismatch": 2,
    "service_denied": 2,
    "price_diff": 3,
    "floor_unit_diff": 3,
    "unknown_staff": 3,
    "opens_earlier": 3,
    "closes_later": 3,
    "partial": 3,
}
KINDS = tuple(SEVERITY)

DISCARD_REASONS = (
    "quote_not_found",
    "not_about_us",
    "other_clinic_between",
    "echo_of_question",
    "not_assertive",
    "value_not_in_quote",   # 대조에 쓰는 값(raw_value)이 인용문에 없다(옮겨 적기 실수)
)
ORIGIN_KINDS = ("ai_answer", "map")
MAP_PLATFORMS = ("naver", "kakao", "google")

# no_reference 의 사유(운영자 디버깅용, finding.note). 고객에게는 보이지 않는다.
NO_REF_NOTES = (
    "reference_missing",    # 기준 항목 원자료 없음
    "reference_unparsed",   # 기준 원자료를 해석 못 함
    "claim_unparsed",       # 주장 값을 해석 못 함
    "not_comparable",       # 비교할 단계가 없음(예: 목록에 없는 진료, 용량이 다른 가격)
)


def canonical_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def finding_key(field: str, normalized_value: Any) -> str:
    """같은 항목 + 같은 정규화 값 → 같은 키(실행마다 같다). 숨김(ai_fact_dismissals)의 키."""
    return sha256_hex(f"{field}\n{canonical_json(normalized_value)}")[:16]


def claim_id(claim: Mapping[str, Any]) -> str:
    """주장의 안정적 해시. 출처(엔진·질문·회차·지도 주소)·항목·원문 값·인용문으로 만든다."""
    origin = dict(claim.get("origin") or {})
    basis = {
        "field": claim.get("field"),
        "raw_value": claim.get("raw_value"),
        "quote": claim.get("quote"),
        "origin": {k: origin.get(k) for k in sorted(origin) if k != "question"},
    }
    return sha256_hex(canonical_json(basis))[:16]


def severity_of(kind: str) -> int:
    return SEVERITY[kind]


def verdict_of(kind: str) -> str:
    return "wrong" if SEVERITY[kind] <= 2 else "needs_check"


def validate_claim(claim: Any) -> List[str]:
    """주장 형태 검사. 문제 목록(빈 목록이면 통과). 값의 뜻은 보지 않는다."""
    errors: List[str] = []
    if not isinstance(claim, Mapping):
        return ["claim 이 객체가 아님"]
    if claim.get("field") not in FIELDS:
        errors.append(f"field 오류: {claim.get('field')!r}")
    for key in ("claim_id", "raw_value", "quote"):
        if not isinstance(claim.get(key), str):
            errors.append(f"{key} 는 문자열이어야 함")
    for key in ("about_us", "assertive"):
        if not isinstance(claim.get(key), bool):
            errors.append(f"{key} 는 true/false 여야 함")
    origin = claim.get("origin")
    if not isinstance(origin, Mapping) or origin.get("kind") not in ORIGIN_KINDS:
        errors.append("origin.kind 는 ai_answer|map")
    elif origin.get("kind") == "ai_answer":
        for key in ("engine", "prompt_id"):
            if not isinstance(origin.get(key), str) or not origin.get(key):
                errors.append(f"origin.{key} 필요")
    elif origin.get("kind") == "map":
        if origin.get("platform") not in MAP_PLATFORMS:
            errors.append("origin.platform 는 naver|kakao|google")
    if claim.get("discard_reason") is not None and claim.get("discard_reason") not in DISCARD_REASONS:
        errors.append(f"discard_reason 오류: {claim.get('discard_reason')!r}")
    return errors


def validate_finding(finding: Any) -> List[str]:
    errors: List[str] = []
    if not isinstance(finding, Mapping):
        return ["finding 이 객체가 아님"]
    if finding.get("field") not in FIELDS:
        errors.append("field 오류")
    verdict = finding.get("verdict")
    if verdict not in VERDICTS:
        errors.append("verdict 오류")
    key = finding.get("finding_key")
    if not (isinstance(key, str) and len(key) == 16 and all(c in "0123456789abcdef" for c in key)):
        errors.append("finding_key 는 16자 소문자 hex")
    kind, severity = finding.get("kind"), finding.get("severity")
    if verdict in ("wrong", "needs_check"):
        if kind not in SEVERITY:
            errors.append("kind 오류")
        elif severity != SEVERITY[kind] and not (verdict == "needs_check" and finding.get("branch_mismatch")):
            errors.append("severity 가 kind 와 맞지 않음")
        if verdict == "wrong" and severity not in (1, 2):
            errors.append("wrong 은 1·2단계")
        if verdict == "needs_check" and severity != 3:
            errors.append("needs_check 는 3단계")
    elif severity is not None:
        errors.append("match·no_reference 에는 severity 가 없다")
    if not isinstance(finding.get("claims"), list) or not finding.get("claims"):
        errors.append("claims 는 비지 않은 목록")
    if not isinstance(finding.get("sources"), list):
        errors.append("sources 는 목록")
    return errors


def validate_reference(reference: Any) -> List[str]:
    errors: List[str] = []
    if not isinstance(reference, Mapping):
        return ["reference 가 객체가 아님"]
    if reference.get("version") != REFERENCE_VERSION:
        errors.append("version 오류")
    if not isinstance(reference.get("names"), list):
        errors.append("names 는 목록")
    fields = reference.get("fields")
    if not isinstance(fields, Mapping):
        return errors + ["fields 는 객체"]
    for name in REFERENCE_FIELDS:
        entry = fields.get(name)
        if not isinstance(entry, Mapping) or entry.get("state") not in REFERENCE_STATES:
            errors.append(f"fields.{name}.state 오류")
            continue
        if entry.get("state") == "ok" and entry.get("value") is None and name != "closed_days":
            errors.append(f"fields.{name}: ok 인데 value 없음")
        if entry.get("state") != "ok" and entry.get("value") is not None:
            errors.append(f"fields.{name}: ok 가 아닌데 value 있음")
    return errors


def wrong_count(findings: List[Mapping[str, Any]], dismissed_keys: Any = ()) -> int:
    """홈 카드 '틀린 정보 N건' — 숨기지 않은 1·2단계 finding 수."""
    hidden = set(dismissed_keys or ())
    return sum(1 for f in findings if f.get("verdict") == "wrong" and f.get("finding_key") not in hidden)
