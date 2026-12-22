#!/usr/bin/env python3
"""
naver_collect.py — 네이버 AI 브리핑(AI Overview) 수집기 (Apify actor 경유, PoC)

네이버 AI 브리핑은 공식 API 가 없다. 이 PoC 는 Apify actor
`johnvc/naver-ai-overview-api` 로 검색어별 AI 브리핑(답변 markdown + 인용
출처 칩)을 수집해, 03_run_audit.py 의 봉투(envelope) 계약과 호환되는 raw
JSONL 로 저장한다. 비용은 쿼리당 $0.012 (2026-08 기준, AI 브리핑 미표시도 과금).

⚠️ 서드파티 개인 개발자 actor 의존 — 지속성 보장이 없다. 이 레인의 고객 가치가
확인되면 자체 브라우저 수집(rufus_collect 패턴)으로 내재화한다.

원칙 (03/rufus_collect 와 동일):
  0. raw 는 run_id 디렉토리에 격리 보존. append-only, 과거 run 절대 덮어쓰지 않음.
  1. 봉투 top-level 은 04 소비 계약 필드 유지 (prompt_id, category_code, response,
     citations, engine, status ...). transport="apify_actor",
     reliability="third_party_scrape" 로 신뢰도를 API 수집과 분리해 박는다.
  2. 멱등 재개: responses.jsonl 을 스캔해 이미 종결된 call_key 는 건너뛴다.
  3. 기존 03/04/05 소비 경로를 건드리지 않도록 results/naver_runs/ 별도
     네임스페이스에 저장한다.

저장 구조:
  brands/<slug>/results/naver_runs/
    latest_run.txt
    <run_id>/
      manifest.json               # 콜 계획 + 프롬프트 스냅샷 + actor 계약 메모
      responses.jsonl             # ★ 원천. 콜 1건 = 1줄(JSON). append-only

사용 흐름:
  1) 계획:  python3 pipeline/naver_collect.py plan --brand <slug> \
               --prompts brands/<slug>/prompts.csv --runs 2
  2) 수집:  APIFY_API_TOKEN=... python3 pipeline/naver_collect.py collect \
               --brand <slug> [--batch-size 10] [--max-calls 20]
  3) 상황:  python3 pipeline/naver_collect.py status --brand <slug>

--dry-run 은 예상 콜 수와 비용만 출력하고 actor 를 호출하지 않는다.
"""

import argparse
import csv
import hashlib
import json
import os
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent

if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
from common.paths import clinic_data_dir  # noqa: E402
ENGINE = "naver_aib"
RAW_SCHEMA_VERSION = "2.0"
ACTOR_ID = "johnvc~naver-ai-overview-api"
COST_PER_QUERY_USD = 0.012  # 2026-08 기준 — actor 가격표에서 확인
APIFY_SYNC_ENDPOINT = (
    "https://api.apify.com/v2/acts/{actor}/run-sync-get-dataset-items"
)
# run-sync 는 Apify 쪽 상한(약 5분)이 있어 배치를 작게 유지한다.
DEFAULT_BATCH_SIZE = 10
REQUEST_TIMEOUT_S = 300

PROMPT_FIELDS = [
    "prompt_id", "category_code", "category", "subcategory",
    "target_competitor", "prompt_text",
]


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def naver_dir(brand: str) -> Path:
    return clinic_data_dir() / brand / "results" / "naver_runs"


def resolve_run(brand: str, run_id: str = "") -> Path:
    base = naver_dir(brand)
    if not run_id:
        latest = base / "latest_run.txt"
        if not latest.exists():
            sys.exit("계획이 없습니다. 먼저 plan 을 실행하세요.")
        run_id = latest.read_text().strip()
    run_dir = base / run_id
    if not (run_dir / "manifest.json").exists():
        sys.exit(f"run 을 찾을 수 없습니다: {run_dir}")
    return run_dir


def prompt_hash(prompt: dict) -> str:
    basis = f"{prompt.get('prompt_id','')}|{prompt.get('prompt_text','')}"
    return hashlib.sha256(basis.encode("utf-8")).hexdigest()


def make_call_key(prompt_id: str, run_number: int) -> str:
    return f"{prompt_id}|{ENGINE}|{run_number}"


def load_manifest(run_dir: Path) -> dict:
    return json.loads((run_dir / "manifest.json").read_text())


def done_call_keys(run_dir: Path) -> set:
    done = set()
    path = run_dir / "responses.jsonl"
    if not path.exists():
        return done
    for line in path.read_text().splitlines():
        if not line.strip():
            continue
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue
        if rec.get("status") in ("ok", "failed_permanent"):
            done.add(rec.get("call_key"))
    return done


def append_record(run_dir: Path, record: dict):
    with open(run_dir / "responses.jsonl", "a", encoding="utf-8") as f:
        f.write(json.dumps(record, ensure_ascii=False) + "\n")


# ────────────────────────────────────────────────────────────────────
# plan
# ────────────────────────────────────────────────────────────────────
def cmd_plan(args):
    prompts_path = Path(args.prompts)
    if not prompts_path.exists():
        sys.exit(f"질문지 CSV 없음: {prompts_path}")
    with open(prompts_path, newline="", encoding="utf-8") as f:
        prompts = [row for row in csv.DictReader(f) if row.get("prompt_text", "").strip()]
    if not prompts:
        sys.exit("질문지에 유효한 프롬프트가 없습니다.")

    run_id = args.run_id or datetime.now().strftime("%Y%m%d-%H%M%S") + f"-naver-{args.brand}"
    run_dir = naver_dir(args.brand) / run_id
    if run_dir.exists():
        sys.exit(f"이미 존재하는 run: {run_dir} (raw 보존 원칙 — 덮어쓰지 않음)")
    run_dir.mkdir(parents=True)

    calls = [
        {"call_key": make_call_key(p["prompt_id"], rn), "prompt_id": p["prompt_id"], "run_number": rn}
        for rn in range(1, args.runs + 1)
        for p in prompts
    ]
    manifest = {
        "run_id": run_id,
        "engine": ENGINE,
        "created_at": utc_now(),
        "prompts_file": str(prompts_path),
        "runs": args.runs,
        "call_count": len(calls),
        "collection_contract": {
            "surface": "naver.com 검색 AI 브리핑 (Apify actor 경유)",
            "actor": ACTOR_ID,
            "cost_per_query_usd": COST_PER_QUERY_USD,
            "estimated_cost_usd": round(len(calls) * COST_PER_QUERY_USD, 2),
            "caveat": "서드파티 scrape — 미표시(ai_overview_present=false)도 과금·정상 관측",
        },
        "calls": calls,
        "prompts": prompts,  # 스냅샷 (재현성)
    }
    (run_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
    (naver_dir(args.brand) / "latest_run.txt").write_text(run_id)
    print(f"✅ plan 생성: {run_dir}")
    print(
        f"   프롬프트 {len(prompts)}개 × {args.runs}회 = 콜 {len(calls)}건"
        f" (예상 비용 ~${len(calls) * COST_PER_QUERY_USD:.2f})"
    )


# ────────────────────────────────────────────────────────────────────
# collect
# ────────────────────────────────────────────────────────────────────
def run_actor_batch(token: str, queries: list) -> list:
    """Apify actor 를 동기 실행해 dataset item 목록을 반환한다."""
    url = APIFY_SYNC_ENDPOINT.format(actor=ACTOR_ID) + "?" + urllib.parse.urlencode(
        {"token": token}
    )
    payload = json.dumps({"queries": queries}).encode("utf-8")
    req = urllib.request.Request(
        url, data=payload, headers={"Content-Type": "application/json"}
    )
    with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT_S) as resp:
        body = resp.read().decode("utf-8")
    items = json.loads(body)
    if not isinstance(items, list):
        raise ValueError(f"actor 응답이 리스트가 아님: {type(items).__name__}")
    return items


def build_envelope(manifest: dict, call_key: str, *, status: str,
                   item: dict = None, error: str = "") -> dict:
    item = item or {}
    prompt_id = call_key.split("|", 1)[0]
    run_number = int(call_key.rsplit("|", 1)[1])
    prompts_by_id = {p["prompt_id"]: p for p in manifest["prompts"]}
    prompt = prompts_by_id.get(prompt_id)
    if prompt is None:
        sys.exit(f"manifest 에 없는 prompt_id: {prompt_id}")
    references = item.get("references") or []
    citations = [
        {
            "url": ref.get("link", ""),
            "title": ref.get("title", ""),
            "source": ref.get("source", ""),
        }
        for ref in references
        if isinstance(ref, dict) and ref.get("link")
    ]
    return {
        "schema_version": RAW_SCHEMA_VERSION,
        "run_id": manifest["run_id"],
        "call_key": call_key,
        "prompt_hash": prompt_hash(prompt),
        # ── 04 소비 계약 필드 ──
        **{k: prompt.get(k, "") for k in PROMPT_FIELDS},
        "run_number": run_number,
        "lang": prompt.get("language", prompt.get("lang", "ko")),
        "response": str(item.get("markdown") or ""),
        "citations": citations,
        # ── 네이버 고유 구조 ──
        "ai_overview_present": bool(item.get("ai_overview_present")),
        "text_blocks": item.get("text_blocks") or [],
        "related_questions": item.get("related_questions") or [],
        # ── 메타 ──
        "engine": ENGINE,
        "execution_surface": "naver_search_ai_briefing",
        "api_product": "apify:" + ACTOR_ID,
        "search_policy": "native",
        "model_requested": "naver-ai-briefing",
        "model_returned": "",
        "transport": "apify_actor",
        "reliability": "third_party_scrape",
        "status": status,
        "error": ({"message": error} if error else None),
        "collected_at": utc_now(),
    }


def cmd_collect(args):
    run_dir = resolve_run(args.brand, args.run_id)
    manifest = load_manifest(run_dir)
    done = done_call_keys(run_dir)
    prompts_by_id = {p["prompt_id"]: p for p in manifest["prompts"]}
    pending = [c for c in manifest["calls"] if c["call_key"] not in done]
    if args.max_calls:
        pending = pending[: args.max_calls]
    if not pending:
        print("모든 콜이 이미 종결되었습니다.")
        return
    est = len(pending) * COST_PER_QUERY_USD
    print(f"pending {len(pending)}건 (예상 비용 ~${est:.2f})")
    if args.dry_run:
        for call in pending[:10]:
            print(f"  - {call['call_key']}: {prompts_by_id[call['prompt_id']]['prompt_text'][:60]}")
        if len(pending) > 10:
            print(f"  ... 외 {len(pending) - 10}건")
        return

    token = os.environ.get("APIFY_API_TOKEN", "").strip()
    if not token:
        sys.exit(
            "APIFY_API_TOKEN 이 없습니다. https://apify.com 에서 발급 후\n"
            "  APIFY_API_TOKEN=... python3 pipeline/naver_collect.py collect ..."
        )

    ok = failed = 0
    queue = list(pending)
    while queue:
        batch, queue = queue[: args.batch_size], queue[args.batch_size :]
        # 같은 배치 안에서 같은 질문이 반복되면(runs>1) 한 행만 돌아오므로
        # run_number 가 다른 동일 프롬프트는 다음 배치로 미룬다.
        seen_prompts = set()
        queries, batch_calls = [], []
        for call in batch:
            if call["prompt_id"] in seen_prompts:
                queue.append(call)
                continue
            seen_prompts.add(call["prompt_id"])
            queries.append(prompts_by_id[call["prompt_id"]]["prompt_text"].strip())
            batch_calls.append(call)

        print(f"▶ actor 호출: {len(queries)}건 ...")
        try:
            items = run_actor_batch(token, queries)
        except Exception as exc:  # noqa: BLE001 — 배치 실패는 기록 후 계속
            # 배치 전체 실패 — 일시 실패로 기록하고 다음 배치 진행(멱등 재개 가능)
            for call in batch_calls:
                append_record(
                    run_dir,
                    build_envelope(
                        manifest, call["call_key"], status="failed",
                        error=f"{type(exc).__name__}: {exc}",
                    ),
                )
                failed += 1
            print(f"  ⚠️ 배치 실패: {exc}")
            continue

        items_by_query = {str(it.get("query", "")).strip(): it for it in items}
        for call, query in zip(batch_calls, queries):
            item = items_by_query.get(query)
            if item is None:
                append_record(
                    run_dir,
                    build_envelope(
                        manifest, call["call_key"], status="failed",
                        error="actor 결과에 해당 query 행 없음",
                    ),
                )
                failed += 1
                continue
            append_record(
                run_dir,
                build_envelope(manifest, call["call_key"], status="ok", item=item),
            )
            ok += 1
        if queue:
            time.sleep(args.pause)

    total_done = len(done_call_keys(run_dir))
    print(f"✅ 수집 완료: ok {ok} / 실패 {failed}  (누적 종결 {total_done}/{manifest['call_count']})")
    if failed:
        print("   실패 콜은 다음 collect 실행에서 자동 재시도됩니다 (멱등 재개).")


# ────────────────────────────────────────────────────────────────────
# status
# ────────────────────────────────────────────────────────────────────
def cmd_status(args):
    run_dir = resolve_run(args.brand, args.run_id)
    manifest = load_manifest(run_dir)
    done = done_call_keys(run_dir)
    present = absent = 0
    path = run_dir / "responses.jsonl"
    if path.exists():
        for line in path.read_text().splitlines():
            try:
                rec = json.loads(line)
            except json.JSONDecodeError:
                continue
            if rec.get("status") != "ok":
                continue
            if rec.get("ai_overview_present"):
                present += 1
            else:
                absent += 1
    print(f"run: {manifest['run_id']}  종결 {len(done)}/{manifest['call_count']}")
    print(f"  AI 브리핑 표시 {present} / 미표시 {absent}")


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[1])
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("plan", help="질문지 CSV 로 콜 계획 생성")
    p.add_argument("--brand", required=True)
    p.add_argument("--prompts", required=True)
    p.add_argument("--runs", type=int, default=2)
    p.add_argument("--run-id", default="")
    p.set_defaults(func=cmd_plan)

    p = sub.add_parser("collect", help="Apify actor 로 pending 콜 수집")
    p.add_argument("--brand", required=True)
    p.add_argument("--run-id", default="")
    p.add_argument("--batch-size", type=int, default=DEFAULT_BATCH_SIZE)
    p.add_argument("--max-calls", type=int, default=0, help="이번 실행 상한(0=전부)")
    p.add_argument("--pause", type=float, default=2.0, help="배치 간 대기(초)")
    p.add_argument("--dry-run", action="store_true", help="호출 없이 계획/비용만 출력")
    p.set_defaults(func=cmd_collect)

    p = sub.add_parser("status")
    p.add_argument("--brand", required=True)
    p.add_argument("--run-id", default="")
    p.set_defaults(func=cmd_status)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
