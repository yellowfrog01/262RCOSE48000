"""지도 플랫폼 공식 API 검색 — 네이버 검색 API(지역)·카카오 로컬 API(키워드 장소 검색)·구글 Places API(Text Search, New).

- 키는 환경변수로만 받는다. 키가 없으면 NoKey(호출하지 않음). 키는 헤더로만 보내고 URL·쿼리·오류 문자열에 넣지 않는다.
- HTTP 는 주입 가능한 함수(http)로 한다. 시험은 대역을 넣는다. 기본은 requests.
- 타임아웃·재시도 1회(연결 오류·시간 초과·5xx·429). 실패는 PlatformError(code) — code 는 고정 낱말뿐이다.
- 응답의 HTML 태그(<b> 등)·엔티티는 지운다.

요청·응답 필드 이름은 아래 상수에만 둔다(문서가 바뀌면 여기만 고친다). 확인한 문서는 작업 3 보고서에 적었다.
- 카카오·구글: 공식 문서 확인(2026-11-16).
- 네이버: 공식 문서 페이지를 이 환경에서 열지 못해 **문서 미확인**이다. 아래 NAVER_* 상수를 운영 전에 문서와 대조할 것.
"""
from __future__ import annotations

import html
import re
from typing import Any, Callable, Dict, List, Mapping, MutableMapping, Optional, Tuple

import requests

PLATFORMS = ("naver", "kakao", "google")
PLATFORM_LABELS = {"naver": "네이버", "kakao": "카카오", "google": "구글"}

ENV_KEYS: Dict[str, Tuple[str, ...]] = {
    "naver": ("NAVER_CLIENT_ID", "NAVER_CLIENT_SECRET"),
    "kakao": ("KAKAO_REST_API_KEY",),
    "google": ("GOOGLE_PLACES_API_KEY",),
}

TIMEOUT_S = 10.0
RETRIES = 1  # 첫 시도 + 재시도 1회

# ── 네이버 검색 API(지역) — 문서 미확인 ──────────────────────────────────
NAVER_URL = "https://openapi.naver.com/v1/search/local.json"
NAVER_HEADER_ID = "X-Naver-Client-Id"
NAVER_HEADER_SECRET = "X-Naver-Client-Secret"
NAVER_PARAMS = {"display": 5, "start": 1, "sort": "random"}
NAVER_ITEMS = "items"
NAVER_FIELDS = {"place_name": "title", "address": "address", "road_address": "roadAddress", "phone": "telephone"}
NAVER_URL_FIELD = None  # 지역 검색 응답의 link 는 병원 홈페이지라 지도 주소가 아니다

# ── 카카오 로컬 API 키워드로 장소 검색 — https://developers.kakao.com/docs/latest/ko/local/dev-guide ──
KAKAO_URL = "https://dapi.kakao.com/v2/local/search/keyword.json"
KAKAO_AUTH_PREFIX = "KakaoAK "
KAKAO_PARAMS = {"size": 10, "page": 1}  # size 1~15
KAKAO_ITEMS = "documents"
KAKAO_FIELDS = {"place_name": "place_name", "address": "address_name", "road_address": "road_address_name",
                "phone": "phone"}
KAKAO_URL_FIELD = "place_url"

# ── 구글 Places API Text Search(New) — https://developers.google.com/maps/documentation/places/web-service/text-search ──
GOOGLE_URL = "https://places.googleapis.com/v1/places:searchText"
GOOGLE_HEADER_KEY = "X-Goog-Api-Key"
GOOGLE_HEADER_FIELDS = "X-Goog-FieldMask"
# nationalPhoneNumber 가 들어가면 Text Search Enterprise 요금(문서: 필드 마스크의 가장 높은 SKU)
GOOGLE_FIELD_MASK = "places.id,places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.googleMapsUri"
GOOGLE_BODY = {"languageCode": "ko", "regionCode": "KR", "pageSize": 5}
GOOGLE_ITEMS = "places"

Place = Dict[str, Optional[str]]
HttpFn = Callable[..., Tuple[int, Any]]


class NoKey(Exception):
    """키가 없는 플랫폼 — 오류가 아니라 '확인 못 함'."""


class PlatformError(Exception):
    """호출 실패. code 는 고정 낱말(http_<상태>·timeout·network·bad_response)이라 키·응답 원문이 섞이지 않는다."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def _env(env: Optional[Mapping[str, str]]) -> Mapping[str, str]:
    import os

    return os.environ if env is None else env


def _keys(platform: str, env: Optional[Mapping[str, str]]) -> Optional[List[str]]:
    source = _env(env)
    values = [str(source.get(name) or "").strip() for name in ENV_KEYS[platform]]
    return values if all(values) else None


def has_key(platform: str, env: Optional[Mapping[str, str]] = None) -> bool:
    return _keys(platform, env) is not None


def available_platforms(env: Optional[Mapping[str, str]] = None) -> List[str]:
    return [p for p in PLATFORMS if has_key(p, env)]


def default_http(method: str, url: str, *, headers: Mapping[str, str], params: Optional[Mapping[str, Any]] = None,
                 body: Optional[Mapping[str, Any]] = None, timeout: float) -> Tuple[int, Any]:
    """(상태 코드, JSON 또는 None). 연결 오류·시간 초과는 requests 예외 그대로 올린다(search 가 낱말로 바꾼다)."""
    resp = requests.request(method, url, headers=dict(headers), params=params, json=body, timeout=timeout)
    try:
        data = resp.json()
    except ValueError:
        data = None
    return resp.status_code, data


_TAG = re.compile(r"<[^>]*>")


def clean(value: Any) -> Optional[str]:
    if value is None:
        return None
    text = html.unescape(_TAG.sub("", str(value)))
    text = re.sub(r"\s+", " ", text).strip()
    return text or None


def clean_address(value: Any) -> Optional[str]:
    text = clean(value)
    if not text:
        return None
    text = re.sub(r"^대한민국\s*", "", text)  # 구글 formattedAddress 머리말
    text = re.sub(r"^\d{5}\s+", "", text)    # 앞에 붙은 우편번호
    return text or None


def _request(http: HttpFn, method: str, url: str, *, headers: Mapping[str, str], params: Optional[Mapping[str, Any]],
             body: Optional[Mapping[str, Any]], timeout: float, meter: Optional[MutableMapping[str, int]]) -> Any:
    last = "network"
    for _ in range(1 + RETRIES):
        if meter is not None:
            meter["requests"] = int(meter.get("requests") or 0) + 1
        try:
            status, data = http(method, url, headers=headers, params=params, body=body, timeout=timeout)
        except (TimeoutError, requests.Timeout):
            last = "timeout"
            continue
        except Exception:  # 연결 오류 등. 예외 문자열은 버린다(주소·헤더가 섞일 수 있음)
            last = "network"
            continue
        if status == 429 or int(status) >= 500:
            last = f"http_{int(status)}"
            continue
        if int(status) != 200:
            raise PlatformError(f"http_{int(status)}")
        return data
    raise PlatformError(last)


def _items(data: Any, key: str) -> List[Mapping[str, Any]]:
    if data is None or not isinstance(data, Mapping):
        raise PlatformError("bad_response")
    items = data.get(key, [])
    if items is None:
        return []
    if not isinstance(items, list):
        raise PlatformError("bad_response")
    return [i for i in items if isinstance(i, Mapping)]


def _place(platform: str, item: Mapping[str, Any], fields: Mapping[str, str], url_field: Optional[str]) -> Place:
    return {
        "platform": platform,
        "place_name": clean(item.get(fields["place_name"])),
        "address": clean_address(item.get(fields["address"])),
        "road_address": clean_address(item.get(fields["road_address"])),
        "phone": clean(item.get(fields["phone"])),
        "url": clean(item.get(url_field)) if url_field else None,
    }


def search(platform: str, name: str, region: str, *, env: Optional[Mapping[str, str]] = None,
           http: Optional[HttpFn] = None, timeout: float = TIMEOUT_S,
           meter: Optional[MutableMapping[str, int]] = None) -> List[Place]:
    """플랫폼 검색 → Place 목록. 키 없음은 NoKey, 실패는 PlatformError. meter["requests"] 에 보낸 요청 수를 더한다."""
    if platform not in PLATFORMS:
        raise ValueError(f"unknown platform: {platform}")
    keys = _keys(platform, env)
    if keys is None:
        raise NoKey(platform)
    http = http or default_http
    query = f"{region} {name}".strip() if region else name
    if platform == "naver":
        data = _request(http, "GET", NAVER_URL,
                        headers={NAVER_HEADER_ID: keys[0], NAVER_HEADER_SECRET: keys[1]},
                        params={"query": query, **NAVER_PARAMS}, body=None, timeout=timeout, meter=meter)
        return [_place("naver", i, NAVER_FIELDS, NAVER_URL_FIELD) for i in _items(data, NAVER_ITEMS)]
    if platform == "kakao":
        data = _request(http, "GET", KAKAO_URL, headers={"Authorization": f"{KAKAO_AUTH_PREFIX}{keys[0]}"},
                        params={"query": query, **KAKAO_PARAMS}, body=None, timeout=timeout, meter=meter)
        return [_place("kakao", i, KAKAO_FIELDS, KAKAO_URL_FIELD) for i in _items(data, KAKAO_ITEMS)]
    data = _request(http, "POST", GOOGLE_URL,
                    headers={GOOGLE_HEADER_KEY: keys[0], GOOGLE_HEADER_FIELDS: GOOGLE_FIELD_MASK,
                             "Content-Type": "application/json"},
                    params=None, body={"textQuery": query, **GOOGLE_BODY}, timeout=timeout, meter=meter)
    out: List[Place] = []
    for item in _items(data, GOOGLE_ITEMS):
        display = item.get("displayName")
        out.append({
            "platform": "google",
            "place_name": clean(display.get("text") if isinstance(display, Mapping) else display),
            "address": clean_address(item.get("formattedAddress")),
            "road_address": None,  # Text Search 는 도로명·지번을 나눠 주지 않는다(formattedAddress 하나)
            "phone": clean(item.get("nationalPhoneNumber")),
            "url": clean(item.get("googleMapsUri")),
        })
    return out
