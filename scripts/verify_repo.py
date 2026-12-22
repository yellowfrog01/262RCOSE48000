#!/usr/bin/env python3
"""Run repository checks without installing or changing dependencies.

``core`` validates the production Python pipeline and the main dashboard.
``all`` runs ``core`` first, then validates every TypeScript package under
``agents/`` and ``apps/``.  Missing ``node_modules`` is an explicit failure:
the verifier reports the exact ``npm ci`` command instead of downloading
packages implicitly.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Sequence


REPO_ROOT = Path(__file__).resolve().parents[1]
PYTHON_TARGETS = (
    "audit_pipeline",
    "blog_audit",
    "common",
    "intake",
    "ops",
    "pipeline",
    "scripts",
    "tech_audit",
    "tests",
)


def python_bin() -> str:
    """레포 .venv 우선. 시스템 python3 로 이 스크립트를 불러도 의존성이 있는 쪽으로 시험한다."""
    venv = REPO_ROOT / ".venv" / "bin" / "python"
    return str(venv) if venv.exists() else sys.executable


@dataclass
class CheckResult:
    name: str
    status: str
    duration_s: float = 0.0
    detail: str = ""


class Verifier:
    def __init__(self, *, fail_fast: bool) -> None:
        self.fail_fast = fail_fast
        self.results: List[CheckResult] = []
        self.stopped_early = False

    @property
    def should_stop(self) -> bool:
        return self.fail_fast and any(result.status == "FAIL" for result in self.results)

    def record(self, name: str, status: str, *, duration_s: float = 0.0, detail: str = "") -> None:
        self.results.append(CheckResult(name, status, duration_s, detail))
        suffix = f" ({duration_s:.1f}s)" if duration_s else ""
        print(f"[{status}] {name}{suffix}", flush=True)
        if detail:
            print(f"       {detail}", flush=True)

    def run_command(
        self,
        name: str,
        command: Sequence[str],
        *,
        cwd: Path,
        env_overrides: Optional[Dict[str, str]] = None,
    ) -> bool:
        if self.should_stop:
            self.stopped_early = True
            return False

        relative_cwd = _relative(cwd)
        display = " ".join(command)
        print(f"\n[RUN ] {name}", flush=True)
        print(f"       cwd={relative_cwd} $ {display}", flush=True)
        env = os.environ.copy()
        if env_overrides:
            env.update(env_overrides)
        started = time.monotonic()
        try:
            completed = subprocess.run(list(command), cwd=str(cwd), env=env, check=False)
        except OSError as exc:
            self.record(
                name,
                "FAIL",
                duration_s=time.monotonic() - started,
                detail=f"명령을 시작하지 못했습니다: {exc}",
            )
            return False

        duration = time.monotonic() - started
        if completed.returncode == 0:
            self.record(name, "PASS", duration_s=duration)
            return True
        self.record(
            name,
            "FAIL",
            duration_s=duration,
            detail=f"exit code {completed.returncode}: {relative_cwd} $ {display}",
        )
        return False

    def require_node_dependencies(self, package_dir: Path, *, label: str) -> bool:
        if shutil.which("npm") is None:
            self.record(label, "FAIL", detail="npm을 찾을 수 없습니다. Node.js/npm을 먼저 설치하세요.")
            return False
        if (package_dir / "node_modules").is_dir():
            return True

        install = "npm ci" if (package_dir / "package-lock.json").is_file() else "npm install"
        self.record(
            label,
            "FAIL",
            detail=f"node_modules 없음. 설치: cd {_relative(package_dir)} && {install}",
        )
        return False

    def run_core(self) -> None:
        targets = [target for target in PYTHON_TARGETS if (REPO_ROOT / target).exists()]
        self.run_command(
            "python: compileall",
            [python_bin(), "-m", "compileall", "-q", *targets],
            cwd=REPO_ROOT,
        )
        self.run_command(
            "python: unittest",
            [python_bin(), "-m", "unittest", "discover", "-s", "tests"],
            cwd=REPO_ROOT,
            # 전체 시험(tests/test_clinic_e2e.py)이 node_modules 없다고 조용히 건너뛰지 못하게 한다.
            env_overrides={"CLINIC_E2E_REQUIRED": "1"},
        )
        if self.should_stop:
            self.stopped_early = True
            return

        dashboard = REPO_ROOT / "dashboard"
        if not self.require_node_dependencies(dashboard, label="dashboard: dependencies"):
            if self.should_stop:
                self.stopped_early = True
            return

        self.run_command("dashboard: test", ["npm", "test"], cwd=dashboard)
        self.run_command("dashboard: lint", ["npm", "run", "lint"], cwd=dashboard)
        self.run_command("dashboard: typecheck", ["npm", "run", "typecheck"], cwd=dashboard)
        self.run_command(
            "dashboard: build",
            ["npm", "run", "build"],
            cwd=dashboard,
            env_overrides={
                "AIEO_BUNDLE_LOCAL_BRANDS": "0",
                "NEXT_TELEMETRY_DISABLED": "1",
            },
        )

    def run_package(self, package_dir: Path) -> None:
        relative = _relative(package_dir)
        try:
            package = json.loads((package_dir / "package.json").read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            self.record(f"{relative}: package.json", "FAIL", detail=str(exc))
            return
        if not isinstance(package, dict):
            self.record(f"{relative}: package.json", "FAIL", detail="최상위 JSON이 object가 아닙니다.")
            return

        package_name = str(package.get("name") or relative)
        prefix = f"{package_name} [{relative}]"
        if not self.require_node_dependencies(package_dir, label=f"{prefix}: dependencies"):
            return

        scripts = package.get("scripts") if isinstance(package.get("scripts"), dict) else {}
        self.run_npm_script(package_dir, prefix, scripts, "typecheck", required=True)
        self.run_npm_script(package_dir, prefix, scripts, "test", required=False)

    def run_npm_script(
        self,
        package_dir: Path,
        prefix: str,
        scripts: Dict[str, object],
        script: str,
        *,
        required: bool,
    ) -> None:
        name = f"{prefix}: {script}"
        if self.should_stop:
            self.stopped_early = True
            return
        if script not in scripts:
            if required:
                self.record(name, "FAIL", detail=f"package.json scripts.{script}가 없습니다.")
            else:
                self.record(name, "SKIP", detail=f"scripts.{script} 미정의")
            return
        self.run_command(name, ["npm", "run", script], cwd=package_dir)

    def run_all_packages(self) -> None:
        package_files = sorted((REPO_ROOT / "agents").glob("*/package.json"))
        package_files += sorted((REPO_ROOT / "apps").glob("*/package.json"))
        for package_file in package_files:
            if self.should_stop:
                self.stopped_early = True
                break
            self.run_package(package_file.parent)

    def print_summary(self, mode: str) -> int:
        counts = {
            status: sum(result.status == status for result in self.results)
            for status in ("PASS", "FAIL", "SKIP")
        }
        print("\n" + "=" * 72)
        print(f"검증 요약: mode={mode} PASS={counts['PASS']} FAIL={counts['FAIL']} SKIP={counts['SKIP']}")
        if self.stopped_early:
            print("fail-fast로 첫 실패 이후 검증을 중단했습니다.")
        failures = [result for result in self.results if result.status == "FAIL"]
        if failures:
            print("실패 항목:")
            for result in failures:
                detail = f" — {result.detail}" if result.detail else ""
                print(f"  - {result.name}{detail}")
            return 1
        print("모든 필수 검증을 통과했습니다.")
        return 0


def _relative(path: Path) -> str:
    try:
        relative = path.resolve().relative_to(REPO_ROOT)
    except ValueError:
        return str(path)
    return "." if str(relative) == "." else str(relative)


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="aao-gn 저장소 검증 (의존성을 자동 설치하지 않음)",
    )
    parser.add_argument(
        "mode",
        choices=("core", "all"),
        nargs="?",
        default="core",
        help="core=운영 Python+dashboard, all=core+모든 agents/apps (기본: core)",
    )
    parser.add_argument(
        "--fail-fast",
        action="store_true",
        help="첫 실패에서 즉시 중단 (기본은 가능한 검증을 계속 실행)",
    )
    return parser.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)
    verifier = Verifier(fail_fast=args.fail_fast)
    print(f"repository: {REPO_ROOT}")
    print(f"mode: {args.mode} | fail_fast: {args.fail_fast}")
    verifier.run_core()
    if args.mode == "all" and not verifier.should_stop:
        verifier.run_all_packages()
    return verifier.print_summary(args.mode)


if __name__ == "__main__":
    raise SystemExit(main())
