"""Supabase REST 얇은 클라이언트 — ops 정본 테이블(brand_ops/ops_requests/ops_events) 전용.

dashboard/.env.local 또는 pipeline/config.py 의 SUPABASE_URL / SERVICE_ROLE_KEY 를
그대로 쓴다(_brandcfg._supabase_settings). service_role 이므로 RLS 를 지나친다 —
이 모듈은 로컬 일꾼(ops.tick)만 쓴다.
"""
from __future__ import annotations

import json
from typing import Any, Dict, List, Optional

import requests

from pipeline._brandcfg import _headers, _normalize_supabase_url, _supabase_settings


class OpsDb:
    def __init__(self, timeout: int = 30) -> None:
        url, key = _supabase_settings()
        if not url or not key:
            raise RuntimeError(
                "SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 미설정 "
                "(dashboard/.env.local 또는 pipeline/config.py)"
            )
        self.base = _normalize_supabase_url(url) + "/rest/v1"
        self.key = key
        self.timeout = timeout

    # -- low level ---------------------------------------------------------
    def _headers(self, extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
        headers = _headers(self.key)
        headers.update(extra or {})
        return headers

    def _check(self, resp: requests.Response, what: str) -> None:
        if resp.status_code >= 400:
            raise RuntimeError(f"supabase {what} 실패 HTTP {resp.status_code}: {resp.text[:400]}")

    def select(self, table: str, params: Optional[Dict[str, str]] = None) -> List[Dict[str, Any]]:
        resp = requests.get(
            f"{self.base}/{table}", headers=self._headers(), params=params or {}, timeout=self.timeout
        )
        self._check(resp, f"select {table}")
        data = resp.json()
        return data if isinstance(data, list) else []

    def insert(self, table: str, rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        resp = requests.post(
            f"{self.base}/{table}",
            headers=self._headers({"Prefer": "return=representation"}),
            data=json.dumps(rows, ensure_ascii=False),
            timeout=self.timeout,
        )
        self._check(resp, f"insert {table}")
        data = resp.json()
        return data if isinstance(data, list) else []

    def upsert(
        self, table: str, rows: List[Dict[str, Any]], on_conflict: str
    ) -> List[Dict[str, Any]]:
        resp = requests.post(
            f"{self.base}/{table}",
            headers=self._headers(
                {"Prefer": "resolution=merge-duplicates,return=representation"}
            ),
            params={"on_conflict": on_conflict},
            data=json.dumps(rows, ensure_ascii=False),
            timeout=self.timeout,
        )
        self._check(resp, f"upsert {table}")
        data = resp.json()
        return data if isinstance(data, list) else []

    def patch(
        self, table: str, params: Dict[str, str], data: Dict[str, Any]
    ) -> List[Dict[str, Any]]:
        """필터(params)에 맞는 행을 갱신하고 갱신된 행을 돌려준다. 0행이면 빈 리스트."""
        resp = requests.patch(
            f"{self.base}/{table}",
            headers=self._headers({"Prefer": "return=representation"}),
            params=params,
            data=json.dumps(data, ensure_ascii=False),
            timeout=self.timeout,
        )
        self._check(resp, f"patch {table}")
        body = resp.json() if resp.text else []
        return body if isinstance(body, list) else []

    def delete(self, table: str, params: Dict[str, str]) -> List[Dict[str, Any]]:
        """필터에 맞는 행을 지우고 지운 행을 돌려준다. 필터 없는 삭제는 거부한다."""
        if not params:
            raise ValueError("필터 없는 delete 는 허용하지 않음")
        resp = requests.delete(
            f"{self.base}/{table}",
            headers=self._headers({"Prefer": "return=representation"}),
            params=params,
            timeout=self.timeout,
        )
        self._check(resp, f"delete {table}")
        body = resp.json() if resp.text else []
        return body if isinstance(body, list) else []
