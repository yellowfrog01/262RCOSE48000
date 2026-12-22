"""pipeline/config.py 에서 설정값을 안전하게 읽는 헬퍼.

tech_audit / blog_audit 는 top-level 모듈이라 `python -m tech_audit.collect`
로 실행된다. pipeline 디렉토리를 sys.path 에 넣어 기존 config 를 재사용하되,
config.py 가 없거나(샘플만 있는 환경) 키가 비어 있어도 graceful 하게
기본값으로 떨어진다. 수집기는 LLM 호출이 없어 API 키 없이도 동작한다.
"""

import os
import sys

_PIPELINE_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "pipeline"
)
if _PIPELINE_DIR not in sys.path:
    sys.path.insert(0, _PIPELINE_DIR)


def get(name: str, default):
    """config.<name> 을 반환. 없으면 default. import 실패도 default."""
    try:
        import config  # type: ignore
    except Exception:
        return default
    return getattr(config, name, default)


def load_brand_config(path: str) -> dict:
    """brand_config 정본 로더(pipeline/_brandcfg.load_brand_config) 위임.

    Supabase env 가 있으면 DB(brands·competitors)를 정본으로 병합하고, env 가 없거나
    오프라인이면 brand_config.json 파일 값을 그대로 쓴다(기존 파일 전용 동작과 동일).
    tech_audit·blog_audit 수집기는 반드시 이 경로로 읽는다 — 파일만 읽는 사본을 두지 말 것.
    """
    from _brandcfg import load_brand_config as _canonical  # pipeline/ 는 위에서 sys.path 에 주입됨

    return _canonical(path)
