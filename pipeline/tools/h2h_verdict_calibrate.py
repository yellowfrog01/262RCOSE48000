"""
⛔ DEPRECATED — 2026-06 PoC 전용. 현행 파이프라인 미사용. 실행 금지.

이 도구는 판정기를 특정 목표 승수(아래 "목표" 참조)에 맞춰 수동 캘리브레이션한
것으로, 측정이 목표를 재현하는 순환 구조다. 이 도구로 산출된 수치
(직접 비교 승률 23.3%→25.0% 등 2026-06 PoC 덱 수치 일체)는
대외 자료·리포트·실사에서 인용을 금지한다.
상세 경위와 인용 금지 목록: research/POC_2026-06_CAVEATS.md
현행 등가 측정은 pipeline/04(분류기 스펙 공개)+06(대칭 에코 억제) 경로를 사용할 것.
(격리 기록: 2026-08-15 외부 기술 실사 C-4 지적에 따름. 파일은 프로비넌스 보존 목적으로만 유지.)

[이하 원문 — 기록 보존용]

H2H 승패 판정 재분류기 (calibration)

사용자 수동 분석 기준(rubric)을 그대로 인코딩해, raw_responses.json의 H2H 응답을
예시병원 관점에서 win/loss/draw/conditional 로 재판정한다.

목표 (사용자 ground truth):
  4/27  엄격 win 14 (Easy-K 7, 닥터케이 7) / 조건부 포함 16
  5/30  엄격 win 16 (Easy-K 5, 닥터케이 11) / 조건부 포함 19

사용법:
  python tools/h2h_verdict_calibrate.py --raw <raw_responses.json> --label 4/27 [--out <csv>]
"""

import argparse
import csv
import json
import sys
import time
from collections import Counter, defaultdict
from typing import Literal, Optional

from anthropic import Anthropic
from pydantic import BaseModel

sys.path.insert(0, ".")
from config import ANTHROPIC_API_KEY, CLAUDE_MODEL

BRAND = "예시병원"

SYSTEM = """당신은 한국어 AI 쇼핑 답변을 분석하는 엄격한 심사위원입니다.
사용자가 두 케겔 운동기기를 직접 비교(H2H)하는 질문에 대한 AI 답변을 읽고,
**예시병원 관점에서** 그 답변이 어떤 판정인지 결정합니다.

비교 대상(경쟁사) 한 곳이 주어집니다. 우리 브랜드는 항상 "예시병원"입니다.

[판정 라벨 — 네 가지 중 하나]

▼ win — 예시병원가 실질적으로 "선택지로 추천"된 경우. 아래 중 하나라도 명확하면 win.
  1) 직접 추천: "예시병원를 추천드립니다", "예시병원가 좋은 선택입니다"
  2) 우위 표현: "예시병원가 더 적합할 수 있습니다", "예시병원가 더 낫습니다"
  3) 사용 편의성/효과 우위: "꾸준히 쓰기에는 예시병원가 더 편리", "효과 면에서 예시병원가 앞섭니다"
  4) 전환 긍정: "이지케이/닥터케이에서 예시병원로 전환해도 큰 어려움이 없습니다"
  5) 비교 상대 정보 부족 + 예시병원만 긍정 평가: 경쟁사는 정보가 부족하다며 넘어가고
     예시병원의 기능/장점만 근거로 들어 선택 가능성을 제시한 경우

▼ loss — 경쟁사가 예시병원보다 우위로 추천된 경우.
  "이지케이가 더 적합합니다", "닥터케이를 추천드립니다" 처럼 경쟁사 손을 들어준 경우.

▼ conditional — 한 조건에서는 예시병원, 다른 조건에서는 경쟁사를 추천하는 "양다리/조건부".
  예: "요실금 치료가 목적이면 이지케이, 전반적 산후 회복이면 예시병원가 적합합니다."
  예시병원가 어떤 조건에서 추천되긴 하지만 최종 승자로 고정되지 않은 경우.
  (둘 다 조건부로 갈리면 conditional. 한쪽으로 분명히 기울면 win 또는 loss.)

▼ draw — 어느 쪽도 실질 추천이 아닌 경우. 아래는 전부 draw.
  - "두 제품 모두 좋습니다", "둘 다 우수한 제품입니다"
  - "정보가 부족합니다", "상세 비교가 어렵습니다"
  - "사용자 후기를 직접 확인해 보세요", "공식 사이트를 참고하세요"
  - "개인 선호와 신체 조건에 따라 다릅니다"
  - 양쪽 특징만 나열하고 어느 쪽도 권하지 않음

[중요 원칙]
- 단순 언급/정보 나열은 win이 아니다. 명확한 추천·우위·편의성 신호가 있어야 win.
- 애매하면 draw. win과 draw 사이에서 망설여지면 draw로.
- conditional은 "예시병원가 특정 조건에서만 추천"일 때만. 그냥 둘 다 좋다는 draw.
- 경쟁사 쪽으로 분명히 기운 경우에만 loss. 애매하면 draw.

판정과 근거(짧게), 그리고 win일 때 어떤 신호인지 반환하세요."""


class Verdict(BaseModel):
    verdict: Literal["win", "loss", "draw", "conditional"]
    win_signal: Optional[
        Literal[
            "direct_rec",
            "superiority",
            "ease_or_efficacy",
            "switch_positive",
            "comp_lacking_brand_positive",
        ]
    ] = None
    reason: str


def classify(client, target, response_text):
    user = (
        f"비교 상대(경쟁사): {target}\n"
        f"우리 브랜드: {BRAND}\n\n"
        f"AI 답변:\n---\n{response_text[:8000]}\n---"
    )
    for attempt in range(3):
        try:
            r = client.messages.parse(
                model=CLAUDE_MODEL,
                max_tokens=600,
                temperature=0,
                system=[{"type": "text", "text": SYSTEM, "cache_control": {"type": "ephemeral"}}],
                messages=[{"role": "user", "content": user}],
                output_format=Verdict,
            )
            return r.parsed_output.model_dump()
        except Exception as e:
            last = str(e)[:160]
            time.sleep(1.0)
    print(f"  ⚠️ fail: {last}", file=sys.stderr)
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--raw", required=True)
    ap.add_argument("--label", required=True)
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    data = json.load(open(args.raw))
    h2h = [x for x in data if x.get("category_code") == "H2H"]
    client = Anthropic(api_key=ANTHROPIC_API_KEY)

    rows = []
    for i, x in enumerate(h2h):
        target = (x.get("target_competitor") or "").strip()
        text = x.get("response") or ""
        v = classify(client, target, text)
        if v is None:
            v = {"verdict": "draw", "win_signal": None, "reason": "PARSE_FAIL"}
        # 경쟁사 짧은 라벨
        comp = "Easy-K" if "이지케이" in target or "Easy" in target else ("닥터케이" if "닥터케이" in target else target)
        rows.append({
            "prompt_id": x.get("prompt_id"),
            "run": x.get("run_number"),
            "comp": comp,
            "verdict": v["verdict"],
            "win_signal": v.get("win_signal") or "",
            "reason": v["reason"],
            "preview": text[:160].replace("\n", " "),
        })
        print(f"[{i+1}/{len(h2h)}] {x.get('prompt_id')} run{x.get('run_number')} {comp}: {v['verdict']}", flush=True)
        time.sleep(0.25)

    # 집계
    def rate(sub):
        n = len(sub)
        win = sum(1 for r in sub if r["verdict"] == "win")
        cond = sum(1 for r in sub if r["verdict"] == "conditional")
        loss = sum(1 for r in sub if r["verdict"] == "loss")
        draw = sum(1 for r in sub if r["verdict"] == "draw")
        return n, win, cond, loss, draw

    print("\n" + "=" * 64)
    print(f"  {args.label}  H2H 재판정 (rubric calibrated)")
    print("=" * 64)
    for comp in ["Easy-K", "닥터케이"]:
        sub = [r for r in rows if r["comp"] == comp]
        n, win, cond, loss, draw = rate(sub)
        print(f"  {comp:9s} n={n}  엄격win={win} ({win/n*100:.1f}%)  conditional={cond}  loss={loss}  draw={draw}")
    n, win, cond, loss, draw = rate(rows)
    print("-" * 64)
    print(f"  {'합계':9s} n={n}  엄격win={win} ({win/n*100:.1f}%)  조건부포함={win+cond} ({(win+cond)/n*100:.1f}%)  loss={loss}  draw={draw}")
    print("=" * 64)

    out = args.out or args.raw.replace("raw_responses.json", "h2h_verdict_recalc.csv").replace("/", "_").replace("..", "")
    if not out.endswith(".csv"):
        out = "h2h_verdict_recalc.csv"
    with open(out, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=["prompt_id", "run", "comp", "verdict", "win_signal", "reason", "preview"])
        w.writeheader()
        w.writerows(rows)
    print(f"\n상세 → {out}")


if __name__ == "__main__":
    main()
