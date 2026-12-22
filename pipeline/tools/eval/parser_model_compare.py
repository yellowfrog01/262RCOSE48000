#!/usr/bin/env python3
"""04 파서 모델 비교 — 같은 AI 답변 표본을 여러 모델로 파싱해 필드별 일치율을 잰다.

04 의 system 프롬프트(build_parse_system)·ParseResult 스키마·입력 전처리를 그대로 재사용하므로
"운영에서 모델만 바꿨을 때"와 같은 조건이다. 04 의 결정적 후처리(post_validate 등)는 모든 모델에
똑같이 적용되므로 여기서는 생략하고 LLM 원출력만 비교한다.

모델 키(MODELS):
  haiku45      운영 기본 파서(claude-haiku-4-5, thinking 없음)
  haiku55_low  claude-haiku-5-5, effort low
  haiku55_med  claude-haiku-5-5, effort medium(기본값)
  qwen         로컬 Ollama qwen3.8:27b, think 끔, JSON 스키마 강제
  qwen_think   로컬 Ollama qwen3.8:27b, think 켬
  opus55_ref   claude-opus-5-5, effort high — 기준 답안(판정용)

사용:
  PYTHONPATH=. .venv/bin/python pipeline/tools/eval/parser_model_compare.py \
      --brand brands/example_clinic/brand_config.json \
      --out-dir brands/example_clinic/work/parser_model_compare_2026-10-17 \
      --models haiku45,haiku55_low,qwen,opus55_ref --budget-usd 8
  # 결과만 다시 집계
  ... --report-only

재개 가능: 모델별 <out-dir>/<model>.jsonl 에 call_key 단위로 쌓고, 성공한 키는 다시 부르지 않는다.
"""

from __future__ import annotations

import argparse
import collections
import importlib.util
import json
import random
import re
import statistics
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Dict, List, Optional

import requests

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "pipeline"))
sys.path.insert(0, str(ROOT))

_spec = importlib.util.spec_from_file_location("parse04", ROOT / "pipeline/04_parse_responses.py")
p04 = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(p04)  # dotenv·config 로드 부수효과 있음(04 와 동일)

OLLAMA_URL = "http://localhost:11434/api/chat"
QWEN_MODEL = "qwen3.8:27b"
PARSE_TEXT_LIMIT = 24000  # 04.parse_with_llm 과 동일

# USD / 1M tokens. haiku-5-5 는 100K 이하 프롬프트 요율.
PRICING = {
    "claude-haiku-4-5": {"input": 1.0, "output": 5.0, "cache_read": 0.1, "cache_write": 1.25},
    "claude-haiku-5-5": {"input": 0.1, "output": 0.5, "cache_read": 0.01, "cache_write": 0.125},
    "claude-opus-5-5": {"input": 4.0, "output": 20.0, "cache_read": 0.2, "cache_write": 5.0},
}

MODELS: Dict[str, Dict[str, Any]] = {
    "haiku45": {"provider": "anthropic", "model": "claude-haiku-4-5", "max_tokens": 4000},
    "haiku55_low": {"provider": "anthropic", "model": "claude-haiku-5-5", "effort": "low", "max_tokens": 8000},
    "haiku55_med": {"provider": "anthropic", "model": "claude-haiku-5-5", "effort": "medium", "max_tokens": 8000},
    "opus55_ref": {"provider": "anthropic", "model": "claude-opus-5-5", "effort": "high", "max_tokens": 16000},
    "qwen": {"provider": "ollama", "model": QWEN_MODEL, "think": False},
    "qwen_think": {"provider": "ollama", "model": QWEN_MODEL, "think": True},
}

YN_FIELDS = [
    "our_brand_mentioned", "our_brand_recommended", "our_brand_top1", "our_brand_top3",
    "evasion", "insufficient_info", "clarification_request", "off_topic",
]
ENUM_FIELDS = ["our_brand_sentiment", "evidence_type", "insufficient_info_level", "insufficient_info_subject"]
TARGET_FIELDS = [
    "target_competitor_mentioned", "target_competitor_recommended",
    "target_competitor_rank", "target_competitor_top1",
]
H2H_FIELDS = ["h2h_verdict", "h2h_lean"]
LIST_FIELDS = ["top_exposed_brands", "recommended_brands", "all_mentioned_brands"]
# 대시보드 핵심 지표에 직접 들어가는 필드
CORE_FIELDS = ["our_brand_mentioned", "our_brand_recommended", "our_brand_rank", "our_brand_top1", "our_brand_top3"]


# ── 표본 ─────────────────────────────────────────────────────────────

def load_sample(raw_path: Path, n_per_cell: int, seed: int) -> List[Dict]:
    data = json.loads(raw_path.read_text(encoding="utf-8"))
    rows = data if isinstance(data, list) else data.get("responses", [])
    rows = [r for r in rows if r.get("status") == "success" and (r.get("response") or "").strip()]
    cells: Dict[tuple, List[Dict]] = collections.defaultdict(list)
    for r in rows:
        cells[(r.get("engine"), r.get("category_code"))].append(r)
    rng = random.Random(seed)
    sample = []
    for key in sorted(cells):
        pool = sorted(cells[key], key=lambda r: r["call_key"])
        sample.extend(rng.sample(pool, min(n_per_cell, len(pool))))
    return sample


def user_content(resp: Dict) -> str:
    text = p04.strip_reference_footnotes(resp.get("response") or "")
    tc = (resp.get("target_competitor") or "").strip()
    return (
        f"타깃 경쟁사: {tc or '없음'}\n\n"
        f"응답:\n---\n{p04._clip_preserving_tail(text, PARSE_TEXT_LIMIT)}\n---"
    )


# ── 호출 ─────────────────────────────────────────────────────────────

class Budget:
    def __init__(self, usd: float, max_calls: int):
        self.usd, self.max_calls = usd, max_calls
        self.spent, self.calls = 0.0, 0
        self.lock = threading.Lock()

    def take_call(self) -> bool:
        with self.lock:
            if self.spent >= self.usd or self.calls >= self.max_calls:
                return False
            self.calls += 1
            return True

    def add(self, usd: float) -> None:
        with self.lock:
            self.spent += usd


def anthropic_cost(model: str, u) -> float:
    p = PRICING[model]
    return (
        (u.input_tokens or 0) * p["input"]
        + (u.output_tokens or 0) * p["output"]
        + (getattr(u, "cache_read_input_tokens", 0) or 0) * p["cache_read"]
        + (getattr(u, "cache_creation_input_tokens", 0) or 0) * p["cache_write"]
    ) / 1e6


def call_anthropic(client, spec: Dict, system: str, content: str, budget: Budget) -> Dict:
    kwargs: Dict[str, Any] = dict(
        model=spec["model"],
        max_tokens=spec["max_tokens"],
        system=[{"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}],
        messages=[{"role": "user", "content": content}],
        output_format=p04.ParseResult,
    )
    if spec.get("effort"):
        kwargs["output_config"] = {"effort": spec["effort"]}
    total_cost, last_err = 0.0, ""
    for _ in range(2):
        if not budget.take_call():
            return {"_error": "budget", "cost_usd": total_cost}
        t0 = time.time()
        try:
            res = client.messages.parse(**kwargs)
        except Exception as e:  # 비교 실험이라 재시도 1회 후 실패로 기록
            last_err = f"{type(e).__name__}: {str(e)[:200]}"
            continue
        cost = anthropic_cost(spec["model"], res.usage)
        budget.add(cost)
        total_cost += cost
        if res.stop_reason == "refusal":
            # 기준 답안이 다른 모델로 바뀌면 비교가 오염되므로 fallbacks 를 쓰지 않고 실패로 남긴다
            return {"_error": "refusal", "cost_usd": total_cost}
        if res.parsed_output is None:
            last_err = f"no parsed_output (stop_reason={res.stop_reason})"
            continue
        return {
            "out": res.parsed_output.model_dump(),
            "cost_usd": total_cost,
            "latency_s": round(time.time() - t0, 2),
            "usage": {"in": res.usage.input_tokens, "out": res.usage.output_tokens,
                      "cache_r": getattr(res.usage, "cache_read_input_tokens", 0) or 0},
        }
    return {"_error": last_err, "cost_usd": total_cost}


SCHEMA = p04.ParseResult.model_json_schema()


def call_ollama(spec: Dict, system: str, content: str) -> Dict:
    payload = {
        "model": spec["model"],
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": content}],
        "format": SCHEMA,
        "stream": False,
        "think": spec["think"],
        "keep_alive": "30m",
        "options": {"temperature": 0, "num_ctx": 32768},
    }
    last_err = ""
    for _ in range(2):
        t0 = time.time()
        try:
            r = requests.post(OLLAMA_URL, json=payload, timeout=900)
            r.raise_for_status()
            d = r.json()
            out = p04.ParseResult.model_validate_json(d["message"]["content"]).model_dump()
        except Exception as e:
            last_err = f"{type(e).__name__}: {str(e)[:200]}"
            continue
        return {
            "out": out,
            "cost_usd": 0.0,
            "latency_s": round(time.time() - t0, 2),
            "usage": {"in": d.get("prompt_eval_count"), "out": d.get("eval_count")},
        }
    return {"_error": last_err, "cost_usd": 0.0}


def run_model(key: str, sample: List[Dict], system: str, out_dir: Path, budget: Budget,
              concurrency: int) -> None:
    spec = MODELS[key]
    path = out_dir / f"{key}.jsonl"
    done = set()
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            d = json.loads(line)
            if "out" in d:
                done.add(d["call_key"])
    todo = [r for r in sample if r["call_key"] not in done]
    print(f"[{key}] todo {len(todo)} / {len(sample)}", flush=True)
    if not todo:
        return
    client = None
    if spec["provider"] == "anthropic":
        from anthropic import Anthropic
        client = Anthropic(api_key=p04.ANTHROPIC_API_KEY, max_retries=2, timeout=300)
    lock = threading.Lock()
    workers = concurrency if spec["provider"] == "anthropic" else 1  # 로컬 GPU 는 직렬

    def task(resp: Dict) -> Dict:
        content = user_content(resp)
        if spec["provider"] == "anthropic":
            res = call_anthropic(client, spec, system, content, budget)
        else:
            res = call_ollama(spec, system, content)
        return {"call_key": resp["call_key"], "model_key": key, **res}

    n, t0 = 0, time.time()
    with path.open("a", encoding="utf-8") as w, ThreadPoolExecutor(workers) as ex:
        for res in ex.map(task, todo):
            with lock:
                w.write(json.dumps(res, ensure_ascii=False) + "\n")
                w.flush()
                n += 1
                if n % 10 == 0 or n == len(todo):
                    print(f"  [{key}] {n}/{len(todo)} {time.time() - t0:.0f}s spent=${budget.spent:.3f}",
                          flush=True)


# ── 집계 ─────────────────────────────────────────────────────────────

def norm_brand(v: str) -> str:
    return re.sub(r"[\s\-_·.,/()\[\]'\"“”‘’]+", "", (v or "").lower())


def norm_scalar(v):
    return None if v in (None, "") else v


def jaccard(a: List[str], b: List[str]) -> float:
    sa, sb = {norm_brand(x) for x in a if x}, {norm_brand(x) for x in b if x}
    if not sa and not sb:
        return 1.0
    return len(sa & sb) / len(sa | sb)


def field_scope(field: str, resp: Dict) -> bool:
    if field in H2H_FIELDS:
        return resp.get("category_code") == "H2H"
    if field in TARGET_FIELDS:
        return bool((resp.get("target_competitor") or "").strip())
    return True


def compare(a: Dict[str, Dict], b: Dict[str, Dict], sample: List[Dict]) -> Dict[str, Dict]:
    """두 모델 출력의 필드별 일치율. 둘 다 성공한 call_key 만 본다."""
    fields = YN_FIELDS + ["our_brand_rank"] + ENUM_FIELDS + TARGET_FIELDS + H2H_FIELDS + LIST_FIELDS
    stats = {}
    for f in fields:
        vals = []
        for resp in sample:
            k = resp["call_key"]
            if k not in a or k not in b or not field_scope(f, resp):
                continue
            if f in LIST_FIELDS:
                vals.append(jaccard(a[k].get(f) or [], b[k].get(f) or []))
            else:
                vals.append(1.0 if norm_scalar(a[k].get(f)) == norm_scalar(b[k].get(f)) else 0.0)
        if vals:
            stats[f] = {"n": len(vals), "agree": statistics.mean(vals)}
    return stats


def load_outputs(out_dir: Path, key: str) -> Dict[str, Dict]:
    path = out_dir / f"{key}.jsonl"
    outs: Dict[str, Dict] = {}
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            d = json.loads(line)
            if "out" in d:
                outs[d["call_key"]] = d
    return outs


def summarize(out_dir: Path, sample: List[Dict], keys: List[str]) -> Dict:
    raw = {k: load_outputs(out_dir, k) for k in keys}
    outs = {k: {ck: d["out"] for ck, d in v.items()} for k, v in raw.items()}
    errors = {}
    for k in keys:
        path = out_dir / f"{k}.jsonl"
        errs = collections.Counter()
        if path.exists():
            last = {}
            for line in path.read_text(encoding="utf-8").splitlines():
                d = json.loads(line)
                last[d["call_key"]] = d
            for d in last.values():
                if "out" not in d:
                    errs[d.get("_error", "?")[:60]] += 1
        errors[k] = dict(errs)
    perf = {}
    for k, v in raw.items():
        lat = [d["latency_s"] for d in v.values() if d.get("latency_s") is not None]
        cost = sum(d.get("cost_usd", 0) for d in v.values())
        perf[k] = {
            "ok": len(v), "of": len(sample),
            "latency_median_s": round(statistics.median(lat), 1) if lat else None,
            "cost_usd": round(cost, 4),
            "cost_per_1k_usd": round(cost / len(v) * 1000, 2) if v else None,
        }
    pairs = {}
    for i, a in enumerate(keys):
        for b in keys[i + 1:]:
            pairs[f"{a}|{b}"] = compare(outs[a], outs[b], sample)
    # 불일치 사례(질문용): qwen 계열 vs haiku 계열 핵심 필드
    disagreements = []
    for resp in sample:
        ck = resp["call_key"]
        row = {k: outs[k].get(ck) for k in keys}
        if any(v is None for v in row.values()):
            continue
        diff = [f for f in CORE_FIELDS + H2H_FIELDS
                if field_scope(f, resp) and len({json.dumps(norm_scalar(row[k].get(f))) for k in keys}) > 1]
        if diff:
            disagreements.append({
                "call_key": ck, "fields": diff,
                "values": {f: {k: row[k].get(f) for k in keys} for f in diff},
            })
    return {"sample_n": len(sample), "models": keys, "perf": perf, "errors": errors,
            "pairs": pairs, "disagreements": disagreements}


def render_md(summary: Dict, ref: Optional[str]) -> str:
    keys = summary["models"]
    lines = [f"# 파서 모델 비교 (표본 {summary['sample_n']}건)", ""]
    lines += ["## 실행", "", "| 모델 | 성공 | 지연 중앙값(s) | 표본 비용($) | 1천건당($) | 실패 |", "|---|---|---|---|---|---|"]
    for k in keys:
        p = summary["perf"][k]
        lines.append(f"| {k} | {p['ok']}/{p['of']} | {p['latency_median_s']} | {p['cost_usd']} | "
                     f"{p['cost_per_1k_usd']} | {summary['errors'][k] or '-'} |")
    groups = [("핵심", CORE_FIELDS), ("기타 Y/N·enum", [f for f in YN_FIELDS + ENUM_FIELDS if f not in CORE_FIELDS]),
              ("타깃 경쟁사", TARGET_FIELDS), ("H2H", H2H_FIELDS), ("브랜드 목록(Jaccard)", LIST_FIELDS)]
    sections = [("모델 쌍 일치율", lambda a, b: ref not in (a, b))]
    if ref:
        sections.insert(0, (f"기준({ref}) 대비 일치율", lambda a, b: ref in (a, b)))
    for title, pair_filter in sections:
        pair_keys = [pk for pk in summary["pairs"] if pair_filter(*pk.split("|"))]
        if not pair_keys:
            continue
        cols = [pk.replace("|", " vs ") for pk in pair_keys]
        lines += ["", f"## {title}", "", "| 필드 | " + " | ".join(cols) + " |", "|---|" + "---|" * len(cols)]
        for gname, fields in groups:
            lines.append(f"| **{gname}** |" + " |" * len(cols))
            for f in fields:
                cells = []
                for pk in pair_keys:
                    s = summary["pairs"][pk].get(f)
                    cells.append(f"{s['agree'] * 100:.0f}% (n={s['n']})" if s else "-")
                lines.append(f"| {f} | " + " | ".join(cells) + " |")
            avg = []
            for pk in pair_keys:
                vals = [summary["pairs"][pk][f]["agree"] for f in fields if f in summary["pairs"][pk]]
                avg.append(f"{statistics.mean(vals) * 100:.0f}%" if vals else "-")
            lines.append(f"| _평균_ | " + " | ".join(avg) + " |")
    lines += ["", f"## 핵심·H2H 필드 불일치 {len(summary['disagreements'])}건 (상위 25)", ""]
    for d in summary["disagreements"][:25]:
        vals = "; ".join(f"{f}: " + ", ".join(f"{k}={v}" for k, v in d["values"][f].items()) for f in d["fields"])
        lines.append(f"- `{d['call_key']}` — {vals}")
    return "\n".join(lines) + "\n"


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--brand", required=True)
    ap.add_argument("--raw", help="기본: <브랜드>/results/raw_all.json")
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--models", default="haiku45,haiku55_low,qwen,opus55_ref")
    ap.add_argument("--ref", default="opus55_ref", help="기준 답안 모델 키(없으면 빈 문자열)")
    ap.add_argument("--n-per-cell", type=int, default=7, help="엔진×카테고리 칸당 표본 수")
    ap.add_argument("--limit", type=int, default=0, help="표본 앞 N건만(시범용)")
    ap.add_argument("--seed", type=int, default=20261017)
    ap.add_argument("--budget-usd", type=float, default=0.0, help="Anthropic 유료 호출 상한(필수, 0이면 유료 모델 건너뜀)")
    ap.add_argument("--max-calls", type=int, default=1000)
    ap.add_argument("--concurrency", type=int, default=6)
    ap.add_argument("--report-only", action="store_true")
    args = ap.parse_args()

    brand_path = Path(args.brand)
    brand = p04.load_brand_config(str(brand_path))
    raw_path = Path(args.raw) if args.raw else brand_path.parent / "results" / "raw_all.json"
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    keys = [k.strip() for k in args.models.split(",") if k.strip()]
    unknown = [k for k in keys if k not in MODELS]
    if unknown:
        sys.exit(f"알 수 없는 모델 키: {unknown}")

    sample = load_sample(raw_path, args.n_per_cell, args.seed)
    if args.limit:
        sample = sample[: args.limit]
    (out_dir / "sample_keys.json").write_text(
        json.dumps([r["call_key"] for r in sample], ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"표본 {len(sample)}건:", dict(collections.Counter((r['engine'], r['category_code']) for r in sample)))

    if not args.report_only:
        system = p04.build_parse_system(brand, p04.get_competitors(brand))
        budget = Budget(args.budget_usd, args.max_calls)
        for k in keys:
            if MODELS[k]["provider"] == "anthropic" and args.budget_usd <= 0:
                print(f"[{k}] --budget-usd 미지정 → 건너뜀")
                continue
            run_model(k, sample, system, out_dir, budget, args.concurrency)
        print(f"Anthropic 사용액 ${budget.spent:.4f} / 상한 ${args.budget_usd}")

    ref = args.ref if args.ref in keys else None
    summary = summarize(out_dir, sample, keys)
    (out_dir / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
    md = render_md(summary, ref)
    (out_dir / "report.md").write_text(md, encoding="utf-8")
    print(md)


if __name__ == "__main__":
    main()
