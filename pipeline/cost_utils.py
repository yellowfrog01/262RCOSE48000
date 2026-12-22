"""
비용 계산·추정 유틸 — 03_run_audit, 04_parse_responses, 사이클 estimator 공용.

핵심 가정:
- 03: 실제 runner와 동일한 멀티 엔진 CallPlan을 사용하고, 엔진별 실측 평균을 우선한다.
- 04 (Claude 파싱): system prompt가 캐시되어 두 번째 호출부터 cache_read 단가 적용.
  per-call 평균 토큰은 응답 길이에 따라 변동.
- 02 (생성): 회당 ~3K input + ~1K output 추정 (배치 크기에 따라 다름).
"""
from __future__ import annotations

import json
import math
import os
import sys
import importlib.util
from typing import Dict, List, Optional, Tuple

# config.py 경로 처리 (직접 실행 + module import 둘 다 지원)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import config as runtime_config  # noqa: E402

PRICING = getattr(runtime_config, "PRICING", {})
DEFAULT_MODEL = getattr(runtime_config, "MODEL", "")
PROMPT_GENERATION_MODEL = getattr(runtime_config, "PROMPT_GENERATION_MODEL", "claude-sonnet-5")
PROMPT_LOCALIZATION_MODEL = getattr(runtime_config, "PROMPT_LOCALIZATION_MODEL", "claude-haiku-5-5")
PARSER_CLAUDE_MODEL = getattr(runtime_config, "PARSER_CLAUDE_MODEL", getattr(runtime_config, "CLAUDE_MODEL", ""))
PARSER_MODEL_BY_CATEGORY = getattr(runtime_config, "PARSER_MODEL_BY_CATEGORY", {})
ANTHROPIC_API_KEY = os.getenv("ANTHROPIC_API_KEY") or getattr(runtime_config, "ANTHROPIC_API_KEY", "")
_RUNNER_MODULE = None


def _rate(model: str, key: str) -> float:
    p = PRICING.get(model, {})
    return float(p.get(key, 0.0))


class UnknownPricingError(ValueError):
    """Raised when a paid audit model cannot be costed safely."""


def pricing_error(model: str, engine: str = "") -> str:
    """Return a human-readable reason when audit pricing is incomplete."""
    pricing = PRICING.get(model)
    if not isinstance(pricing, dict):
        return f"PRICING[{model!r}] 항목 없음"
    required = {"search_call"}
    if engine == "anthropic":
        required.update(("input", "output", "cache_read"))
    elif engine != "searchapi":
        required.update(("input", "output", "cached_input"))
    missing = sorted(key for key in required if key not in pricing)
    if missing:
        return f"PRICING[{model!r}] 필수 단가 누락: {', '.join(missing)}"
    try:
        values = [float(pricing[key]) for key in required]
        if any(not math.isfinite(value) or value < 0 for value in values):
            return f"PRICING[{model!r}] 단가는 finite 0 이상이어야 함"
        positive_required = {"search_call"} if engine == "searchapi" else {
            "input", "output", "search_call"
        }
        if any(float(pricing[key]) <= 0 for key in positive_required):
            return f"PRICING[{model!r}] 유료 단가(input/output/search)는 0보다 커야 함"
    except (TypeError, ValueError):
        return f"PRICING[{model!r}] 단가가 숫자가 아님"
    return ""


def parser_pricing_error(model: str) -> str:
    """Return why an Anthropic structured-parser model cannot be costed."""
    pricing = PRICING.get(model)
    if not isinstance(pricing, dict):
        return f"PRICING[{model!r}] parser 항목 없음"
    required = {"input", "output", "cache_read", "cache_write"}
    missing = sorted(key for key in required if key not in pricing)
    if missing:
        return f"PRICING[{model!r}] parser 필수 단가 누락: {', '.join(missing)}"
    try:
        values = [float(pricing[key]) for key in required]
        if any(not math.isfinite(value) or value < 0 for value in values):
            return f"PRICING[{model!r}] parser 단가는 finite 0 이상이어야 함"
        if float(pricing["input"]) <= 0 or float(pricing["output"]) <= 0:
            return f"PRICING[{model!r}] parser input/output 단가는 0보다 커야 함"
    except (TypeError, ValueError):
        return f"PRICING[{model!r}] parser 단가가 숫자가 아님"
    return ""


def parser_api_available() -> bool:
    key = str(ANTHROPIC_API_KEY or "")
    return bool(key) and not key.startswith("sk-ant-...")


def require_generation_pricing(models: Optional[List[str]] = None) -> None:
    checked = models or [PROMPT_GENERATION_MODEL, PROMPT_LOCALIZATION_MODEL]
    problems = [parser_pricing_error(str(model)) for model in checked]
    problems = [problem for problem in problems if problem]
    if problems:
        raise UnknownPricingError("02 generation 미정가 호출 차단: " + "; ".join(problems))


def cost_openai(
    model: str,
    input_tokens: int,
    output_tokens: int,
    cached_tokens: int = 0,
    search_calls: int = 0,
) -> float:
    """OpenAI per-stage 비용 (USD)."""
    fresh = max(0, input_tokens - cached_tokens)
    return (
        fresh * _rate(model, "input") / 1e6
        + cached_tokens * _rate(model, "cached_input") / 1e6
        + output_tokens * _rate(model, "output") / 1e6
        + search_calls * _rate(model, "search_call")
    )


def cost_claude(
    model: str,
    input_tokens: int,
    output_tokens: int,
    cache_read_tokens: int = 0,
    cache_write_tokens: int = 0,
    search_calls: int = 0,
) -> float:
    """Anthropic per-stage 비용 (USD)."""
    # Anthropic usage exposes fresh input, cache read, and cache creation as disjoint counters.
    fresh = max(0, input_tokens)
    return (
        fresh * _rate(model, "input") / 1e6
        + cache_read_tokens * _rate(model, "cache_read") / 1e6
        + cache_write_tokens * _rate(model, "cache_write") / 1e6
        + output_tokens * _rate(model, "output") / 1e6
        + search_calls * _rate(model, "search_call")
    )


def cost_audit_call(engine: str, model: str, usage: Dict, *, strict: bool = False) -> float:
    """Cost one normalized 03 envelope using observed search-tool calls."""
    problem = pricing_error(model, engine)
    if problem:
        if strict:
            raise UnknownPricingError(problem)
        return 0.0
    inp = int(usage.get("prompt_tokens", 0) or 0)
    out = int(usage.get("completion_tokens", 0) or 0)
    cached = int(usage.get("cached_tokens", 0) or 0)
    searches = int(usage.get("search_calls", 0) or 0)
    if engine == "anthropic":
        return cost_claude(model, inp, out, cache_read_tokens=cached, search_calls=searches)
    return cost_openai(model, inp, out, cached_tokens=cached, search_calls=searches)


def actual_cost_from_audit_metadata(brand_dir: str) -> Optional[Dict]:
    """이전 audit_metadata.json에서 실제 사용 토큰 → 비용 추정."""
    p = os.path.join(brand_dir, "results", "audit_metadata.json")
    if not os.path.exists(p):
        return None
    with open(p, "r", encoding="utf-8") as f:
        meta = json.load(f)
    # 호환뷰는 다른 run에서 남은 파일일 수 있으므로 메타에 박힌 run 안의 뷰만 읽는다.
    run_id = str(meta.get("run_id") or "").strip()
    engine = str(meta.get("engine") or "openai").strip()
    if not run_id:
        return None
    raw_p = os.path.join(brand_dir, "results", "runs", run_id, f"raw_{engine}.json")
    if not os.path.exists(raw_p):
        return None
    with open(raw_p, "r", encoding="utf-8") as f:
        raw = json.load(f)
    in_tok = sum(r.get("usage", {}).get("prompt_tokens", 0) for r in raw)
    out_tok = sum(r.get("usage", {}).get("completion_tokens", 0) for r in raw)
    cached = sum(r.get("usage", {}).get("cached_tokens", 0) for r in raw)
    n_search = sum(
        int((r.get("usage", {}) or {}).get("search_calls", r.get("search_calls", 0)) or 0)
        for r in raw
    )
    model = meta.get("model", DEFAULT_MODEL)
    if pricing_error(model, engine):
        return None
    stored_cost = float(meta.get("cost_usd", 0) or 0)
    if not stored_cost:
        manifest = _load_json(os.path.join(brand_dir, "results", "runs", run_id, "manifest.json")) or {}
        stored_cost = float(((manifest.get("engines") or {}).get(engine) or {}).get("cost_usd", 0) or 0)
    if not stored_cost:
        stored_cost = sum(float(r.get("cost_usd", 0) or 0) for r in raw)
    usage = {
        "prompt_tokens": in_tok,
        "completion_tokens": out_tok,
        "cached_tokens": cached,
        "search_calls": n_search,
    }
    cost = stored_cost or cost_audit_call(engine, model, usage)
    return {
        "model": model,
        "engine": engine,
        "calls": len(raw),
        "input_tokens": in_tok,
        "output_tokens": out_tok,
        "cached_tokens": cached,
        "search_calls": n_search,
        "avg_tokens_per_call": (in_tok + out_tok) / max(1, len(raw)),
        "cost_usd": round(cost, 4),
    }


def _load_json(path: str) -> Optional[Dict]:
    try:
        with open(path, encoding="utf-8") as handle:
            value = json.load(handle)
        return value if isinstance(value, dict) else None
    except (OSError, json.JSONDecodeError):
        return None


def actual_audit_profiles(brand_dir: str) -> Dict[str, Dict]:
    """Per-engine usage averages from the exact latest completed run artifacts."""
    metadata = _load_json(os.path.join(brand_dir, "results", "audit_metadata.json")) or {}
    run_id = str(metadata.get("run_id") or "").strip()
    if not run_id:
        pointer = os.path.join(brand_dir, "results", "latest_run.txt")
        try:
            run_id = open(pointer, encoding="utf-8").read().strip()
        except OSError:
            return {}
    run_dir = os.path.join(brand_dir, "results", "runs", run_id)
    manifest = _load_json(os.path.join(run_dir, "manifest.json")) or {}
    raw_paths = (manifest.get("artifacts") or {}).get("raw_by_engine") or {}
    profiles: Dict[str, Dict] = {}
    for engine, relative in raw_paths.items():
        if not isinstance(relative, str) or os.path.isabs(relative) or ".." in relative.split(os.sep):
            continue
        try:
            with open(os.path.join(run_dir, relative), encoding="utf-8") as handle:
                records = json.load(handle)
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(records, list) or not records:
            continue
        usage = [record.get("usage", {}) or {} for record in records]
        calls = len(records)
        profiles[str(engine)] = {
            "calls": calls,
            "model": ((manifest.get("engines") or {}).get(engine) or {}).get("model_requested", ""),
            "avg_input": sum(int(item.get("prompt_tokens", 0) or 0) for item in usage) / calls,
            "avg_output": sum(int(item.get("completion_tokens", 0) or 0) for item in usage) / calls,
            "avg_cached": sum(int(item.get("cached_tokens", 0) or 0) for item in usage) / calls,
            "avg_search": sum(int(item.get("search_calls", 0) or 0) for item in usage) / calls,
        }
    return profiles


def _runner_module():
    global _RUNNER_MODULE
    if _RUNNER_MODULE is not None:
        return _RUNNER_MODULE
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "03_run_audit.py")
    spec = importlib.util.spec_from_file_location("_geo_audit_runner_plan", path)
    if spec is None or spec.loader is None:
        raise ImportError(path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    _RUNNER_MODULE = module
    return _RUNNER_MODULE


def _audit_plan(
    brand_dir: str,
    n_prompts: int,
    repeat_count: int,
    max_calls: int = 0,
    *,
    brand_config: Optional[Dict] = None,
    engine_filter: str = "",
    use_existing_prompts: bool = True,
) -> Tuple[List[Tuple[str, Dict, int]], Dict[str, Dict], str, int]:
    runner = _runner_module()
    brand = brand_config if isinstance(brand_config, dict) else (
        _load_json(os.path.join(brand_dir, "brand_config.json")) or {}
    )
    audit_settings = brand.get("audit_settings") or {}
    try:
        effective_repeat = max(1, int(audit_settings.get("repeat_count") or repeat_count))
    except (TypeError, ValueError):
        effective_repeat = repeat_count
    prompts_path = os.path.join(brand_dir, "prompts.csv")
    if use_existing_prompts and os.path.exists(prompts_path):
        prompts = runner.load_prompts(prompts_path)
    else:
        targets = (brand.get("audit_settings") or {}).get("category_targets") or (
            {"NEUTRAL": n_prompts} if n_prompts > 0 else
            {"NEUTRAL": 75, "H2H": 30, "COMP_ONLY": 30, "BRAND_ONLY": 15}
        )
        prompts = []
        for category, count in targets.items():
            for index in range(max(0, int(count))):
                prompts.append({
                    "prompt_id": f"EST-{category}-{index:04d}",
                    "prompt_text": f"estimate {category} {index}",
                    "category_code": category,
                    "category": category,
                    "subcategory": "",
                    "target_competitor": "",
                })
        if n_prompts > 0:
            prompts = prompts[:n_prompts]
    configured = getattr(runtime_config, "ENGINES", {}) or {}
    requested = {item.strip() for item in engine_filter.split(",") if item.strip()}
    engine_cfg = {
        engine: cfg for engine, cfg in configured.items()
        if (
            cfg.get("enabled", True)
            and (not requested or engine in requested)
            and not pricing_error(str(cfg.get("model") or ""), engine)
            and runner.engine_availability(engine)[0]
        )
    }
    if (
        not engine_cfg
        and not requested
        and DEFAULT_MODEL
        and not pricing_error(DEFAULT_MODEL, "openai")
        and runner.engine_availability("openai")[0]
    ):
        engine_cfg = {"openai": {"model": DEFAULT_MODEL}}
    if not engine_cfg:
        return [], {}, "", effective_repeat
    configured_primary = getattr(runtime_config, "PRIMARY_ENGINE", "openai")
    primary = configured_primary if configured_primary in engine_cfg else sorted(engine_cfg)[0]
    tasks, _ = runner.build_call_plan(
        prompts,
        engine_cfg,
        primary,
        effective_repeat,
        audit_settings,
    )
    if max_calls > 0:
        tasks = tasks[:max_calls]
    return tasks, engine_cfg, primary, effective_repeat


def expected_search_calls(engine: str, cfg: dict) -> int:
    """호출 1회당 예상 웹검색 횟수(예산 추정·예약용). 설정 budget_search_calls 가 우선.

    03 의 예산 예약과 cost_utils 의 사전 추정이 같은 값을 쓰도록 한 곳에 둔다.
    """
    if cfg.get("budget_search_calls"):
        return int(cfg["budget_search_calls"])
    defaults = {
        "openai": 3,
        "anthropic": cfg.get("web_search_max_uses", 10),
        "gemini": 1,
        "perplexity": 1,
        "searchapi": 2,
    }
    return int(defaults.get(engine, 1))


def _estimate_audit_tasks(
    tasks: List[Tuple[str, Dict, int]],
    engine_cfg: Dict[str, Dict],
    profiles: Dict[str, Dict],
    audit_model: Optional[str] = None,
) -> Tuple[float, Dict[str, Dict]]:
    counts: Dict[str, int] = {}
    for engine, _, _ in tasks:
        counts[engine] = counts.get(engine, 0) + 1
    details: Dict[str, Dict] = {}
    total = 0.0
    for engine, calls in counts.items():
        model = audit_model if audit_model and engine == "openai" else str(engine_cfg[engine].get("model") or "")
        profile = profiles.get(engine)
        if profile:
            usage = {
                "prompt_tokens": int(profile["avg_input"] * calls),
                "completion_tokens": int(profile["avg_output"] * calls),
                "cached_tokens": int(profile["avg_cached"] * calls),
                "search_calls": int(round(profile["avg_search"] * calls)),
            }
            basis = "이전 엔진별 실측 평균"
        else:
            search_hint = expected_search_calls(engine, engine_cfg[engine])
            usage = {
                "prompt_tokens": 5500 * calls,
                "completion_tokens": 800 * calls,
                "cached_tokens": 0,
                "search_calls": max(1, search_hint) * calls,
            }
            basis = "기본 추정"
        cost = cost_audit_call(engine, model, usage)
        details[engine] = {"model": model, "calls": calls, "cost_usd": round(cost, 4), "basis": basis}
        total += cost
    return total, details


def _generation_estimate(
    brand_dir: str, *, use_actual_report: bool = True
) -> Tuple[float, str, str]:
    report = (
        _load_json(os.path.join(brand_dir, "prompt_generation_report.json"))
        if use_actual_report
        else None
    )
    if report and isinstance(report.get("usage"), dict):
        by_model = report.get("usage_by_model")
        if isinstance(by_model, dict) and by_model:
            require_generation_pricing([str(model) for model in by_model])
            total = 0.0
            for model, usage in by_model.items():
                if not isinstance(usage, dict):
                    continue
                total += cost_claude(
                    str(model),
                    int(usage.get("input_tokens", 0) or 0),
                    int(usage.get("output_tokens", 0) or 0),
                    int(usage.get("cache_read_tokens", 0) or 0),
                    int(usage.get("cache_write_tokens", 0) or 0),
                )
            return total, "prompt_generation_report 모델별 실측 usage", "multi-model"
        usage = report["usage"]
        model = str(report.get("generation_model") or PROMPT_GENERATION_MODEL)
        require_generation_pricing([model])
        cost = cost_claude(
            model,
            int(usage.get("input_tokens", 0) or 0),
            int(usage.get("output_tokens", 0) or 0),
            int(usage.get("cache_read_tokens", 0) or 0),
            int(usage.get("cache_write_tokens", 0) or 0),
        )
        return cost, "prompt_generation_report 통합 usage(현지화 포함, generation model 단가 보수 적용)", model
    batches = 14
    require_generation_pricing()
    return (
        cost_claude(PROMPT_GENERATION_MODEL, batches * 3000, batches * 1000),
        "기본 batch 추정",
        PROMPT_GENERATION_MODEL,
    )


def actual_generation_cost(brand_dir: str, invocation_id: str = "") -> float:
    """prompt_generation_report.json의 실측 usage 기반 02 실제 비용. 실측이 없으면 0."""
    if invocation_id:
        invocation = _load_json(
            os.path.join(brand_dir, "prompt_generation_invocation.json")
        )
        if not invocation or str(invocation.get("generation_invocation_id") or "") != invocation_id:
            raise UnknownPricingError("02 current invocation 비용 원장 누락/불일치")
        value = float(invocation.get("cost_usd") or 0.0)
        if not math.isfinite(value) or value < 0:
            raise UnknownPricingError("02 current invocation 비용이 유효하지 않음")
        return value
    failure = _load_json(os.path.join(brand_dir, "prompt_generation_failure.json"))
    if failure and failure.get("cost_usd") is not None:
        value = float(failure.get("cost_usd") or 0.0)
        if not math.isfinite(value) or value < 0:
            raise UnknownPricingError("02 failure 비용 원장이 유효하지 않음")
        return value
    report = _load_json(os.path.join(brand_dir, "prompt_generation_report.json"))
    if not report or not isinstance(report.get("usage"), dict):
        return 0.0
    cost, _, _ = _generation_estimate(brand_dir)
    return cost


def _parse_estimate(
    tasks: List[Tuple[str, Dict, int]],
    parse_model: Optional[str],
) -> Tuple[float, Dict[str, Dict]]:
    """Estimate 04 parsing for every successful audit task.

    The automated pipeline materializes the selected run's per-engine success
    views into one ``raw_all.json`` and parses that combined array.  Keep the
    preflight reservation aligned with that all-engine paid scope.
    """
    counts: Dict[str, int] = {}
    for _engine, prompt, _ in tasks:
        category = str(prompt.get("category_code") or prompt.get("category") or "").upper()
        if parse_model:
            model = parse_model
        else:
            mapping = PARSER_MODEL_BY_CATEGORY if isinstance(PARSER_MODEL_BY_CATEGORY, dict) else {}
            model = str(mapping.get(category) or mapping.get("*") or PARSER_CLAUDE_MODEL)
        counts[model] = counts.get(model, 0) + 1
    total = 0.0
    detail: Dict[str, Dict] = {}
    for model, calls in counts.items():
        problem = parser_pricing_error(model)
        if problem:
            raise UnknownPricingError(f"04 parser 미정가 호출 차단: {problem}")
        system_tokens = 3000
        cost = cost_claude(
            model,
            input_tokens=1000 * calls,
            output_tokens=400 * calls,
            cache_read_tokens=system_tokens * max(0, calls - 1),
            cache_write_tokens=system_tokens if calls else 0,
        )
        detail[model] = {"calls": calls, "cost_usd": round(cost, 4)}
        total += cost
    return total, detail


def estimate_cycle(
    brand_dir: str,
    n_prompts: int,
    repeat_count: int,
    audit_model: Optional[str] = None,
    parse_model: Optional[str] = None,
) -> Dict:
    """Estimate 02→03→04 using the same selected multi-engine CallPlan as the runner."""
    tasks, engine_cfg, _primary, effective_repeat = _audit_plan(brand_dir, n_prompts, repeat_count)
    profiles = actual_audit_profiles(brand_dir)
    c_03, audit_detail = _estimate_audit_tasks(tasks, engine_cfg, profiles, audit_model)
    c_02, generation_basis, generation_model = _generation_estimate(brand_dir)
    if parser_api_available():
        c_04, parse_detail = _parse_estimate(tasks, parse_model)
    else:
        c_04, parse_detail = 0.0, {}
    total = c_02 + c_03 + c_04
    return {
        "n_prompts": n_prompts,
        "repeat_count": effective_repeat,
        "n_calls": len(tasks),
        "audit_model": audit_model or "multi-engine",
        "parse_model": parse_model or "category-routed",
        "stages": {
            "02_generate": round(c_02, 4),
            "02_basis": generation_basis,
            "02_model": generation_model,
            "03_audit": round(c_03, 4),
            "03_basis": "engine-specific actual/default",
            "03_by_engine": audit_detail,
            "04_parse": round(c_04, 4),
            "04_by_model": parse_detail,
        },
        "total_usd": round(total, 4),
    }


def estimate_audit_only(
    brand_dir: str,
    n_calls: int,
    audit_model: Optional[str] = None,
) -> Dict:
    """Estimate the first N calls after deterministic multi-engine stratification."""
    tasks, engine_cfg, _, _ = _audit_plan(
        brand_dir, n_prompts=0, repeat_count=int(getattr(runtime_config, "REPEAT_COUNT", 1)), max_calls=n_calls
    )
    profiles = actual_audit_profiles(brand_dir)
    cost, detail = _estimate_audit_tasks(tasks, engine_cfg, profiles, audit_model)
    return {
        "n_calls": len(tasks),
        "model": audit_model or "multi-engine",
        "cost_usd": round(cost, 4),
        "basis": "stratified CallPlan + engine-specific actual/default",
        "by_engine": detail,
    }


def estimate_geo_run(
    brand_dir: str,
    max_calls: int = 0,
    include_generation: bool = True,
    include_parse: Optional[bool] = None,
    brand_config: Optional[Dict] = None,
    engine_filter: str = "",
    use_existing_prompts: bool = True,
) -> Dict:
    """Preflight the paid 02/03/04 scope for the exact first-N stratified CallPlan."""
    repeat_count = int(getattr(runtime_config, "REPEAT_COUNT", 1))
    tasks, engine_cfg, _primary, effective_repeat = _audit_plan(
        brand_dir,
        n_prompts=0,
        repeat_count=repeat_count,
        max_calls=max(0, int(max_calls or 0)),
        brand_config=brand_config,
        engine_filter=engine_filter,
        use_existing_prompts=use_existing_prompts,
    )
    profiles = actual_audit_profiles(brand_dir)
    audit_cost, audit_detail = _estimate_audit_tasks(tasks, engine_cfg, profiles)
    parse_enabled = parser_api_available() if include_parse is None else bool(include_parse)
    if parse_enabled:
        parse_cost, parse_detail = _parse_estimate(tasks, None)
    else:
        parse_cost, parse_detail = 0.0, {}
    if include_generation:
        generation_cost, generation_basis, generation_model = _generation_estimate(
            brand_dir, use_actual_report=False
        )
    else:
        generation_cost, generation_basis, generation_model = 0.0, "제외", None
    total = generation_cost + audit_cost + parse_cost
    return {
        "selected_calls": len(tasks),
        "max_calls_requested": max(0, int(max_calls or 0)),
        "repeat_count": effective_repeat,
        "include_generation": bool(include_generation),
        "include_parse": parse_enabled,
        "usable": bool(tasks),
        "blocked_reason": None if tasks else "no_usable_priced_engines_or_prompts",
        "stages": {
            "02_generate": round(generation_cost, 4),
            "02_basis": generation_basis,
            "02_model": generation_model,
            "03_audit": round(audit_cost, 4),
            "03_by_engine": audit_detail,
            "04_parse": round(parse_cost, 4),
            "04_by_model": parse_detail,
        },
        "total_usd": round(total, 4),
    }


def _prompt_count(brand_dir: str, brand_cfg: Dict) -> int:
    """Use the executable prompt cache when present, otherwise configured targets."""
    prompts_file = os.path.join(brand_dir, "prompts.csv")
    try:
        import csv

        with open(prompts_file, newline="", encoding="utf-8-sig") as handle:
            return sum(1 for _ in csv.DictReader(handle))
    except OSError:
        audit_settings = brand_cfg.get("audit_settings") or {}
        targets = audit_settings.get("category_targets") or {
            "NEUTRAL": 75,
            "H2H": 30,
            "COMP_ONLY": 30,
            "BRAND_ONLY": 15,
        }
        return sum(int(value or 0) for value in targets.values())


def build_estimate_payload(brand_path: str, n_calls: int = 0) -> Dict:
    """Stable JSON contract used by the Dashboard and CLI."""
    with open(brand_path, "r", encoding="utf-8") as handle:
        brand_cfg = json.load(handle)
    if not isinstance(brand_cfg, dict):
        raise ValueError("brand_config.json root must be an object")
    brand_dir = os.path.dirname(os.path.abspath(brand_path))
    n_prompts = _prompt_count(brand_dir, brand_cfg)
    repeat_count = int(getattr(runtime_config, "REPEAT_COUNT", 1))
    payload = {
        "brand_name": str(brand_cfg.get("brand_name") or ""),
        "brand_dir": brand_dir,
        "n_prompts": n_prompts,
        "repeat_count": repeat_count,
        "cycle": estimate_cycle(brand_dir, n_prompts, repeat_count),
        "last_actual": actual_cost_from_audit_metadata(brand_dir),
    }
    if n_calls > 0:
        payload["audit_only"] = estimate_audit_only(brand_dir, n_calls)
    return payload


def main(argv: Optional[List[str]] = None) -> int:
    import argparse

    parser = argparse.ArgumentParser(description="한 사이클(02→03→04) 비용 추정")
    parser.add_argument("--brand", required=True, help="brand_config.json 경로")
    parser.add_argument("--n-calls", type=int, default=0, help="첫 N개 audit 호출 별도 추정")
    parser.add_argument("--json", action="store_true", help="Dashboard용 JSON만 출력")
    args = parser.parse_args(argv)
    if args.n_calls < 0:
        parser.error("--n-calls must be >= 0")

    payload = build_estimate_payload(args.brand, args.n_calls)
    if args.json:
        print(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
        return 0

    est = payload["cycle"]
    print(f"\n브랜드: {payload['brand_name']}  ({payload['brand_dir']})")
    print(f"프롬프트 {est['n_prompts']} · selected CallPlan={est['n_calls']} 호출")
    print(f"  02 생성     ~ ${est['stages']['02_generate']:.3f}  ({est['stages']['02_model']}, {est['stages']['02_basis']})")
    print(f"  03 감사     ~ ${est['stages']['03_audit']:.3f}    ({est['audit_model']}, {est['stages']['03_basis']})")
    print(f"  04 파싱     ~ ${est['stages']['04_parse']:.3f}    ({est['parse_model']})")
    print("  ────────────────────")
    print(f"  합계        ~ ${est['total_usd']:.3f}")

    actual = payload["last_actual"]
    if actual:
        print(f"\n[참고] 이전 03 audit 실측: {actual['calls']}건 ${actual['cost_usd']}")
        print(f"  평균 {actual['avg_tokens_per_call']:.0f} tok/call, 검색 {actual['search_calls']}회")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
