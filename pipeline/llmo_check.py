#!/usr/bin/env python3
"""
llmo_check.py — LLMO(모델 인지) 측정: 브라우징 OFF 상태의 브랜드 지식 스냅샷

GEO 감사(03)는 "검색하는 AI"를 재고, 이 스크립트는 "모델 자체의 지식"을 잰다.
사용자가 검색 없이 "○○가 뭐야?"라고 물었을 때 모델이 브랜드를 아는가 —
효과가 학습 주기 단위로 느리게 쌓이는 대신 분기 단위로 재측정하는 지표다.

측정 설계:
  - 웹 검색/그라운딩 도구를 끈 채 각 엔진(OpenAI/Claude/Gemini)에 질문한다.
    Perplexity 는 검색 네이티브라 이 레인에서 제외.
  - 답변을 brand_config 의 사실(product_description)과 대조해
    known_correct(맞게 앎) / known_incorrect(틀리게 앎) / unknown(모름) 으로
    Claude(haiku) 가 분류한다. 원문 답변은 전부 보존한다.
  - 결과는 append 전용 스냅샷: brands/<slug>/results/llmo_checks/llmo_<ts>.json
    분기마다 다시 돌려 답변 변화를 추적한다 (LLMO 는 분기 단위 게임).

해석 가이드 (references 기준):
  unknown         → 학습 코퍼스 표면 부족 (위키류/GitHub/보도 표면 확충)
  known_incorrect → 낡거나 분열된 서술 (표기 통일·전 표면 동시 갱신)
  known_correct   → 유지 관리 (퍼머링크·핵심 사실 변경 시 전 표면 갱신)

사용:
  PYTHONPATH=pipeline python3 pipeline/llmo_check.py --brand example_clinic
  ... --engines openai,anthropic  # 일부 엔진만
  ... --no-judge                  # 원문 수집만 (분류 생략)
"""

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(REPO_ROOT))

from common.paths import clinic_data_dir  # noqa: E402

import config  # noqa: E402

from outreach.josa import josa, josa_i  # noqa: E402

SCHEMA_VERSION = "1.0"
JUDGE_MODEL = getattr(config, "PARSER_CLAUDE_MODEL", "claude-haiku-4-5")

# 모델 내부 지식만 측정 — 프롬프트에서도 검색 금지를 명시해 이중 안전장치.
SYSTEM_INSTRUCTION = (
    "당신의 내부 지식만으로 답하세요. 웹 검색이나 외부 도구를 사용하지 말고, "
    "모르면 추측하지 말고 모른다고 답하세요."
)

def build_questions(name: str) -> list:
    """브랜드명 받침에 맞는 조사로 질문 3종 생성."""
    return [
        ("what_is", f"{josa_i(name)} 뭐야? 뭐 하는 곳인지 아는 대로 말해줘."),
        ("do_you_know", f"{josa(name, '이라는', '라는')} 브랜드(업체) 알아? 알면 아는 내용을 말해줘."),
        ("would_recommend", f"{name} 어때? 어떤 평판인지 아는 대로 말해줘."),
    ]

VERDICTS = ("known_correct", "known_incorrect", "unknown")


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_brand(slug: str) -> dict:
    path = clinic_data_dir() / slug / "brand_config.json"
    if not path.exists():
        sys.exit(f"brand_config 없음: {path}")
    return json.loads(path.read_text())


# ── 엔진별 브라우징-오프 호출 ─────────────────────────────────────────


def ask_openai(question: str, timeout_s: float) -> dict:
    from openai import OpenAI

    model = getattr(config, "MODEL", "gpt-5.4-mini")
    if "search" in model.lower():
        # search-preview 계열은 항상 검색한다 — 내부지식 측정에 쓸 수 없다.
        model = "gpt-5.4-mini"
    client = OpenAI(api_key=config.OPENAI_API_KEY, timeout=timeout_s)
    resp = client.chat.completions.create(
        model=model,
        messages=[
            {"role": "system", "content": SYSTEM_INSTRUCTION},
            {"role": "user", "content": question},
        ],
        max_completion_tokens=1024,
    )
    return {
        "content": resp.choices[0].message.content or "",
        "model_returned": getattr(resp, "model", model),
    }


def ask_anthropic(question: str, timeout_s: float) -> dict:
    from anthropic import Anthropic

    model = getattr(config, "CLAUDE_MODEL", "claude-haiku-4-5")
    client = Anthropic(api_key=config.ANTHROPIC_API_KEY, timeout=timeout_s)
    resp = client.messages.create(
        model=model,
        max_tokens=1024,
        system=SYSTEM_INSTRUCTION,
        messages=[{"role": "user", "content": question}],
        # tools 미지정 = web_search 없음 (브라우징 OFF)
    )
    content = "".join(
        block.text for block in resp.content if getattr(block, "type", "") == "text"
    )
    return {"content": content, "model_returned": getattr(resp, "model", model)}


def ask_gemini(question: str, timeout_s: float) -> dict:
    from google import genai
    from google.genai import types

    engines = getattr(config, "ENGINES", {})
    model = (engines.get("gemini") or {}).get("model", "gemini-2.5-flash-lite")
    client = genai.Client(api_key=config.GEMINI_API_KEY)
    resp = client.models.generate_content(
        model=model,
        contents=question,
        config=types.GenerateContentConfig(
            system_instruction=SYSTEM_INSTRUCTION,
            # tools 미지정 = google_search 그라운딩 없음 (브라우징 OFF)
            max_output_tokens=1024,
        ),
    )
    return {"content": resp.text or "", "model_returned": model}


ENGINE_CALLERS = {
    "openai": ask_openai,
    "anthropic": ask_anthropic,
    "gemini": ask_gemini,
}


# ── 판정 (haiku) ─────────────────────────────────────────────────────


def judge_answer(brand_facts: str, brand_name: str, answer: str) -> dict:
    from anthropic import Anthropic

    client = Anthropic(api_key=config.ANTHROPIC_API_KEY, timeout=60)
    prompt = f"""아래는 어떤 AI 모델이 웹 검색 없이 "{brand_name}"에 대해 답한 내용이다.
브랜드의 실제 사실과 대조해 모델의 인지 상태를 분류하라.

[브랜드 실제 사실]
{brand_facts}

[모델의 답변]
{answer}

분류 기준:
- known_correct: 이 브랜드를 실제로 알고, 핵심 서술(업종/지역/정체성)이 사실과 일치
- known_incorrect: 이 브랜드를 안다고 답했지만 핵심 서술이 틀렸거나 다른 실체와 혼동
- unknown: 모른다고 답했거나, 이름만 보고 일반론/추측으로 답함

JSON 만 출력: {{"verdict": "...", "reason": "한 문장 근거"}}"""
    resp = client.messages.create(
        model=JUDGE_MODEL,
        max_tokens=2048,  # haiku-5-5 는 thinking 이 기본으로 켜져 256 이면 답 전에 잘린다
        messages=[{"role": "user", "content": prompt}],
    )
    text = "".join(
        block.text for block in resp.content if getattr(block, "type", "") == "text"
    ).strip()
    try:
        start, end = text.index("{"), text.rindex("}") + 1
        data = json.loads(text[start:end])
        verdict = data.get("verdict", "")
        if verdict not in VERDICTS:
            raise ValueError(f"unexpected verdict: {verdict}")
        return {"verdict": verdict, "reason": data.get("reason", ""), "judge_model": JUDGE_MODEL}
    except Exception as exc:  # noqa: BLE001 — 판정 실패는 미판정으로 보존
        return {"verdict": "judge_error", "reason": f"{type(exc).__name__}: {exc}", "judge_model": JUDGE_MODEL}


# ── 메인 ─────────────────────────────────────────────────────────────


def main():
    parser = argparse.ArgumentParser(description="LLMO 브라우징-오프 브랜드 인지 측정")
    parser.add_argument("--brand", required=True, help="brands/<slug>")
    parser.add_argument("--engines", default="openai,anthropic,gemini")
    parser.add_argument("--timeout", type=float, default=90.0)
    parser.add_argument("--no-judge", action="store_true", help="원문 수집만, 분류 생략")
    args = parser.parse_args()

    brand_cfg = load_brand(args.brand)
    brand_name = brand_cfg.get("brand_name") or args.brand
    brand_facts = brand_cfg.get("product_description", "")
    if not brand_facts and not args.no_judge:
        print("⚠️ product_description 이 비어 있어 판정 근거가 약합니다.", file=sys.stderr)

    engines = [e.strip() for e in args.engines.split(",") if e.strip()]
    unknown_engines = [e for e in engines if e not in ENGINE_CALLERS]
    if unknown_engines:
        sys.exit(f"지원하지 않는 엔진: {unknown_engines} (지원: {sorted(ENGINE_CALLERS)})")

    run_ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    records = []
    questions = build_questions(brand_name)
    for engine in engines:
        caller = ENGINE_CALLERS[engine]
        for template_id, question in questions:
            print(f"▶ {engine} / {template_id}: {question}")
            try:
                result = caller(question, args.timeout)
                status = "ok"
                error = None
            except Exception as exc:  # noqa: BLE001 — 엔진 실패는 기록 후 계속
                result = {"content": "", "model_returned": ""}
                status = "failed"
                error = f"{type(exc).__name__}: {exc}"
                print(f"  ⚠️ 실패: {error}")
            record = {
                "engine": engine,
                "template_id": template_id,
                "question": question,
                "response": result["content"],
                "model_returned": result["model_returned"],
                "browsing": "off",
                "status": status,
                "error": error,
            }
            if status == "ok" and not args.no_judge:
                record["judgement"] = judge_answer(
                    brand_facts, brand_name, result["content"]
                )
                print(f"  → {record['judgement']['verdict']}: {record['judgement']['reason']}")
            records.append(record)

    summary = {}
    for engine in engines:
        verdicts = [
            r.get("judgement", {}).get("verdict")
            for r in records
            if r["engine"] == engine and r["status"] == "ok"
        ]
        summary[engine] = {v: verdicts.count(v) for v in VERDICTS if verdicts.count(v)}

    out = {
        "schema_version": SCHEMA_VERSION,
        "kind": "llmo_browsing_off_check",
        "run_id": run_ts,
        "as_of": utc_now(),
        "brand_slug": args.brand,
        "brand_name": brand_name,
        "cadence_note": "LLMO 는 분기 단위 게임 — 분기마다 재측정해 답변 변화를 기록",
        "system_instruction": SYSTEM_INSTRUCTION,
        "records": records,
        "summary": summary,
    }
    out_dir = clinic_data_dir() / args.brand / "results" / "llmo_checks"
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / f"llmo_{run_ts}.json"
    if out_path.exists():
        sys.exit(f"이미 존재하는 스냅샷: {out_path} (덮어쓰지 않음)")
    out_path.write_text(json.dumps(out, ensure_ascii=False, indent=2))
    print(f"\n✅ 저장: {out_path}")
    for engine, counts in summary.items():
        print(f"  {engine}: {counts or '판정 없음'}")


if __name__ == "__main__":
    main()
