#!/usr/bin/env python3
"""
rufus_collect.py — Amazon "Alexa for shopping"(구 Rufus) 브라우저 수집 큐 관리자

아마존 온사이트 쇼핑 AI(Alexa for shopping, 구 Rufus)는 API 가 없어 브라우저로만
측정할 수 있다. 이 스크립트는 브라우저 조작을 하지 않는다 — 조작(질문 입력, 응답
복사, New chat 리셋)은 Claude-in-Chrome 이 수행하고, 이 스크립트는 그 결과를
03_run_audit.py 의 봉투(envelope) 계약과 호환되는 raw JSONL 로 관리한다.

원칙 (03 과 동일):
  0. raw 는 run_id 디렉토리에 격리 보존. append-only, 과거 run 절대 덮어쓰지 않음.
  1. 봉투 top-level 은 04 가 소비하는 계약 필드를 유지 (prompt_id, category_code,
     response, citations, engine, status ...). 단 transport="browser",
     reliability="browser_observed" 로 엔진 신뢰도를 API 수집과 분리해 박는다.
  2. 멱등 재개: responses.jsonl 을 스캔해 이미 ok 인 call_key 는 건너뛴다.
     중간에 끊겨도 plan 을 다시 만들 필요 없이 next 부터 이어진다.
  3. 기존 03/04/05 가 소비하는 results/runs/ · raw_responses.json 호환뷰를
     건드리지 않도록 results/rufus_runs/ 별도 네임스페이스에 저장한다.

저장 구조:
  brands/<slug>/results/rufus_runs/
    latest_run.txt                # 최신 run_id
    <run_id>/
      manifest.json               # 콜 계획 + 프롬프트 스냅샷 + 수집 환경 메모
      responses.jsonl             # ★ 원천. 콜 1건 = 1줄(JSON). append-only

사용 흐름:
  1) 계획 생성 (질문지 CSV → 콜 목록):
     python3 pipeline/rufus_collect.py plan --brand example_brand \
         --prompts brands/example_brand/prompts_rufus_us.csv --runs 2
  2) 다음 pending 콜 조회 (브라우저 루프가 반복 호출):
     python3 pipeline/rufus_collect.py next --brand example_brand
  3) 응답 저장 (브라우저가 추출한 JSON 파일을 봉투로 감싸 append):
     python3 pipeline/rufus_collect.py save --brand example_brand \
         --call-key "NEUTRAL-002|rufus|1" --file /tmp/resp.json
     # resp.json: {"content": "...", "products": [...], "sources": [...],
     #             "suggested_followups": [...]}  — content 만 필수
  4) 실패 기록: ... fail --brand example_brand --call-key "..." --error "captcha"
  5) 진행 상황: ... status --brand example_brand

run 반복(run_number 1→2)은 같은 plan 안의 별개 콜이다. 봇 감지 완화를 위해
run 2 는 다른 날/세션에 돌리는 것을 권장한다 (멱등 재개가 그대로 이어준다).
"""

import argparse
import csv
import hashlib
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent

if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
from common.paths import clinic_data_dir  # noqa: E402
ENGINE = "rufus"
RAW_SCHEMA_VERSION = "2.0"

# 04 가 소비하는 프롬프트 계약 필드 (봉투 top-level 로 그대로 복사)
PROMPT_FIELDS = [
    "prompt_id", "category_code", "category", "subcategory",
    "target_competitor", "prompt_text",
]


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def rufus_dir(brand: str) -> Path:
    return clinic_data_dir() / brand / "results" / "rufus_runs"


def resolve_run(brand: str, run_id: str = "") -> Path:
    base = rufus_dir(brand)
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
    """responses.jsonl 에서 종결(ok 또는 failed_permanent) 상태의 call_key 집합."""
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

    run_id = args.run_id or datetime.now().strftime("%Y%m%d-%H%M%S") + f"-rufus-{args.brand}"
    run_dir = rufus_dir(args.brand) / run_id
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
        # 수집 환경 계약 — 브라우저 루프 시작 시 이 상태를 먼저 확인할 것
        "collection_contract": {
            "surface": "amazon.com 데스크톱 'Alexa for shopping' 패널",
            "deliver_to": "New York 10001 (미국 모드 필수)",
            "language": "en_US",
            "reset": "질문마다 ⋮ 메뉴 → New chat (문맥 오염 차단)",
            "pacing": "콜 간 20초 이상 간격 권장 (봇 감지 완화)",
        },
        "calls": calls,
        "prompts": prompts,  # 스냅샷 (재현성)
    }
    (run_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
    (rufus_dir(args.brand) / "latest_run.txt").write_text(run_id)
    print(f"✅ plan 생성: {run_dir}")
    print(f"   프롬프트 {len(prompts)}개 × {args.runs}회 = 콜 {len(calls)}건")


# ────────────────────────────────────────────────────────────────────
# next
# ────────────────────────────────────────────────────────────────────
def cmd_next(args):
    run_dir = resolve_run(args.brand, args.run_id)
    manifest = load_manifest(run_dir)
    done = done_call_keys(run_dir)
    prompts_by_id = {p["prompt_id"]: p for p in manifest["prompts"]}
    for call in manifest["calls"]:
        if call["call_key"] in done:
            continue
        prompt = prompts_by_id[call["prompt_id"]]
        print(json.dumps({
            "call_key": call["call_key"],
            "run_number": call["run_number"],
            "remaining": manifest["call_count"] - len(done),
            **{k: prompt.get(k, "") for k in PROMPT_FIELDS},
        }, ensure_ascii=False))
        return
    print(json.dumps({"done": True, "message": "모든 콜 완료"}, ensure_ascii=False))


# ────────────────────────────────────────────────────────────────────
# save / fail
# ────────────────────────────────────────────────────────────────────
def build_envelope(manifest: dict, call_key: str, *, status: str,
                   result: dict = None, error: str = "") -> dict:
    result = result or {}
    prompt_id = call_key.split("|", 1)[0]
    run_number = int(call_key.rsplit("|", 1)[1])
    prompts_by_id = {p["prompt_id"]: p for p in manifest["prompts"]}
    prompt = prompts_by_id.get(prompt_id)
    if prompt is None:
        sys.exit(f"manifest 에 없는 prompt_id: {prompt_id}")
    return {
        "schema_version": RAW_SCHEMA_VERSION,
        "run_id": manifest["run_id"],
        "call_key": call_key,
        "prompt_hash": prompt_hash(prompt),
        # ── 04 소비 계약 필드 ──
        **{k: prompt.get(k, "") for k in PROMPT_FIELDS},
        "run_number": run_number,
        "lang": prompt.get("language", prompt.get("lang", "en")),
        "response": result.get("content", ""),
        "citations": result.get("sources", []),
        # ── rufus 고유 구조 (상품 카드 랭킹) ──
        "products": result.get("products", []),
        "suggested_followups": result.get("suggested_followups", []),
        # ── 메타 ──
        "engine": ENGINE,
        "execution_surface": "onsite_panel",
        "api_product": "none",
        "search_policy": "native",
        "model_requested": "alexa-for-shopping",
        "model_returned": "",
        "transport": "browser",
        "reliability": "browser_observed",
        "status": status,
        "error": ({"message": error} if error else None),
        "collected_at": utc_now(),
    }


def append_record(run_dir: Path, record: dict):
    with open(run_dir / "responses.jsonl", "a", encoding="utf-8") as f:
        f.write(json.dumps(record, ensure_ascii=False) + "\n")


def cmd_save(args):
    run_dir = resolve_run(args.brand, args.run_id)
    manifest = load_manifest(run_dir)
    if args.call_key in done_call_keys(run_dir):
        print(f"⏭️  이미 종결된 콜 — 건너뜀: {args.call_key}")
        return
    result = json.loads(Path(args.file).read_text())
    content = str(result.get("content", "")).strip()
    if len(content) < 40:
        sys.exit(f"❌ content 가 너무 짧습니다({len(content)}자) — 추출 실패 의심. 저장 안 함.")
    append_record(run_dir, build_envelope(manifest, args.call_key, status="ok", result=result))
    done = len(done_call_keys(run_dir))
    print(f"✅ 저장: {args.call_key}  ({done}/{manifest['call_count']})")


def cmd_fail(args):
    run_dir = resolve_run(args.brand, args.run_id)
    manifest = load_manifest(run_dir)
    status = "failed_permanent" if args.permanent else "failed"
    append_record(run_dir, build_envelope(manifest, args.call_key, status=status, error=args.error))
    print(f"⚠️  실패 기록({status}): {args.call_key} — {args.error}")


# ────────────────────────────────────────────────────────────────────
# status
# ────────────────────────────────────────────────────────────────────
def cmd_status(args):
    run_dir = resolve_run(args.brand, args.run_id)
    manifest = load_manifest(run_dir)
    done = done_call_keys(run_dir)
    by_run = {}
    for call in manifest["calls"]:
        rn = call["run_number"]
        by_run.setdefault(rn, [0, 0])
        by_run[rn][1] += 1
        if call["call_key"] in done:
            by_run[rn][0] += 1
    print(f"run: {manifest['run_id']}  전체 {len(done)}/{manifest['call_count']}")
    for rn, (d, t) in sorted(by_run.items()):
        print(f"  run {rn}: {d}/{t}")


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[1])
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("plan", help="질문지 CSV 로 콜 계획 생성")
    p.add_argument("--brand", required=True)
    p.add_argument("--prompts", required=True)
    p.add_argument("--runs", type=int, default=2)
    p.add_argument("--run-id", default="")
    p.set_defaults(func=cmd_plan)

    for name, func in [("next", cmd_next), ("status", cmd_status)]:
        p = sub.add_parser(name)
        p.add_argument("--brand", required=True)
        p.add_argument("--run-id", default="")
        p.set_defaults(func=func)

    p = sub.add_parser("save", help="브라우저 추출 결과를 봉투로 저장")
    p.add_argument("--brand", required=True)
    p.add_argument("--call-key", required=True)
    p.add_argument("--file", required=True)
    p.add_argument("--run-id", default="")
    p.set_defaults(func=cmd_save)

    p = sub.add_parser("fail", help="실패 기록")
    p.add_argument("--brand", required=True)
    p.add_argument("--call-key", required=True)
    p.add_argument("--error", required=True)
    p.add_argument("--permanent", action="store_true")
    p.add_argument("--run-id", default="")
    p.set_defaults(func=cmd_fail)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
