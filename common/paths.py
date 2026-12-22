"""병원 작업 폴더 루트 해석. 환경변수 CLINIC_DATA_DIR, 기본 <repo>/brands."""
from __future__ import annotations

import os
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]


def clinic_data_dir() -> Path:
    raw = os.environ.get("CLINIC_DATA_DIR", "").strip()
    if raw:
        return Path(os.path.expanduser(raw)).resolve()
    return REPO_ROOT / "brands"
