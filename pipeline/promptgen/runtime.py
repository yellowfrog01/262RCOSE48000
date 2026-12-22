"""promptgen.runtime — LLM 호출(call_llm)·생성 예산(GenerationBudget)·오류 클래스·실행 상태(GEN_*)·실패/인보케이션 원장 기록.

02_generate_prompts.py 에서 분리(동작 불변). 엔트리포인트·main 은 02 에 남아 있다.
"""

import json
import math
import os
import tempfile
import time
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Dict, Optional

from anthropic import Anthropic

import config

from .settings import GEN_MAX_TOKENS, PROMPT_GENERATION_MODEL


# ── 실행 상태(프로세스 단위) ──────────────────────────────────────────────
# 02.main() 이 매 실행 시작에 재설정한다. 반드시 `runtime.GEN_BUDGET = ...` 처럼 이 모듈
# 속성으로 읽고 써야 한다 — `from .runtime import GEN_BUDGET` 은 스냅샷이라 갱신이 안 보인다.
GEN_USAGE: Counter = Counter()
GEN_USAGE_BY_MODEL: Dict[str, Counter] = defaultdict(Counter)
GEN_BUDGET = None
GEN_FAILURE_REPORT: Optional[Path] = None
GEN_INVOCATION_REPORT: Optional[Path] = None
GEN_ATTEMPT_REPORT: Optional[Path] = None  # 첫 유료 호출 직전에 남긴다. 이게 없으면 돈을 쓰지 않은 것이다.
GEN_INVOCATION_ID = ""


# ──────────────────────────────────────────────────────────────────────
# LLM 호출
# ──────────────────────────────────────────────────────────────────────


class GenerationCallError(RuntimeError):
    pass


class AmbiguousGenerationError(GenerationCallError):
    pass


class GenerationBudgetExceeded(GenerationCallError):
    pass


class GenerationCompletenessError(GenerationCallError):
    """Raised when a generated candidate is partial and must not be published."""


class GenerationArtifactError(GenerationCallError):
    """Raised when staged generation artifacts cannot be safely published."""


class GenerationBudget:
    def __init__(self, limit_usd: Optional[float]):
        self.limit = None if limit_usd is None else float(limit_usd)
        if self.limit is not None and (not math.isfinite(self.limit) or self.limit < 0):
            raise ValueError("generation budget must be finite and nonnegative")
        self.spent = 0.0
        self.ambiguous_reserved = 0.0

    def reservation(self, model: str, prompt: str) -> float:
        from cost_utils import parser_pricing_error

        problem = parser_pricing_error(model)
        if problem:
            raise GenerationCallError(problem)
        pricing = config.PRICING[model]
        input_bound = len(str(prompt or "").encode("utf-8")) + 8192
        input_rate = max(
            float(pricing["input"]),
            float(pricing["cache_read"]),
            float(pricing["cache_write"]),
        )
        return input_bound * input_rate / 1e6 + GEN_MAX_TOKENS * float(pricing["output"]) / 1e6

    def reserve(self, model: str, prompt: str) -> float:
        amount = self.reservation(model, prompt)
        if self.limit is not None and self.spent + amount > self.limit + 1e-12:
            raise GenerationBudgetExceeded("02 generation budget exhausted before API call")
        return amount

    def settle_usage(self, model: str, usage: Any) -> float:
        from cost_utils import cost_claude

        cost = cost_claude(
            model,
            int(getattr(usage, "input_tokens", 0) or 0),
            int(getattr(usage, "output_tokens", 0) or 0),
            int(getattr(usage, "cache_read_input_tokens", 0) or 0),
            int(getattr(usage, "cache_creation_input_tokens", 0) or 0),
        )
        if not math.isfinite(cost) or cost < 0:
            raise GenerationCallError("invalid generation usage cost")
        self.spent += cost
        if self.limit is not None and self.spent > self.limit + 1e-12:
            raise GenerationBudgetExceeded("02 actual API cost exceeded its reservation")
        return cost

    def settle_ambiguous(self, reservation: float) -> None:
        self.spent += reservation
        self.ambiguous_reserved += reservation


def _persist_generation_failure(reason: str, *, ambiguous: bool) -> None:
    if GEN_FAILURE_REPORT is None:
        return
    payload = {
        "status": "blocked" if ambiguous else "failed",
        "reason": reason[:500],
        "usage": dict(GEN_USAGE),
        "usage_by_model": {model: dict(value) for model, value in GEN_USAGE_BY_MODEL.items()},
        "cost_usd": round(float(getattr(GEN_BUDGET, "spent", 0.0) or 0.0), 8),
        "ambiguous_reserved_usd": round(
            float(getattr(GEN_BUDGET, "ambiguous_reserved", 0.0) or 0.0), 8
        ),
        "generation_invocation_id": GEN_INVOCATION_ID,
    }
    write_prompt_quality_report(GEN_FAILURE_REPORT, payload)
    _persist_generation_invocation(
        status="blocked" if ambiguous else "failed",
        reused=False,
    )


def _persist_generation_invocation(*, status: str, reused: bool) -> None:
    if GEN_INVOCATION_REPORT is None:
        return
    write_prompt_quality_report(
        GEN_INVOCATION_REPORT,
        {
            "generation_invocation_id": GEN_INVOCATION_ID,
            "status": status,
            "reused": bool(reused),
            "cost_usd": 0.0 if reused else round(
                float(getattr(GEN_BUDGET, "spent", 0.0) or 0.0), 8
            ),
            "ambiguous_reserved_usd": round(
                float(getattr(GEN_BUDGET, "ambiguous_reserved", 0.0) or 0.0), 8
            ),
        },
    )


def _retryable_llm_error(exc: Exception) -> bool:
    text = str(exc).lower()
    terminal = (
        "insufficient_quota", "authentication", "invalid api key", "permission",
        "not_found", "invalid_request", "bad request",
    )
    if any(marker in text for marker in terminal):
        return False
    return any(marker in text for marker in ("429", "rate limit"))


def call_llm(
    client: Anthropic,
    prompt: str,
    max_retries: int = 2,
    *,
    model: str = PROMPT_GENERATION_MODEL,
) -> str:
    last_err = None
    for attempt in range(max_retries + 1):
        GEN_USAGE["attempts"] += 1
        try:
            reservation = GEN_BUDGET.reserve(model, prompt) if GEN_BUDGET is not None else 0.0
        except GenerationCallError as exc:
            _persist_generation_failure(str(exc), ambiguous=False)
            raise
        if not GEN_USAGE["dispatched_attempts"]:
            if GEN_ATTEMPT_REPORT is not None:
                write_prompt_quality_report(
                    GEN_ATTEMPT_REPORT, {"generation_invocation_id": GEN_INVOCATION_ID},
                )
            print("GENERATION_PAID_START", flush=True)
        GEN_USAGE["dispatched_attempts"] += 1
        try:
            resp = client.messages.create(
                model=model,
                max_tokens=GEN_MAX_TOKENS,
                messages=[{"role": "user", "content": prompt}],
            )
            usage = getattr(resp, "usage", None)
            usage_input = (
                int(getattr(usage, "input_tokens", 0) or 0)
                + int(getattr(usage, "cache_read_input_tokens", 0) or 0)
                + int(getattr(usage, "cache_creation_input_tokens", 0) or 0)
            )
            usage_output = int(getattr(usage, "output_tokens", 0) or 0)
            if usage_input <= 0 or usage_output <= 0:
                if GEN_BUDGET is not None:
                    GEN_BUDGET.settle_ambiguous(reservation)
                message = "AMBIGUOUS_PAID_OUTCOME: 02 provider usage ledger missing"
                _persist_generation_failure(message, ambiguous=True)
                raise AmbiguousGenerationError(message)
            if GEN_BUDGET is not None:
                GEN_BUDGET.settle_usage(model, usage)
            delta = {
                "calls": 1,
                "input_tokens": int(getattr(usage, "input_tokens", 0) or 0),
                "output_tokens": int(getattr(usage, "output_tokens", 0) or 0),
                "cache_read_tokens": int(getattr(usage, "cache_read_input_tokens", 0) or 0),
                "cache_write_tokens": int(getattr(usage, "cache_creation_input_tokens", 0) or 0),
            }
            GEN_USAGE.update(delta)
            GEN_USAGE_BY_MODEL[model].update(delta)
            text = next((b.text for b in resp.content if b.type == "text"), "").strip()
            if text:
                return text
            last_err = RuntimeError("빈 응답")
        except Exception as e:
            last_err = e
            if isinstance(e, AmbiguousGenerationError):
                raise
            if isinstance(e, GenerationCallError):
                _persist_generation_failure(str(e), ambiguous=False)
                raise
            if _retryable_llm_error(e):
                pass
            elif any(
                marker in str(e).lower()
                for marker in ("authentication", "invalid api key", "permission", "bad request")
            ):
                break
            else:
                if GEN_BUDGET is not None:
                    GEN_BUDGET.settle_ambiguous(reservation)
                message = f"AMBIGUOUS_PAID_OUTCOME: 02 generation API outcome unknown: {e}"
                _persist_generation_failure(message, ambiguous=True)
                raise AmbiguousGenerationError(message) from e
        if attempt < max_retries:
            time.sleep(min(2 ** attempt, 8))
    message = f"LLM 호출 실패: {last_err}"
    _persist_generation_failure(message, ambiguous=False)
    raise GenerationCallError(message)


# 원자적 JSON 기록 — 실패/인보케이션 원장과 품질 리포트가 공유(artifacts 도 사용).
def write_prompt_quality_report(path: Path, report: Dict) -> None:
    _atomic_write_json(path, report)


def _atomic_write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent), text=True)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(value, handle, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)

