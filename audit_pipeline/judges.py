"""Tech/Blog verdicts (deterministic + opt-in LLM) and the report-agent runner.

``_run_llm_judge`` shells out to the claude CLI with a ``.claude/agents/*.md`` agent;
``_agent_source``/``_judge_source`` name the files hashed into judge/report checkpoints."""

from __future__ import annotations

import glob
import json
import os
import subprocess
from typing import Dict, List, Optional, Tuple

from audit_pipeline import settings
from audit_pipeline.settings import AMBIGUOUS_PAID_OUTCOME
from audit_pipeline.state import _current_stage_output, _sha256_file
from blog_audit import judge as blog_verdict
from common.proc import log
from tech_audit import judge as tech_verdict


def _md_snapshot(brand_dir: str, kind: str) -> Dict[str, Tuple[int, str]]:
    sub = "" if kind == "report" else kind
    found: Dict[str, Tuple[int, str]] = {}
    for path in glob.glob(os.path.join(brand_dir, sub, f"{kind}_*.md")):
        try:
            found[path] = (os.stat(path).st_mtime_ns, _sha256_file(path))
        except OSError:
            pass
    return found


def _latest_md(brand_dir: str, kind: str) -> str:
    snap = _md_snapshot(brand_dir, kind)
    return max(snap, key=lambda p: (snap[p][0], p), default="")


def _run_llm_judge(
    brand_dir: str,
    slug: str,
    agent: str,
    kind: str,
    model: str,
    prompt: Optional[str] = None,
) -> Tuple[bool, float, str, str]:
    prompt = prompt or (
        f"brands/{slug}/{kind}/ 의 최신 {kind}_*.json을 읽고 {agent} 워크플로우대로 "
        f"판정해 같은 폴더에 {kind}_<날짜>.md를 작성해줘. 원자료 밖의 내용은 추측하지 말 것."
    )
    cmd = [
        settings.CLAUDE_BIN, "-p", prompt, "--agent", agent,
        "--permission-mode", "acceptEdits", "--allowedTools", "Read", "Write", "Bash",
        "--output-format", "json",
    ]
    if model:
        cmd += ["--model", model]
    before = _md_snapshot(brand_dir, kind)
    try:
        proc = subprocess.run(cmd, cwd=settings.REPO_ROOT, capture_output=True, text=True, timeout=settings.JUDGE_TIMEOUT_S)
    except FileNotFoundError:
        return False, 0.0, "", f"claude 바이너리 없음: {settings.CLAUDE_BIN}"
    except subprocess.TimeoutExpired:
        return False, 0.0, "", f"{AMBIGUOUS_PAID_OUTCOME} 타임아웃 {settings.JUDGE_TIMEOUT_S}s; 과금 여부 불명"

    cost, is_error, message = 0.0, False, ""
    try:
        data = json.loads(proc.stdout)
        cost = float((data.get("usage") or {}).get("total_cost_usd") or data.get("total_cost_usd") or 0.0)
        is_error = bool(data.get("is_error"))
        message = str(data.get("result") or "")[:300]
    except Exception:
        message = (proc.stderr or proc.stdout or "")[:300]
    after = _md_snapshot(brand_dir, kind)
    changed = [path for path, sig in after.items() if before.get(path) != sig]
    output = max(changed, key=lambda p: (after[p][0], p), default="")
    if proc.returncode != 0 or is_error or not output:
        reason = message or ("판정 산출물 미생성" if not output else f"exit={proc.returncode}")
        return False, cost, "", reason
    return True, cost, output, ""


def run_judge(
    brand_dir: str,
    slug: str,
    agent: str,
    kind: str,
    model: str,
    prompt: Optional[str] = None,
) -> Tuple[bool, float]:
    """Backward compatible wrapper around the opt-in LLM judge."""
    ok, cost, _path, _error = _run_llm_judge(brand_dir, slug, agent, kind, model, prompt)
    return ok, cost


def _run_verdict(
    raw_path: str,
    brand_dir: str,
    slug: str,
    kind: str,
    model: str,
) -> Tuple[bool, float, str, str]:
    """Use deterministic verdicts; optionally fall back to an LLM."""
    try:
        runner = tech_verdict.run if kind == "tech_audit" else blog_verdict.run
        output = runner(raw_path)
        if output and os.path.isfile(output) and _sha256_file(output):
            return True, 0.0, output, ""
        error = "결정론 판정 산출물 미생성"
    except Exception as exc:
        error = f"결정론 판정 실패: {exc}"
    if not settings.LLM_JUDGE_ENABLED:
        return False, 0.0, "", error
    agent = "tech-audit-agent" if kind == "tech_audit" else "blog-audit-agent"
    log(f"  {kind}: 결정론 판정 실패, opt-in LLM fallback 실행")
    return _run_llm_judge(brand_dir, slug, agent, kind, model)


def _report_inputs(brand_dir: str, *, include_geo: bool = True) -> List[str]:
    """Return the compact, curated report context (no raw/parsed responses)."""
    inputs = [
        _current_stage_output(brand_dir, "tech.judge"),
        _current_stage_output(brand_dir, "blog.judge"),
    ]
    if include_geo:
        dashboard = _current_stage_output(brand_dir, "geo.06")
        for name in (
            "summary.json",
            "category_cards.csv",
            "by_prompt_type.csv",
            "h2h_by_competitor.csv",
            "comp_only_by_competitor.csv",
            "opportunity.csv",
        ):
            path = os.path.join(dashboard, name)
            if os.path.isfile(path):
                inputs.append(path)
    return [path for path in inputs if path and os.path.isfile(path)]


def _run_report(
    brand_dir: str,
    slug: str,
    model: str,
    *,
    include_geo: bool = True,
) -> Tuple[bool, float, str, str]:
    allowed = _report_inputs(brand_dir, include_geo=include_geo)
    # The Claude subprocess runs from REPO_ROOT to load the project agent.
    # A caller may nevertheless supply a brand config outside that root (for
    # example, a disposable export/verification copy), so relative
    # brands/<slug> paths would point at the wrong brand directory.
    absolute = [os.path.abspath(path) for path in allowed]
    listed = "\n".join(f"- {path}" for path in absolute)
    output_pattern = os.path.join(os.path.abspath(brand_dir), "report_<YYYY-MM-DD>.md")
    prompt = (
        "아래에 명시한 절대 경로 파일만 읽고 report-agent 워크플로우대로 "
        f"반드시 {output_pattern} 패턴의 파일을 작성해줘. "
        "다른 경로에는 쓰지 말 것.\n"
        f"{listed}\n"
        "raw JSON, raw_responses.json, parsed_results.csv는 읽지 말 것. "
        "원자료에 없는 내용은 추측하지 말 것."
    )
    return _run_llm_judge(brand_dir, slug, "report-agent", "report", model, prompt)


def run_report(brand_dir: str, slug: str, model: str) -> Tuple[bool, float]:
    ok, cost, _path, _error = _run_report(brand_dir, slug, model)
    return ok, cost


def _judge_source(kind: str) -> str:
    module = tech_verdict if kind == "tech_audit" else blog_verdict
    return str(getattr(module, "__file__", "") or "")


def _agent_source(agent: str) -> str:
    return os.path.join(settings.REPO_ROOT, ".claude", "agents", f"{agent}.md")
