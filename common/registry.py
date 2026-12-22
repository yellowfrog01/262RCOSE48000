"""엔진·언어 단일 정본(Python 쪽).

데이터는 같은 폴더의 ``registry.json`` 이 정본이다. 대시보드(``dashboard/lib/engines.ts``)는
Vercel 빌드가 ``dashboard/`` 만 보므로 상수를 복제하되, ``dashboard/tests/engines-registry.test.ts``
가 이 JSON 과의 일치를 강제한다. Python 쪽 사본은 ``tests/test_registry_parity.py`` 가 지킨다.

엔진·언어를 추가할 때는 registry.json 과 engines.ts 두 곳만 고치면 된다.

사용:
    from common.registry import ENGINES, LANGS, LANG_COUNTRY, lang_from_prompt_id

pipeline/ 스크립트는 숫자 파일명이라 레포 루트가 sys.path 에 없을 수 있다 —
각 스크립트가 import 전에 레포 루트를 sys.path 에 넣는다.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Dict, Tuple

_DATA = json.loads((Path(__file__).with_name("registry.json")).read_text(encoding="utf-8"))

# ── 엔진 ────────────────────────────────────────────────────────────
#: 표시·집계 순서가 곧 정본 순서.
ENGINES: Tuple[str, ...] = tuple(e["id"] for e in _DATA["engines"])
#: 표시 라벨(대시보드와 동일).
ENGINE_LABELS: Dict[str, str] = {e["id"]: e["label"] for e in _DATA["engines"]}
#: 03_run_audit 가 API 로 호출하는 엔진. browser 수집(rufus 등)은 제외 — 키·SDK 개념이 없다.
API_ENGINES: Tuple[str, ...] = tuple(e["id"] for e in _DATA["engines"] if e.get("collection") == "api")
#: 브라우저로만 수집하는 엔진(pipeline/rufus_collect.py 등).
BROWSER_ENGINES: Tuple[str, ...] = tuple(e["id"] for e in _DATA["engines"] if e.get("collection") == "browser")
#: API 엔진 → 키 환경변수명.
ENGINE_API_KEY_ENV: Dict[str, str] = {
    e["id"]: e["api_key_env"] for e in _DATA["engines"] if e.get("api_key_env")
}
#: API 엔진 → 필요한 SDK 모듈(importlib.util.find_spec 대상).
ENGINE_SDK_MODULE: Dict[str, str] = {
    e["id"]: e["sdk_module"] for e in _DATA["engines"] if e.get("sdk_module")
}

# ── 언어 ────────────────────────────────────────────────────────────
#: 프롬프트 언어 코드. 첫 항목(ko)이 접미사 없는 프롬프트의 기본 언어.
LANGS: Tuple[str, ...] = tuple(l["code"] for l in _DATA["langs"])
DEFAULT_LANG: str = LANGS[0]
#: prompt_id 접미사 태그(예: "en" → "EN" → "NEUTRAL-001-EN").
LANG_TAGS: Dict[str, str] = {l["code"]: l["tag"] for l in _DATA["langs"]}
LANG_LABELS: Dict[str, str] = {l["code"]: l["label"] for l in _DATA["langs"]}
#: 언어 → ISO 국가코드(user_location 폴백). es→US: 미국 내 스페인어 사용자 기준.
LANG_COUNTRY: Dict[str, str] = {l["code"]: l["country"] for l in _DATA["langs"]}


def lang_from_prompt_id(prompt_id: str, default: str = DEFAULT_LANG) -> str:
    """prompt_id 의 ``-<TAG>`` 접미사로 언어를 유도한다. 접미사가 없으면 default."""
    pid = str(prompt_id or "").strip().upper()
    for code, tag in LANG_TAGS.items():
        if pid.endswith(f"-{tag}"):
            return code
    return default


__all__ = [
    "ENGINES",
    "ENGINE_LABELS",
    "API_ENGINES",
    "BROWSER_ENGINES",
    "ENGINE_API_KEY_ENV",
    "ENGINE_SDK_MODULE",
    "LANGS",
    "DEFAULT_LANG",
    "LANG_TAGS",
    "LANG_LABELS",
    "LANG_COUNTRY",
    "lang_from_prompt_id",
]
