"""오케스트레이터 공통 헬퍼.

intake/process.py 와 audit_pipeline/run.py 에 verbatim 으로 복붙돼 있던
`log` / `_which_claude` 를 한 곳으로 모은다. 두 진입점 모두 레포 루트가
PYTHONPATH(또는 `python -m` 의 cwd)에 있으므로 `from common.proc import ...`
로 불러올 수 있다.
"""
import os
from datetime import datetime


def log(msg: str) -> None:
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}", flush=True)


def which_claude() -> str:
    """headless claude 바이너리 경로. 알려진 위치를 순서대로 보고 없으면 PATH 의존."""
    for p in (
        os.path.expanduser("~/.local/bin/claude"),
        "/usr/local/bin/claude",
        "/opt/homebrew/bin/claude",
    ):
        if os.path.exists(p):
            return p
    return "claude"  # PATH 에 의존
