"""측정 전 엔진 점검 — 돈과 시간이 나가기 전에 재시도로 안 풀리는 문제(크레딧 소진·키 거부)를 찾는다.

지금은 searchapi 만 본다. 남은 크레딧을 무료 계정 API(GET /api/v1/me)로 읽어 이번 측정에 필요한 양과 비교한다.
확인 자체가 실패하면(네트워크·응답 형식) 막지 않는다 — 03 의 429 회로차단과 측정 뒤 엔진 점검이 뒤를 받친다.
키 값은 로그·사유 문구에 넣지 않는다(requests 예외 문구에는 api_key 가 든 URL 이 있다).
"""
from __future__ import annotations

import math
import os
from dataclasses import dataclass
from typing import Any, Callable, Iterable, Optional

from tech_audit._config import get as cfg_get

SEARCHAPI_ME_URL = "https://www.searchapi.io/api/v1/me"
# 질문 1번 = 구글 검색 1회 + AI Overview 본문을 따로 받아야 할 때(page_token) 1회 더. 모자라면 일부만 재고 끝난다.
SEARCHAPI_CREDITS_PER_CALL = 2
TIMEOUT_S = 15

CAUSE_CREDIT = "credit"
CAUSE_KEY = "key"


@dataclass(frozen=True)
class Preflight:
    ok: bool
    cause: str = ""  # credit | key | "" (문제 없음 또는 확인 못 함)
    detail: str = ""


def _http_get(url: str, *, params: dict, timeout: float) -> Any:
    import requests

    return requests.get(url, params=params, timeout=timeout)


def _searchapi_key() -> str:
    return os.environ.get("SEARCHAPI_API_KEY", "").strip() or str(cfg_get("SEARCHAPI_API_KEY", "") or "").strip()


def _find_number(data: Any, key: str) -> Optional[float]:
    """응답 어디에 있든 key 의 숫자 값(계정 정보가 중첩돼 있어도 찾는다)."""
    if isinstance(data, dict):
        value = data.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
            return float(value)
        for child in data.values():
            found = _find_number(child, key)
            if found is not None:
                return found
    elif isinstance(data, list):
        for child in data:
            found = _find_number(child, key)
            if found is not None:
                return found
    return None


def check_searchapi(expected_calls: int, http_get: Optional[Callable[..., Any]] = None) -> Preflight:
    key = _searchapi_key()
    if not key:
        # 키가 없으면 03 이 이 엔진을 빼고 돈다. 측정 뒤 엔진 점검이 보류로 잡는다.
        return Preflight(True, "", "SEARCHAPI_API_KEY 없음 — 크레딧 확인 못 함")
    try:
        resp = (http_get or _http_get)(SEARCHAPI_ME_URL, params={"api_key": key}, timeout=TIMEOUT_S)
    except Exception as exc:
        return Preflight(True, "", f"searchapi 크레딧 확인 실패({type(exc).__name__})")
    status = int(getattr(resp, "status_code", 0) or 0)
    if status in (401, 403):
        return Preflight(False, CAUSE_KEY, f"searchapi 키가 거부됨(HTTP {status}) — 키를 확인해 주세요")
    if not getattr(resp, "ok", False):
        return Preflight(True, "", f"searchapi 크레딧 확인 실패(HTTP {status})")
    try:
        remaining = _find_number(resp.json(), "remaining_credits")
    except Exception:
        remaining = None
    if remaining is None:
        return Preflight(True, "", "searchapi 응답에 remaining_credits 가 없어 크레딧 확인 못 함")
    needed = max(0, int(expected_calls)) * SEARCHAPI_CREDITS_PER_CALL
    if remaining < needed:
        return Preflight(
            False, CAUSE_CREDIT,
            f"searchapi 남은 크레딧 {remaining:g} < 이번 측정 필요 {needed} "
            f"(호출 {expected_calls}번 × 최대 {SEARCHAPI_CREDITS_PER_CALL}) — 충전 후 다시 시도",
        )
    return Preflight(True, "", f"searchapi 남은 크레딧 {remaining:g} (필요 {needed})")


def check_engines(engines: Iterable[str], calls_per_engine: int,
                  http_get: Optional[Callable[..., Any]] = None) -> Preflight:
    """이번 측정에 쓸 엔진 중 막을 문제가 하나라도 있으면 ok=False."""
    notes = []
    for engine in engines:
        if engine == "searchapi":
            result = check_searchapi(calls_per_engine, http_get)
            if not result.ok:
                return result
            notes.append(result.detail)
    return Preflight(True, "", "; ".join(n for n in notes if n))
