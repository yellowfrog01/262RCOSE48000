"""
GEO 감사 실행 (Anthropic Message Batches API) — Claude 단독 · 웹서치 ON

기존 03_run_audit.py(동기 멀티엔진)의 anthropic 경로는 미정의 변수 버그로 실행 불가.
이 러너는 Claude(anthropic) 단독으로, Message Batches API 를 써서
  · 토큰 50% 할인
  · 서버측 병렬 처리 (동시성 관리 불필요)
로 감사를 실행한다. 출력은 04/05/06 과 100% 호환되는 raw 포맷(build_envelope 재사용).

2단계:
  submit  : 배치 생성 후 batch_id/run_id 를 상태파일로 저장하고 즉시 반환.
  collect : 상태파일을 읽어 완료까지 폴링 → 결과를 envelope 로 변환 → results/ 에 기록 + 비용 집계.

두 브랜드를 진짜 병렬로 돌리려면: 각 브랜드 submit 을 먼저 다 던지고(서버측 동시 처리),
그 다음 collect 를 각각 호출한다.

사용법:
  python 03_run_audit_batch.py submit  --brand brands/example_clinic/brand_config.json [--repeat 3] [--model claude-haiku-4-5] [--max-search 5]
  python 03_run_audit_batch.py collect --brand brands/example_clinic/brand_config.json
"""

import argparse
import importlib.util
import json
import os
import re
import sys
import time
from datetime import datetime, timezone
from typing import Dict, List, Optional

# ── 03_run_audit.py 모듈 로드 (파일명이 숫자로 시작 → importlib) ──
_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _HERE)
_spec = importlib.util.spec_from_file_location("audit03", os.path.join(_HERE, "03_run_audit.py"))
audit03 = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(audit03)  # 모듈 레벨: load_dotenv/config/openai import (buggy call_anthropic 는 미실행)

build_envelope = audit03.build_envelope
load_prompts = audit03.load_prompts
write_json = audit03.write_json
RAW_SCHEMA_VERSION = audit03.RAW_SCHEMA_VERSION
SEED_BASE = audit03.SEED_BASE
TEMPERATURE = audit03.TEMPERATURE

# 03 에는 is_search_degraded_response 가 미정의(잠재버그) → 로컬 구현.
# 웹서치가 막혔을 때 Claude 가 노출하는 전형 문구를 감지 (측정불가 vs 미노출 구분).
_DEGRADED_PAT = re.compile(
    r"(웹\s*검색을?\s*(사용할\s*수\s*없|할\s*수\s*없)|검색\s*기능이?\s*(제한|비활성|사용\s*불가)|"
    r"unable to (search|browse)|web search is (unavailable|disabled)|"
    r"can'?t (access|search) the (web|internet)|search (limit|quota) (reached|exceeded))",
    re.IGNORECASE,
)


def is_search_degraded(_engine: str, content: str) -> bool:
    if not content:
        return False
    head = content[:400]
    return bool(_DEGRADED_PAT.search(head))

from _brandcfg import load_brand_config
import config as _cfg
from anthropic import Anthropic

ANTHROPIC_KEY = os.getenv("ANTHROPIC_API_KEY") or getattr(_cfg, "ANTHROPIC_API_KEY", "")

ENGINE = "anthropic"
WEB_SEARCH_TOOL_TYPE = "web_search_20260318"

# audit 대상 모델이 "웹서치를 켜고 실제 소비자 질문에 답하는" 역할.
AUDIT_SYSTEM = (
    "당신은 한국 소비자의 실제 질문에 답하는 어시스턴트입니다. "
    "필요하면 웹 검색을 사용해 최신 정보에 근거해 답하고, 한국어로 자연스럽게 답하세요. "
    "제품·브랜드·병원을 추천할 때는 구체적인 이름을 들어 설명하고, 근거가 있으면 함께 제시하세요."
)

# Anthropic 공식 단가 (USD per 1M tokens). 배치는 토큰 50% 할인.
PRICING = {
    "claude-haiku-4-5": {"input": 1.0, "output": 5.0, "cache_read": 0.1},
    "claude-sonnet-5":  {"input": 2.0, "output": 10.0, "cache_read": 0.2},
    "claude-opus-4-8":  {"input": 5.0, "output": 25.0, "cache_read": 0.5},
}
WEB_SEARCH_USD_PER_1K = 10.0  # 웹서치 1000회당 $10 (배치 미할인으로 보수 집계)


def _sanitize_cid(pid: str, run_number: int) -> str:
    base = re.sub(r"[^a-zA-Z0-9_-]", "_", str(pid))
    return f"{base}__r{run_number}"[:64]


def _now() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat()


def _plan_tasks(prompts: List[Dict], repeat_count: int):
    """(custom_id -> (prompt, run_number)) 매핑을 결정론적으로 구성."""
    mapping: Dict[str, Dict] = {}
    for p in prompts:
        for r in range(1, repeat_count + 1):
            cid = _sanitize_cid(p["prompt_id"], r)
            mapping[cid] = {"prompt": p, "run_number": r}
    return mapping


def _paths(brand_dir: str):
    results_dir = os.path.join(brand_dir, "results")
    os.makedirs(results_dir, exist_ok=True)
    return results_dir


def cmd_submit(args) -> None:
    brand = load_brand_config(args.brand)
    brand_dir = os.path.dirname(args.brand)
    prompts_csv = os.path.join(brand_dir, "prompts.csv")
    if not os.path.exists(prompts_csv):
        sys.exit(f"{prompts_csv} 없음 — 02_generate_prompts.py 먼저 실행")
    prompts = load_prompts(prompts_csv)
    audit_settings = brand.get("audit_settings", {}) if isinstance(brand.get("audit_settings"), dict) else {}
    repeat_count = int(args.repeat or audit_settings.get("repeat_count") or 3)
    model = args.model
    max_search = int(args.max_search)

    mapping = _plan_tasks(prompts, repeat_count)

    def _tool(country: Optional[str]):
        """국가를 주면 web_search 에 user_location 을 물린다.
        같은 질문도 검색 위치에 따라 답이 달라지므로, 해외 시장이 중요한 브랜드는
        국내 기준 수치만으로 판단하면 안 된다."""
        t = {
            "type": WEB_SEARCH_TOOL_TYPE,
            "name": "web_search",
            "max_uses": max_search,
            "allowed_callers": ["direct"],
        }
        if country:
            t["user_location"] = {"type": "approximate", "country": country}
        return t

    # --country 로 배치 전체를 특정 국가 기준으로 강제. 미지정이면 프롬프트 ID 접미사(-JA 등)를 따른다.
    forced = (getattr(args, "country", None) or "").strip().upper() or None
    requests = []
    for cid, info in mapping.items():
        country = forced or audit03.country_for_prompt(info["prompt"])
        requests.append({
            "custom_id": cid,
            "params": {
                "model": model,
                "max_tokens": 2048,
                "system": AUDIT_SYSTEM,
                "messages": [{"role": "user", "content": info["prompt"]["prompt_text"]}],
                "tools": [_tool(country)],
            },
        })

    client = Anthropic(api_key=ANTHROPIC_KEY)
    batch = client.messages.batches.create(requests=requests)

    run_id = datetime.now().strftime("%Y%m%d-%H%M%S")
    results_dir = _paths(brand_dir)
    state = {
        "batch_id": batch.id,
        "run_id": run_id,
        "brand_name": brand.get("brand_name", ""),
        "model": model,
        "max_search": max_search,
        "repeat_count": repeat_count,
        "total_prompts": len(prompts),
        "planned_calls": len(requests),
        "submitted_at": _now(),
    }
    write_json(os.path.join(results_dir, "batch_state.json"), state)
    print(f"[submit] {brand.get('brand_name')} · batch={batch.id} · run_id={run_id} · calls={len(requests)} (prompts={len(prompts)}×{repeat_count})")


def cmd_collect(args) -> None:
    brand = load_brand_config(args.brand)
    brand_dir = os.path.dirname(args.brand)
    results_dir = _paths(brand_dir)
    state_path = os.path.join(results_dir, "batch_state.json")
    if not os.path.exists(state_path):
        sys.exit(f"{state_path} 없음 — 먼저 submit 하세요")
    with open(state_path, encoding="utf-8") as f:
        state = json.load(f)

    batch_id = state["batch_id"]
    run_id = state["run_id"]
    model = state["model"]
    max_search = state["max_search"]
    repeat_count = state["repeat_count"]

    prompts = load_prompts(os.path.join(brand_dir, "prompts.csv"))
    mapping = _plan_tasks(prompts, repeat_count)

    client = Anthropic(api_key=ANTHROPIC_KEY)
    # ── 완료까지 폴링 ──
    t0 = time.time()
    while True:
        b = client.messages.batches.retrieve(batch_id)
        if b.processing_status == "ended":
            break
        rc = b.request_counts
        print(f"  [{brand.get('brand_name')}] {b.processing_status} · proc={rc.processing} succ={rc.succeeded} err={rc.errored} ({int(time.time()-t0)}s)")
        time.sleep(args.poll)
    print(f"  [{brand.get('brand_name')}] ended in {int(time.time()-t0)}s · counts={b.request_counts}")

    cfg = {
        "model": model, "transport": "api", "reliability": "api_clean",
        "temperature": TEMPERATURE, "web_search_max_uses": max_search,
    }

    run_dir = os.path.join(results_dir, "runs", run_id)
    os.makedirs(run_dir, exist_ok=True)
    jsonl_path = os.path.join(run_dir, "responses.jsonl")

    envelopes: List[Dict] = []
    success_records: List[Dict] = []
    # 비용 집계
    tot_in = tot_out = tot_cache = tot_search = 0
    status_counts: Dict[str, int] = {}

    with open(jsonl_path, "w", encoding="utf-8") as jf:
        for res in client.messages.batches.results(batch_id):
            cid = res.custom_id
            info = mapping.get(cid)
            if info is None:
                continue
            prompt = info["prompt"]
            run_number = info["run_number"]
            rtype = res.result.type
            if rtype != "succeeded":
                env = build_envelope(
                    prompt, ENGINE, cfg, run_number, run_id,
                    status="error",
                    error={"type": rtype, "message": str(getattr(res.result, "error", ""))[:300]},
                    requested_at=state.get("submitted_at", ""), completed_at=_now(),
                )
                envelopes.append(env)
                jf.write(json.dumps(env, ensure_ascii=False) + "\n")
                status_counts["error"] = status_counts.get("error", 0) + 1
                continue

            msg = res.result.message
            parts, citations, seen, fanout, searches = [], [], set(), [], 0
            for block in msg.content or []:
                bt = getattr(block, "type", None)
                if bt == "server_tool_use":
                    searches += 1
                    binp = getattr(block, "input", None) or {}
                    q = binp.get("query") if isinstance(binp, dict) else getattr(binp, "query", None)
                    if q:
                        fanout.append(str(q))
                elif bt == "text":
                    parts.append(getattr(block, "text", "") or "")
                    for cit in getattr(block, "citations", None) or []:
                        url = getattr(cit, "url", None)
                        title = getattr(cit, "title", "") or ""
                        if url and url not in seen:
                            seen.add(url)
                            citations.append({"url": url, "title": title})
                elif bt == "web_search_tool_result":
                    rc = getattr(block, "content", None)
                    if isinstance(rc, list):
                        for r in rc:
                            url = getattr(r, "url", None)
                            title = getattr(r, "title", "") or ""
                            if url and url not in seen:
                                seen.add(url)
                                citations.append({"url": url, "title": title})
            content = "".join(parts).strip()
            u = msg.usage
            in_tok = getattr(u, "input_tokens", 0) or 0
            out_tok = getattr(u, "output_tokens", 0) or 0
            cache_tok = getattr(u, "cache_read_input_tokens", 0) or 0
            usage = {
                "prompt_tokens": in_tok,
                "completion_tokens": out_tok,
                "total_tokens": in_tok + out_tok,
                "cached_tokens": cache_tok,
                "reasoning_tokens": 0,
            }
            tot_in += in_tok
            tot_out += out_tok
            tot_cache += cache_tok
            tot_search += searches

            degraded = is_search_degraded(ENGINE, content)
            status = "success" if (content and not degraded) else ("search_error" if degraded else "empty")
            result_payload = {
                "content": content,
                "citations": citations,
                "fanout_queries": list(dict.fromkeys(fanout)),
                "model_returned": getattr(msg, "model", model),
                "usage": usage,
            }
            env = build_envelope(
                prompt, ENGINE, cfg, run_number, run_id,
                status=status, result=result_payload,
                requested_at=state.get("submitted_at", ""), completed_at=_now(),
            )
            envelopes.append(env)
            jf.write(json.dumps(env, ensure_ascii=False) + "\n")
            status_counts[status] = status_counts.get(status, 0) + 1
            if status == "success":
                success_records.append(env)

    # ── 04 호환 출력 ──
    write_json(os.path.join(run_dir, "raw_anthropic.json"), success_records)
    write_json(os.path.join(results_dir, "raw_responses.json"), success_records)
    with open(os.path.join(results_dir, "latest_run.txt"), "w", encoding="utf-8") as f:
        f.write(run_id)

    # ── 비용 집계 (배치 = 토큰 50% 할인) ──
    pr = PRICING.get(model, PRICING["claude-haiku-4-5"])
    batch_mult = 0.5
    fresh_in = max(0, tot_in - tot_cache)
    cost_input = fresh_in * pr["input"] / 1e6 * batch_mult
    cost_cache = tot_cache * pr["cache_read"] / 1e6 * batch_mult
    cost_output = tot_out * pr["output"] / 1e6 * batch_mult
    cost_search = tot_search * WEB_SEARCH_USD_PER_1K / 1000.0
    cost_total = cost_input + cost_cache + cost_output + cost_search

    cost = {
        "model": model, "batch_discount": "50% tokens",
        "calls_success": len(success_records),
        "calls_total": len(envelopes),
        "input_tokens": tot_in, "cache_read_tokens": tot_cache,
        "output_tokens": tot_out, "web_searches": tot_search,
        "cost_input_usd": round(cost_input, 4),
        "cost_cache_usd": round(cost_cache, 4),
        "cost_output_usd": round(cost_output, 4),
        "cost_search_usd": round(cost_search, 4),
        "cost_total_usd": round(cost_total, 4),
    }

    manifest = {
        "schema_version": RAW_SCHEMA_VERSION,
        "run_id": run_id,
        "brand_name": brand.get("brand_name", ""),
        "engine": ENGINE,
        "model": model,
        "web_search_max_uses": max_search,
        "repeat_count": repeat_count,
        "total_prompts": state.get("total_prompts"),
        "planned_calls": state.get("planned_calls"),
        "status_counts": status_counts,
        "audit_end": _now(),
        "cost": cost,
        "transport": "batch_api",
    }
    write_json(os.path.join(run_dir, "manifest.json"), manifest)
    write_json(os.path.join(results_dir, "audit_metadata.json"), {
        "brand_name": brand.get("brand_name", ""),
        "run_id": run_id, "audit_end": manifest["audit_end"],
        "model": model, "engine": ENGINE, "temperature": TEMPERATURE,
        "seed_base": SEED_BASE, "repeat_count": repeat_count,
        "total_prompts": state.get("total_prompts"),
        "total_calls": len(envelopes),
        "total_responses": len(success_records),
        "total_tokens": tot_in + tot_out,
        "cost_usd": cost["cost_total_usd"],
    })

    print(f"\n[collect] {brand.get('brand_name')} 완료 · run_id={run_id}")
    print(f"  status: {status_counts}")
    print(f"  tokens: in={tot_in} (cache={tot_cache}) out={tot_out} · searches={tot_search}")
    print(f"  비용(배치 50%할인): 입력 ${cost['cost_input_usd']} + 캐시 ${cost['cost_cache_usd']} + 출력 ${cost['cost_output_usd']} + 검색 ${cost['cost_search_usd']} = ${cost['cost_total_usd']}")
    print(f"  04 입력: {os.path.join(results_dir, 'raw_responses.json')} ({len(success_records)}건)")


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="mode", required=True)
    ps = sub.add_parser("submit")
    ps.add_argument("--brand", required=True)
    ps.add_argument("--repeat", type=int, default=0)
    ps.add_argument("--model", default="claude-haiku-4-5")
    ps.add_argument("--max-search", type=int, default=5)
    ps.add_argument("--country", default=None,
                    help="ISO 국가코드(KR/JP/US 등). 지정 시 배치 전체를 그 나라 검색 기준으로 측정")
    pc = sub.add_parser("collect")
    pc.add_argument("--brand", required=True)
    pc.add_argument("--poll", type=int, default=20)
    args = ap.parse_args()
    if args.mode == "submit":
        cmd_submit(args)
    else:
        cmd_collect(args)


if __name__ == "__main__":
    main()
