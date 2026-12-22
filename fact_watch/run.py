"""AI 오답 감시 실행기 + CLI — 답변 읽기 → 대상 선별 → 주장 추출(LLM) → 코드 검증(verify) → 대조(compare).

    python -m fact_watch.run --brand <dir>/brand_config.json --run-id <id> --budget-usd 0.5 --max-calls 120 \\
        [--reference <json 파일>] [--dry-run] [--out <파일>] [--save]

run_check 는 계약의 ai_fact_checks 행(dict)을 돌려준다. DB 에 쓰는 것은 호출자(tick 또는 CLI --save)다.

비용 규칙:
  * 호출마다 최대 비용(입력 추정 + 출력 한도)을 먼저 예약하고, 예약이 budget_usd 를 넘으면 그 호출부터 하지 않는다.
    max_calls 도 같은 방식. 한도에 걸려 일부만 확인했으면 answers_checked < answers_total, error=partial_budget|
    partial_max_calls 로 남긴다(status 는 done).
  * 이미 주장을 뽑은 답변(call_key)은 다시 부르지 않는다 — 추출 캐시 파일과 저장된 claims 를 다시 쓴다.
  * 동시 호출 최대 4. 전체 제한 시간(기본 240초)을 넘기면 그때까지의 결과를 실패 시도(status=failed,
    error=timeout)로 남긴다. 끝나지 않은 호출은 예약액만큼 썼다고 본다(보수적).
  * 응답 없이 실패한 호출(api_error)도 예약액만큼 썼다고 본다. 클라이언트는 SDK 자동 재시도를 끈다(extract.make_client).
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import os
import sys
import time
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

from common.proc import log
from fact_watch import contracts, extract, store
from fact_watch.compare import compare
from fact_watch.reference import reference_from_onboarding, reference_hash
from fact_watch.verify import apply_verification, name_spans
from pipeline.run_paths import resolve_run_dir

DEFAULT_TIMEOUT_S = 240.0
MAX_WORKERS = 4
RESULTS_SUBDIR = "fact_checks"     # <브랜드>/results/fact_checks/<run_id>.json (+ .extract.jsonl 추출 캐시)
_VERIFY_KEYS = ("discard_reason", "branch_mismatch")


class AnswersUnreadable(Exception):
    pass


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


# ── 답변 ────────────────────────────────────────────────────────────

def _prompt_texts(prompts_csv: Optional[str]) -> Dict[str, str]:
    if not prompts_csv or not os.path.isfile(prompts_csv):
        return {}
    try:
        with open(prompts_csv, encoding="utf-8-sig", newline="") as handle:
            return {str(r.get("prompt_id") or ""): str(r.get("prompt_text") or "").strip()
                    for r in csv.DictReader(handle) if r.get("prompt_id")}
    except (OSError, ValueError, csv.Error):
        return {}


def load_answers(run_dir: str, prompts_csv: Optional[str] = None) -> List[Dict[str, Any]]:
    """call_key 별 최신 성공 응답(ops/gate.py _read_response_texts 와 같은 규칙: append-only 라 뒤가 최신, 깨진 줄은 건너뜀).

    질문 원문은 응답 기록의 prompt_text, 없으면 prompts.csv 의 prompt_text."""
    latest: Dict[str, Dict[str, Any]] = {}
    try:
        with open(os.path.join(run_dir, "responses.jsonl"), encoding="utf-8") as handle:
            for line in handle:
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                if isinstance(record, dict) and record.get("call_key"):
                    latest[str(record["call_key"])] = record
    except (OSError, ValueError) as exc:
        raise AnswersUnreadable(type(exc).__name__) from None
    questions = _prompt_texts(prompts_csv)
    out: List[Dict[str, Any]] = []
    for key in sorted(latest):
        rec = latest[key]
        text = str(rec.get("response") or "")
        if rec.get("status") != "success" or not text.strip():
            continue
        prompt_id = str(rec.get("prompt_id") or "")
        out.append({
            "call_key": key, "prompt_id": prompt_id, "engine": str(rec.get("engine") or ""),
            "run_number": rec.get("run_number"), "category_code": rec.get("category_code"),
            "question": str(rec.get("prompt_text") or "").strip() or questions.get(prompt_id, ""),
            "text": text,
        })
    return out


def select_targets(answers: Iterable[Mapping[str, Any]], names: Sequence[str]) -> List[Dict[str, Any]]:
    """병원 이름·별칭이 원문에 실제로 들어 있는 답변만. 나머지는 부르지 않는다."""
    return [dict(a) for a in answers if name_spans(str(a.get("text") or ""), names)]


def has_reference(reference: Mapping[str, Any]) -> bool:
    """대조할 기준이 하나라도 있는가. status 는 온보딩된 병원이면 늘 '운영 중'이라 세지 않는다."""
    fields = reference.get("fields") or {}
    return any((v or {}).get("state") == "ok" for k, v in fields.items() if k != "status")


def competitor_names(brand_cfg: Optional[Mapping[str, Any]]) -> List[str]:
    """brand_config.competitors 의 이름·영문명·키워드(ops/gate.py _competitor_pattern 과 같은 출처)."""
    names: List[str] = []
    for comp in (brand_cfg or {}).get("competitors") or []:
        if isinstance(comp, Mapping):
            names += [comp.get("name"), comp.get("name_en"), *(comp.get("keywords") or [])]
        else:
            names.append(comp)
    return sorted({str(n).strip() for n in names if str(n or "").strip()})


# ── 추출 캐시 ───────────────────────────────────────────────────────

def default_out_path(brand_dir: str, run_id: str) -> str:
    return os.path.join(brand_dir, "results", RESULTS_SUBDIR, f"{run_id}.json")


def default_cache_path(brand_dir: str, run_id: str) -> str:
    return os.path.join(brand_dir, "results", RESULTS_SUBDIR, f"{run_id}.extract.jsonl")


def _read_cache(path: Optional[str], model: str) -> Dict[str, List[Dict[str, Any]]]:
    out: Dict[str, List[Dict[str, Any]]] = {}
    if not path or not os.path.isfile(path):
        return out
    try:
        with open(path, encoding="utf-8") as handle:
            for line in handle:
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                if (isinstance(rec, dict) and rec.get("extractor_version") == contracts.EXTRACTOR_VERSION
                        and rec.get("model") == model and isinstance(rec.get("items"), list) and rec.get("call_key")):
                    out[str(rec["call_key"])] = rec["items"]
    except OSError:
        return {}
    return out


def _append_cache(path: Optional[str], call_key: str, model: str, items: List[Dict[str, Any]]) -> None:
    if not path:
        return
    try:
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(json.dumps({"call_key": call_key, "extractor_version": contracts.EXTRACTOR_VERSION,
                                     "model": model, "items": items}, ensure_ascii=False) + "\n")
    except OSError as exc:  # 캐시는 돈 절약용일 뿐이다. 못 써도 결과는 그대로다
        log(f"! 추출 캐시 기록 실패: {type(exc).__name__}")


def _raw(claim: Mapping[str, Any]) -> Dict[str, Any]:
    return {k: v for k, v in claim.items() if k not in _VERIFY_KEYS}


def _prior_claims(prior: Optional[Mapping[str, Any]], model: str) -> Dict[str, List[Dict[str, Any]]]:
    """저장된 행의 claims 를 call_key 별로. 추출기 버전·모델이 같을 때만 다시 쓴다."""
    if not prior or prior.get("extractor_version") != contracts.EXTRACTOR_VERSION or prior.get("model") != model:
        return {}
    out: Dict[str, List[Dict[str, Any]]] = {}
    for claim in prior.get("claims") or []:
        if isinstance(claim, Mapping):
            key = str((claim.get("origin") or {}).get("call_key") or "")
            if key:
                out.setdefault(key, []).append(_raw(claim))
    return out


# ── 검증·대조 ───────────────────────────────────────────────────────

def _verify(raw_claims: List[Dict[str, Any]], answer: Mapping[str, Any], reference: Mapping[str, Any],
            competitors: Sequence[str]) -> List[Dict[str, Any]]:
    return apply_verification(raw_claims, str(answer.get("text") or ""), names=reference.get("names") or [],
                              branch=reference.get("branch"), competitors=competitors,
                              question=str(answer.get("question") or ""))


def recompare(reference: Mapping[str, Any], claims: Iterable[Mapping[str, Any]], *,
              answers: Optional[Mapping[str, Mapping[str, Any]]] = None,
              competitors: Sequence[str] = ()) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """저장된 claims 로 LLM 없이 다시 대조한다 → (claims, findings).

    answers(call_key → 답변) 가 있으면 코드 검증도 새 기준(이름·지점)으로 다시 한다. 없으면 저장된 판정을 그대로 쓴다."""
    out: List[Dict[str, Any]] = []
    groups: Dict[str, List[Dict[str, Any]]] = {}
    order: List[str] = []
    for claim in claims or []:
        if not isinstance(claim, Mapping):
            continue
        key = str((claim.get("origin") or {}).get("call_key") or "")
        if key not in groups:
            groups[key] = []
            order.append(key)
        groups[key].append(dict(claim))
    for key in order:
        answer = (answers or {}).get(key) if key else None
        if answer is not None:
            out.extend(_verify([_raw(c) for c in groups[key]], answer, reference, competitors))
        else:
            out.extend(groups[key])
    return out, compare(reference, out)


# ── 실행 ────────────────────────────────────────────────────────────

def _prepare(run_dir: str, reference: Mapping[str, Any], *, prior: Optional[Mapping[str, Any]],
             cache_path: Optional[str], model: str, prompts_csv: Optional[str]
             ) -> Tuple[List[Dict[str, Any]], Dict[str, List[Dict[str, Any]]], List[Dict[str, Any]]]:
    """(대상 답변, 다시 쓸 주장 {call_key: raw claims}, 불러야 할 답변)."""
    targets = select_targets(load_answers(run_dir, prompts_csv), reference.get("names") or [])
    cached = _read_cache(cache_path, model)
    from_prior = _prior_claims(prior, model)
    reuse: Dict[str, List[Dict[str, Any]]] = {}
    pending: List[Dict[str, Any]] = []
    for answer in targets:
        key = answer["call_key"]
        if key in cached:
            reuse[key] = extract.build_claims(answer, cached[key])
        elif key in from_prior:
            reuse[key] = from_prior[key]
        else:
            pending.append(answer)
    return targets, reuse, pending


def _bound(answer: Mapping[str, Any], reference: Mapping[str, Any], model: str) -> float:
    return extract.call_upper_bound_usd(str(answer.get("text") or ""), answer.get("question"),
                                        reference.get("names") or [], reference.get("branch"), model)


def plan_check(run_dir: str, reference: Mapping[str, Any], *, budget_usd: float, max_calls: int,
               prior: Optional[Mapping[str, Any]] = None, cache_path: Optional[str] = None,
               model: Optional[str] = None, prompts_csv: Optional[str] = None) -> Dict[str, Any]:
    """--dry-run: 호출·쓰기 없이 대상 수와 예상(최대) 비용."""
    model = model or extract.extract_model()
    answers = load_answers(run_dir, prompts_csv)
    if not has_reference(reference):
        return {"answers": len(answers), "targets": 0, "reused": 0, "to_call": 0, "estimate_usd": 0.0,
                "fits": 0, "no_reference": True}
    targets, reuse, pending = _prepare(run_dir, reference, prior=prior, cache_path=cache_path, model=model,
                                       prompts_csv=prompts_csv)
    bounds = [_bound(a, reference, model) for a in pending]
    fits, total = 0, 0.0
    for b in bounds:
        if fits >= max_calls or total + b > budget_usd:
            break
        fits, total = fits + 1, total + b
    return {"answers": len(answers), "targets": len(targets), "reused": len(reuse), "to_call": len(pending),
            "estimate_usd": round(sum(bounds), 6), "fits": fits, "no_reference": False}


def _base_row(slug: str, run_id: str, reference: Mapping[str, Any], model: str, attempts: int,
              prior_cost: float) -> Dict[str, Any]:
    return {
        "brand_slug": slug, "run_id": run_id, "status": "failed", "attempts": attempts,
        "last_attempt_at": _now_iso(), "checked_at": None, "error": None,
        "answers_total": 0, "answers_checked": 0, "cost_usd": round(prior_cost, 4),
        "model": model, "extractor_version": contracts.EXTRACTOR_VERSION,
        "reference_hash": reference_hash(reference), "reference_snapshot": dict(reference),
        "claims": [], "findings": [],
    }


def run_check(*, slug: str, run_id: str, run_dir: str, reference: Mapping[str, Any], client: Any,
              budget_usd: float, max_calls: int, competitors: Sequence[str] = (),
              prior: Optional[Mapping[str, Any]] = None, attempts: Optional[int] = None,
              model: Optional[str] = None, timeout_s: float = DEFAULT_TIMEOUT_S, max_workers: int = MAX_WORKERS,
              cache_path: Optional[str] = None, prompts_csv: Optional[str] = None,
              meter: Optional[Dict[str, float]] = None) -> Dict[str, Any]:
    """한 회차를 확인하고 ai_fact_checks 행을 돌려준다. 이번 시도에 쓴 비용은 meter["cost_usd"] 에 더한다.

    행의 cost_usd 는 시도를 합친 누계다(prior.cost_usd + 이번)."""
    model = model or extract.extract_model()
    meter = meter if meter is not None else {}
    meter.setdefault("cost_usd", 0.0)
    prior = prior or {}
    prior_attempts = int(prior.get("attempts") or 0)
    prior_cost = float(prior.get("cost_usd") or 0)
    if not has_reference(reference):
        row = _base_row(slug, run_id, reference, model, prior_attempts, prior_cost)
        row.update(status="skipped", error="no_reference")
        return row
    row = _base_row(slug, run_id, reference, model, attempts if attempts is not None else prior_attempts + 1,
                    prior_cost)
    if extract.pricing_error(model):
        row["error"] = "unknown_pricing"
        return row
    try:
        targets, reuse, pending = _prepare(run_dir, reference, prior=prior, cache_path=cache_path, model=model,
                                           prompts_csv=prompts_csv)
    except AnswersUnreadable:
        row["error"] = "responses_unreadable"
        return row

    extracted: Dict[str, List[Dict[str, Any]]] = dict(reuse)
    failures: Dict[str, int] = {}
    spent = 0.0
    reserved = 0.0
    calls = 0
    stop: Optional[str] = None
    timed_out = False
    deadline = time.monotonic() + max(0.0, float(timeout_s))
    workers = max(1, min(MAX_WORKERS, int(max_workers)))
    pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="fact-watch")
    inflight: Dict[Any, Tuple[Dict[str, Any], float]] = {}

    def call(answer: Dict[str, Any], timeout: float) -> Tuple[List[Dict[str, Any]], float]:
        return extract.extract_items(client, answer["text"], question=answer.get("question"),
                                     names=reference.get("names") or [], branch=reference.get("branch"),
                                     model=model, timeout=timeout)

    index = 0
    try:
        while True:
            while index < len(pending) and len(inflight) < workers and stop is None:
                if calls >= max_calls:
                    stop = "partial_max_calls"
                    break
                answer = pending[index]
                estimate = _bound(answer, reference, model)
                if spent + reserved + estimate > budget_usd + 1e-12:
                    if inflight:
                        break  # 끝나는 호출이 예약을 풀어 주면 다시 본다
                    stop = "partial_budget"
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    timed_out = True
                    break
                future = pool.submit(call, answer, min(extract.REQUEST_TIMEOUT_S, remaining))
                inflight[future] = (answer, estimate)
                reserved += estimate
                calls += 1
                index += 1
            if timed_out or not inflight:
                break
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                timed_out = True
                break
            done, _ = wait(list(inflight), timeout=remaining, return_when=FIRST_COMPLETED)
            if not done:
                timed_out = True
                break
            for future in done:
                answer, estimate = inflight.pop(future)
                reserved -= estimate
                try:
                    items, cost = future.result()
                except extract.ExtractFailed as exc:
                    # 응답을 받은 실패(refused·truncated·bad_output)는 usage 로 센 실제 비용. 응답이 없는 실패
                    # (api_error: 시간 초과·연결 끊김·5xx)는 서버가 처리했는지 모르니 예약액만큼 썼다고 본다(보수적).
                    spent += estimate if exc.code == "api_error" else exc.cost
                    failures[exc.code] = failures.get(exc.code, 0) + 1
                    continue
                except Exception as exc:  # 대역·SDK 의 예상 밖 오류도 그 답변의 실패로 센다
                    log(f"! 주장 추출 예외: {type(exc).__name__}")
                    spent += estimate
                    failures["api_error"] = failures.get("api_error", 0) + 1
                    continue
                spent += cost
                _append_cache(cache_path, answer["call_key"], model, items)
                extracted[answer["call_key"]] = extract.build_claims(answer, items)
    finally:
        if timed_out:
            spent += sum(est for _, est in inflight.values())  # 끝나지 않은 호출은 예약액만큼 썼다고 본다
            pool.shutdown(wait=False, cancel_futures=True)
        else:
            pool.shutdown(wait=True)
        meter["cost_usd"] += spent

    by_key = {a["call_key"]: a for a in targets}
    claims: List[Dict[str, Any]] = []
    for answer in targets:
        if answer["call_key"] in extracted:
            claims.extend(_verify(extracted[answer["call_key"]], answer, reference, competitors))
    findings = compare(reference, claims)
    row.update(
        answers_total=len(targets), answers_checked=sum(1 for k in extracted if k in by_key),
        cost_usd=round(prior_cost + spent, 4), claims=claims, findings=findings,
    )
    if timed_out:
        row["error"] = "timeout"
    elif failures:
        row["error"] = "extract_failed:" + ",".join(f"{k}={v}" for k, v in sorted(failures.items()))
    else:
        row.update(status="done", checked_at=_now_iso(), error=stop)
    return row


# ── CLI ─────────────────────────────────────────────────────────────

def _ops_db() -> Any:
    from ops.db import OpsDb

    return OpsDb()


def _positive(value: str) -> float:
    number = float(value)
    if not math.isfinite(number) or number <= 0:
        raise argparse.ArgumentTypeError("0보다 큰 수여야 함")
    return number


def _count(value: str) -> int:
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("1 이상이어야 함")
    return number


def _load_reference(path: str, brand_cfg: Mapping[str, Any]) -> Dict[str, Any]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if isinstance(data, dict) and "fields" in data:
        problems = contracts.validate_reference(data)
        if problems:
            raise ValueError("기준 파일 형식 오류: " + "; ".join(problems))
        return data
    if not isinstance(data, dict):
        raise ValueError("기준 파일은 객체여야 함")
    return reference_from_onboarding(data, brand_cfg)  # brand_onboarding 행 모양(display_name·operator_facts 등)


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m fact_watch.run",
        description=("AI 오답 감시 1회 실행(수동). 측정 회차의 AI 답변에서 병원 정보 주장을 뽑아 병원 정보와 대조한다. "
                     "수동 실행은 비용 원장(spend_ledger)에 기록하지 않는다(기존 수동 도구와 같은 관례). "
                     "원장에는 tick 이 돌린 것만 남는다."),
    )
    parser.add_argument("--brand", required=True, help="<병원 폴더>/brand_config.json")
    parser.add_argument("--run-id", required=True, help="측정 회차 id(results/runs/<id>)")
    parser.add_argument("--budget-usd", required=True, type=_positive, help="이번 실행 비용 상한(필수, 호출 전 예약)")
    parser.add_argument("--max-calls", required=True, type=_count, help="이번 실행 호출 수 상한(필수)")
    parser.add_argument("--reference", default="", help="기준을 DB 대신 이 JSON 파일에서 읽는다"
                        "(reference_snapshot 또는 brand_onboarding 행 모양)")
    parser.add_argument("--dry-run", action="store_true", help="LLM 호출·파일/DB 쓰기 없이 대상 수와 예상 비용만 출력")
    parser.add_argument("--out", default="", help="결과 파일(기본 <병원 폴더>/results/fact_checks/<run-id>.json)")
    parser.add_argument("--save", action="store_true", help="결과를 DB(ai_fact_checks)에도 쓴다")
    args = parser.parse_args(argv)

    cfg_path = os.path.abspath(args.brand)
    brand_dir = os.path.dirname(cfg_path)
    try:
        brand_cfg = json.loads(Path(cfg_path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        print(f"brand_config 를 읽지 못함: {type(exc).__name__}")
        return 2
    slug = str(brand_cfg.get("brand_slug") or brand_cfg.get("slug") or os.path.basename(brand_dir)).strip()
    run_dir = resolve_run_dir(os.path.join(brand_dir, "results", "runs"), args.run_id, require_directory=True)
    if not run_dir:
        print(f"회차 폴더가 없거나 안전하지 않음: {args.run_id!r}")
        return 2

    db = None
    if args.reference:
        try:
            reference = _load_reference(args.reference, brand_cfg)
        except (OSError, ValueError) as exc:
            print(f"기준 파일을 읽지 못함: {exc}")
            return 2
    else:
        db = _ops_db()
        onboarding = store.load_onboarding(db, slug)
        if not onboarding:
            print(f"brand_onboarding 행 없음: {slug}")
            return 2
        reference = reference_from_onboarding(onboarding, brand_cfg)

    model = extract.extract_model()
    cache_path = default_cache_path(brand_dir, args.run_id)
    prompts_csv = os.path.join(brand_dir, "prompts.csv")
    if args.dry_run:
        try:
            plan = plan_check(run_dir, reference, budget_usd=args.budget_usd, max_calls=args.max_calls,
                              cache_path=cache_path, model=model, prompts_csv=prompts_csv)
        except AnswersUnreadable:
            print("responses.jsonl 을 읽지 못함")
            return 2
        if plan["no_reference"]:
            print(f"기준 없음 — 호출하지 않음(성공 답변 {plan['answers']}개)")
            return 0
        print(f"성공 답변 {plan['answers']}개 중 대상 답변 {plan['targets']}개(병원 이름이 나온 답변) · "
              f"다시 쓸 추출 {plan['reused']}개 · 부를 호출 {plan['to_call']}개")
        print(f"예상 최대 비용 ${plan['estimate_usd']:.4f} · 한도(${args.budget_usd:g}, {args.max_calls}회) 안 "
              f"{plan['fits']}개 · 모델 {model}")
        problem = extract.pricing_error(model)
        if problem:
            print(f"! 가격표 없음 — 실제 실행은 거부된다: {problem}")
        return 0

    problem = extract.pricing_error(model)
    if problem:
        print(f"가격을 모르는 모델이라 실행하지 않음: {problem}")
        return 2
    prior = None
    if args.save:
        db = db or _ops_db()
        prior = store.load_check(db, slug, args.run_id)
    try:
        client = extract.make_client()
    except Exception as exc:
        print(f"Anthropic 클라이언트를 만들지 못함: {exc}")
        return 2
    meter: Dict[str, float] = {}
    row = run_check(slug=slug, run_id=args.run_id, run_dir=run_dir, reference=reference, client=client,
                    budget_usd=args.budget_usd, max_calls=args.max_calls, competitors=competitor_names(brand_cfg),
                    prior=prior, model=model, cache_path=cache_path, prompts_csv=prompts_csv, meter=meter)
    out_path = args.out or default_out_path(brand_dir, args.run_id)
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    Path(out_path).write_text(json.dumps(row, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.save:
        store.save_check(db, row)
    wrong = contracts.wrong_count(row["findings"])
    print(f"{row['status']} · 답변 {row['answers_checked']}/{row['answers_total']} 확인 · 틀린 정보 {wrong}건 · "
          f"이번 비용 ${meter['cost_usd']:.4f}" + (f" · {row['error']}" if row.get("error") else ""))
    print(f"결과 파일: {out_path}" + (" (DB 저장함)" if args.save else " (DB 저장 안 함 — --save)"))
    return 0 if row["status"] in ("done", "skipped") else 1


if __name__ == "__main__":
    sys.exit(main())
