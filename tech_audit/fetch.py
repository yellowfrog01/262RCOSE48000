"""HTTP fetch 레이어 — 결정적 수집의 토대.

모든 네트워크 접근은 여기를 거친다. 절대 예외를 던지지 않고(수집기는 한 페이지
실패로 멈추면 안 됨), 항상 구조화된 결과 dict 를 반환한다 — "조용한 실패 금지"
원칙(03_run_audit.py)과 동일하게, 실패도 status/error 로 명시한다.

regex 로 헤더/본문을 긁지 않는다. requests 의 CaseInsensitiveDict(헤더)와
bytes 본문을 그대로 넘겨, 상위 parsers 가 라인/구조 단위로 검증한다.
"""

from __future__ import annotations

import os
import re
import time
from datetime import datetime, timezone
from typing import Dict, List, Optional
from urllib.parse import urlparse

import requests

from common.url_safety import is_public_http_url
from tech_audit._config import get

NEUTRAL_UA = "Mozilla/5.0 (compatible; SiteAudit/1.0)"
# 환경변수 AUDIT_USER_AGENT 가 설정 파일보다 우선한다.
DEFAULT_UA = os.environ.get("AUDIT_USER_AGENT", "").strip() or get("HTTP_USER_AGENT", NEUTRAL_UA)
DEFAULT_TIMEOUT = float(get("HTTP_TIMEOUT_S", 15))
DEFAULT_RETRIES = int(get("HTTP_MAX_RETRIES", 2))
DEFAULT_DELAY = float(get("REQUEST_DELAY", 1.0))
FETCH_PROTOCOL_VERSION = "tech-http-v1"


def robots_agent_name(user_agent: str) -> str:
    """robots.txt 에서 고를 그룹 이름. 'Foo/1.0' 은 Foo, 'Mozilla/5.0 (compatible; Foo/1.0)' 은 Foo."""
    compatible = re.search(r"compatible;\s*([A-Za-z0-9_-]+)", user_agent)
    if compatible:
        return compatible.group(1)
    first = re.match(r"[A-Za-z0-9_-]+", user_agent.strip())
    return first.group(0) if first else "*"


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds").replace(
        "+00:00", "Z"
    )


class UnsafeUrl(requests.RequestException):
    """공인 주소가 아닌 곳(사설망·로컬·메타데이터)으로 나가려 했다. 재시도하지 않는다."""


class _GuardedSession(requests.Session):
    """첫 요청과 리다이렉트 hop 마다 목적지를 검사한다(Session.send 는 hop 마다 불린다)."""

    def send(self, request, **kwargs):
        if not is_public_http_url(request.url):
            raise UnsafeUrl(f"공인 http(s) 주소가 아님: {request.url[:200]}")
        return super().send(request, **kwargs)


def _env_public_only() -> bool:
    return os.environ.get("SITE_AUDIT_PUBLIC_ONLY", "").strip().lower() in {"1", "true", "yes"}


class Fetcher:
    """politeness delay·retry·리다이렉트 체인 캡처를 가진 requests 세션 래퍼."""

    def __init__(
        self,
        user_agent: str = DEFAULT_UA,
        timeout: float = DEFAULT_TIMEOUT,
        retries: int = DEFAULT_RETRIES,
        delay: float = DEFAULT_DELAY,
        public_only: Optional[bool] = None,
    ):
        self.timeout = timeout
        self.retries = retries
        self.delay = delay
        self.user_agent = user_agent
        # 고객 입력 주소를 수집하는 운영 경로(ops.site_cycle)만 켠다. 기존 CLI 동작은 그대로.
        self.public_only = _env_public_only() if public_only is None else bool(public_only)
        self.session = _GuardedSession() if self.public_only else requests.Session()
        self.session.headers.update(
            {
                "User-Agent": user_agent,
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                "Accept-Language": "ko,en;q=0.8",
            }
        )
        self._last_fetch_ts = 0.0
        # 한 수집 실행에서 실제로 관측한 terminal 응답. Collector가 이를
        # immutable source snapshot으로 저장해 sitemap/robots 등 표본 선택의
        # 근거까지 재현할 수 있게 한다.
        self.trace: List[Dict] = []

    def _record(self, result: Dict) -> Dict:
        # 호출자에게는 파싱에 필요한 text/raw_headers를 그대로 반환하되,
        # 실행 끝까지 유지되는 trace에는 body와 중복되는 디코딩 text 및
        # requests 헤더 객체를 보관하지 않는다. full 모드의 메모리 피크를
        # 낮추면서 immutable source snapshot에 필요한 raw bytes/메타데이터는
        # 보존한다.
        trace_result = dict(result)
        trace_result["text"] = None
        trace_result["raw_headers"] = None
        self.trace.append(trace_result)
        return result

    def _throttle(self) -> None:
        elapsed = time.monotonic() - self._last_fetch_ts
        if elapsed < self.delay:
            time.sleep(self.delay - elapsed)
        self._last_fetch_ts = time.monotonic()

    def get(self, url: str, *, allow_redirects: bool = True) -> Dict:
        """URL 을 GET. 항상 결과 dict 반환(예외 없음).

        반환:
          {
            "url": 요청 URL,
            "final_url": 리다이렉트 후 최종 URL,
            "ok": bool,                     # 네트워크 성공(상태코드 무관)
            "status_code": int|None,
            "redirect_chain": [{"status": int, "url": str}, ...],
            "headers": dict (소문자 키),      # CaseInsensitiveDict → 평범한 dict
            "raw_headers": requests CaseInsensitiveDict (토큰 파싱용),
            "content": bytes|None,
            "text": str|None,
            "encoding": str|None,
            "elapsed_ms": int|None,
            "content_length": int|None,      # 실제 수신 바이트
            "error": str|None,
          }
        """
        self._throttle()
        result: Dict = {
            "url": url,
            "final_url": url,
            "ok": False,
            "status_code": None,
            "redirect_chain": [],
            "headers": {},
            "raw_headers": None,
            "content": None,
            "text": None,
            "encoding": None,
            "elapsed_ms": None,
            "content_length": None,
            "error": None,
            "fetched_at": None,
            "attempt_count": 0,
            "method": "GET",
        }
        last_err: Optional[str] = None
        for attempt in range(self.retries + 1):
            result["attempt_count"] = attempt + 1
            try:
                resp = self.session.get(
                    url, timeout=self.timeout, allow_redirects=allow_redirects
                )
                result["ok"] = True
                result["status_code"] = resp.status_code
                result["final_url"] = resp.url
                result["redirect_chain"] = [
                    {"status": r.status_code, "url": r.url} for r in resp.history
                ]
                result["raw_headers"] = resp.headers
                result["headers"] = {k.lower(): v for k, v in resp.headers.items()}
                result["content"] = resp.content
                result["encoding"] = resp.encoding
                result["content_length"] = len(resp.content) if resp.content else 0
                try:
                    result["text"] = resp.text
                except Exception:
                    result["text"] = None
                result["elapsed_ms"] = int(resp.elapsed.total_seconds() * 1000)
                result["fetched_at"] = _utc_now()
                return self._record(result)
            except requests.RequestException as e:
                last_err = f"{type(e).__name__}: {e}"
                if isinstance(e, UnsafeUrl):
                    break
                if attempt < self.retries:
                    time.sleep(min(2.0 * (attempt + 1), 5.0))
                    continue
        result["error"] = last_err or "unknown fetch error"
        result["fetched_at"] = _utc_now()
        return self._record(result)

    def head_or_get(self, url: str) -> Dict:
        """존재 확인용 — HEAD 시도 후 405/501 이면 GET 폴백."""
        self._throttle()
        try:
            resp = self.session.head(url, timeout=self.timeout, allow_redirects=True)
            if resp.status_code in (405, 501, 403):
                self._record(
                    {
                        "url": url,
                        "final_url": resp.url,
                        "ok": True,
                        "status_code": resp.status_code,
                        "redirect_chain": [
                            {"status": r.status_code, "url": r.url}
                            for r in resp.history
                        ],
                        "headers": {
                            k.lower(): v for k, v in resp.headers.items()
                        },
                        "raw_headers": resp.headers,
                        "content": None,
                        "text": None,
                        "encoding": resp.encoding,
                        "elapsed_ms": int(
                            resp.elapsed.total_seconds() * 1000
                        ),
                        "content_length": None,
                        "error": None,
                        "fetched_at": _utc_now(),
                        "attempt_count": 1,
                        "method": "HEAD",
                    }
                )
                return self.get(url)
            return self._record({
                "url": url,
                "final_url": resp.url,
                "ok": True,
                "status_code": resp.status_code,
                "redirect_chain": [
                    {"status": r.status_code, "url": r.url} for r in resp.history
                ],
                "headers": {k.lower(): v for k, v in resp.headers.items()},
                "raw_headers": resp.headers,
                "content": None,
                "text": None,
                "encoding": resp.encoding,
                "elapsed_ms": int(resp.elapsed.total_seconds() * 1000),
                "content_length": None,
                "error": None,
                "fetched_at": _utc_now(),
                "attempt_count": 1,
                "method": "HEAD",
            })
        except requests.RequestException as exc:
            self._record(
                {
                    "url": url,
                    "final_url": url,
                    "ok": False,
                    "status_code": None,
                    "redirect_chain": [],
                    "headers": {},
                    "raw_headers": None,
                    "content": None,
                    "text": None,
                    "encoding": None,
                    "elapsed_ms": None,
                    "content_length": None,
                    "error": f"{type(exc).__name__}: {exc}",
                    "fetched_at": _utc_now(),
                    "attempt_count": 1,
                    "method": "HEAD",
                }
            )
            return self.get(url)


# ── URL 유틸 (regex 없이 urllib 로 구조 분해) ──────────────────────────


def normalize_root(url: str) -> str:
    """입력 URL 에서 scheme://host 루트를 만든다. scheme 없으면 https 가정."""
    url = (url or "").strip()
    if not url:
        return ""
    if "://" not in url:
        url = "https://" + url
    p = urlparse(url)
    scheme = p.scheme or "https"
    netloc = p.netloc or p.path.split("/")[0]
    return f"{scheme}://{netloc}"


def host_of(url: str) -> str:
    try:
        return urlparse(url if "://" in url else "https://" + url).netloc.lower()
    except Exception:
        return ""


def join_root(root: str, path: str) -> str:
    return root.rstrip("/") + "/" + path.lstrip("/")


def same_host(a: str, b: str) -> bool:
    ha, hb = host_of(a), host_of(b)
    # www 차이는 동일 호스트로 취급
    return ha.removeprefix("www.") == hb.removeprefix("www.") and bool(ha)
