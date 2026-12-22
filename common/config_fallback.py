"""pipeline/config.py(비밀, git 제외)가 없으면 config.sample.py 를 `config` 로 쓴다.

시험·키 없는 환경 전용. 실제 config.py 가 있으면 아무것도 하지 않는다.
"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

PIPELINE = Path(__file__).resolve().parents[1] / "pipeline"


def install() -> bool:
    """대체를 설치했으면 True."""
    if str(PIPELINE) not in sys.path:
        sys.path.insert(0, str(PIPELINE))
    if (PIPELINE / "config.py").exists() or "config" in sys.modules:
        return False
    spec = importlib.util.spec_from_file_location("config", PIPELINE / "config.sample.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    sys.modules["config"] = module
    return True
