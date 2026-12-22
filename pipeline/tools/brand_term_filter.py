"""브랜드 용어 LLM 검증 — parsed 브랜드 필드에서 일반명사를 걷어내는 최종 방어선.

04의 파서 프롬프트(1차)와 재스캔 가드(2차)로도, LLM 파서가 여러 응답에서
일관되게 브랜드로 뱉는 용어('마일리지 특약', '블랙박스', '자기부담금')는 남는다.
행 단위 규칙으로는 구분이 불가능하므로, run에 등장한 **비등록 브랜드 후보의
union**을 Claude Haiku 소수 콜로 브랜드/일반명사 판정하고 목록 필드에서 제거한다.

- 등록 자사/경쟁사(이름·키워드)는 LLM에 묻지 않고 항상 보호.
- 판정은 results/brand_term_verdicts.json 에 캐시 — 재파싱/재적용 시 신규 용어만 과금.
- LLM 실패 시 fail-open: 아무것도 제거하지 않는다(불확실할 때 데이터 보존).

04 후처리에서 호출되며, 기존 parsed CSV에 소급 적용하는 CLI도 제공한다:
  python pipeline/tools/brand_term_filter.py --brand brands/<slug>/brand_config.json \
      --parsed <parsed_results_all.csv> [--parsed ...]
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import re
import sys
import tempfile
from typing import Any, Dict, List, Optional, Sequence

_TOOLS_DIR = os.path.dirname(os.path.abspath(__file__))
_REPO_ROOT = os.path.dirname(os.path.dirname(_TOOLS_DIR))
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from pipeline.tools.brand_normalize import norm_key, split_brand_list

VERDICT_FILENAME = "brand_term_verdicts.json"
LIST_FIELDS = (
    "top_exposed_brands",
    "recommended_brands",
    "all_mentioned_brands",
    "brands_in_response",
)
CHUNK_SIZE = 80
MAX_LLM_CHUNKS = 8  # 폭주 방지 — run당 후보 수백 개면 이미 상류가 고장난 것

_SYSTEM = """너는 한국어 소비재/서비스 텍스트에서 추출된 용어가 '브랜드'인지 판정하는 전문가다.

판정 기준: 그 이름만으로 **판매 주체(특정 회사·브랜드·제품라인)** 를 특정할 수 있으면 brand.
여러 회사가 공통으로 쓰는 명칭이면 brand 가 아니다(generic).

generic 의 예 (모두 brand 아님):
- 상품/서비스 유형: 실손보험, 자동차보험, 렌탈, 구독
- 세대/등급/플랜 표기: 4세대 실손, 프리미엄형, 스탠다드 플랜
- 특약/옵션/기능/제도: 마일리지 특약, 블랙박스 할인, 긴급출동, 자기부담금, 무이자 할부
- 속성/지표/가격 용어: 보험료, 연간 주행거리, 가성비, 배터리 용량
- 기관/제도 일반명: 금융감독원 같은 규제기관명은 brand 가 아니라 institution 이지만 여기선 generic 으로 판정

brand 의 예: 가상화재, 캐롯손해보험, 가상카, 다이소, 아이폰(제품라인), Klairs.
확신이 없으면 brand 로 판정한다(과잉 삭제 방지 — 삭제는 돌이키기 어렵다).

입력 용어 각각에 대해 {"term": <입력 그대로>, "is_brand": true|false} 를 판정해
{"verdicts": [...]} JSON 만 출력한다."""


def _atomic_write_json(path: str, payload: Any) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{os.path.basename(path)}.", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=1, sort_keys=True)
            handle.write("\n")
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def protected_keys(brand: Dict[str, Any]) -> set:
    """등록 자사/경쟁사 명칭·키워드 — LLM 판정 없이 항상 브랜드로 보호."""
    terms: List[str] = [
        str(brand.get("brand_name") or ""),
        str(brand.get("brand_name_en") or ""),
        *[str(k) for k in (brand.get("brand_keywords") or [])],
    ]
    for comp in brand.get("competitors") or []:
        if not isinstance(comp, dict):
            continue
        terms.append(str(comp.get("name") or ""))
        terms.extend(str(k) for k in (comp.get("keywords") or []))
    return {norm_key(t) for t in terms if norm_key(t)}


def collect_candidates(rows: Sequence[Dict[str, Any]], protected: set) -> List[str]:
    """목록 필드 + top1_brand 에 등장한 비보호 용어의 등장순 union."""
    seen: Dict[str, str] = {}
    for row in rows:
        names: List[str] = []
        for field in LIST_FIELDS:
            names.extend(split_brand_list(str(row.get(field) or "")))
        top1 = str(row.get("top1_brand") or "").strip()
        if top1:
            names.append(top1)
        for name in names:
            key = norm_key(name)
            if not key or key in protected or key in seen:
                continue
            seen[key] = name
    return list(seen.values())


def load_verdicts(results_dir: str) -> Dict[str, bool]:
    try:
        payload = json.loads(
            open(os.path.join(results_dir, VERDICT_FILENAME), encoding="utf-8").read()
        )
        verdicts = payload.get("verdicts") if isinstance(payload, dict) else None
        if isinstance(verdicts, dict):
            return {str(k): bool(v) for k, v in verdicts.items()}
    except (OSError, json.JSONDecodeError, ValueError):
        pass
    return {}


def save_verdicts(results_dir: str, verdicts: Dict[str, bool]) -> None:
    _atomic_write_json(
        os.path.join(results_dir, VERDICT_FILENAME),
        {"schema": "brand-term-verdicts-v1", "verdicts": verdicts},
    )


def _extract_json(text: str) -> Optional[Dict[str, Any]]:
    match = re.search(r"\{.*\}", text, re.DOTALL)
    if not match:
        return None
    try:
        parsed = json.loads(match.group(0))
        return parsed if isinstance(parsed, dict) else None
    except json.JSONDecodeError:
        return None


def classify_terms(
    client: Any,
    model: str,
    terms: Sequence[str],
    product_category: str,
    usage: Optional[Dict[str, int]] = None,
) -> Dict[str, bool]:
    """용어 → is_brand 판정. 실패 청크는 결과에서 제외(fail-open)."""
    out: Dict[str, bool] = {}
    chunks = [list(terms[i : i + CHUNK_SIZE]) for i in range(0, len(terms), CHUNK_SIZE)]
    for chunk in chunks[:MAX_LLM_CHUNKS]:
        user = (
            f"제품/서비스 카테고리: {product_category or '(미상)'}\n"
            "이 카테고리의 AI 응답에서 추출된 용어들이다. 각각 브랜드인지 판정하라.\n"
            + "\n".join(f"- {t}" for t in chunk)
        )
        try:
            res = client.messages.create(
                model=model,
                max_tokens=8000,  # 80개 판정 JSON + haiku-5-5 기본 thinking 이 2048 을 넘을 수 있다
                system=_SYSTEM,
                messages=[{"role": "user", "content": user}],
            )
            if usage is not None and getattr(res, "usage", None):
                usage["input_tokens"] = usage.get("input_tokens", 0) + int(res.usage.input_tokens or 0)
                usage["output_tokens"] = usage.get("output_tokens", 0) + int(res.usage.output_tokens or 0)
            text = "".join(
                block.text for block in res.content if getattr(block, "type", "") == "text"
            )
            payload = _extract_json(text)
            for item in (payload or {}).get("verdicts", []):
                if not isinstance(item, dict):
                    continue
                key = norm_key(str(item.get("term") or ""))
                if key:
                    out[key] = bool(item.get("is_brand"))
        except Exception as exc:  # noqa: BLE001 — 검증 실패는 데이터 보존으로 폴백
            print(f"  [brand-term-filter] LLM 판정 실패(청크 {len(chunk)}개 보존): {str(exc)[:120]}")
    return out


def scrub_rows(
    rows: Sequence[Dict[str, Any]],
    verdicts: Dict[str, bool],
    protected: set,
) -> Dict[str, int]:
    """판정 generic(False) 확정 용어만 제거. 미판정 용어는 보존."""
    removed = 0
    top1_cleared = 0

    def keep(name: str) -> bool:
        key = norm_key(name)
        if not key or key in protected:
            return True
        return verdicts.get(key, True)

    for row in rows:
        for field in LIST_FIELDS:
            names = split_brand_list(str(row.get(field) or ""))
            kept = [n for n in names if keep(n)]
            if len(kept) != len(names):
                removed += len(names) - len(kept)
                row[field] = "; ".join(kept)
        top1 = str(row.get("top1_brand") or "").strip()
        if top1 and not keep(top1):
            row["top1_brand"] = ""
            top1_cleared += 1
    return {"removed_entries": removed, "top1_cleared": top1_cleared}


def apply_brand_term_filter(
    rows: Sequence[Dict[str, Any]],
    brand: Dict[str, Any],
    results_dir: str,
    client: Any,
    model: str,
) -> Dict[str, Any]:
    """04 후처리 진입점 — 후보 수집 → (캐시 밖) LLM 판정 → scrub → 캐시 저장."""
    protected = protected_keys(brand)
    candidates = collect_candidates(rows, protected)
    verdicts = load_verdicts(results_dir)
    pending = [name for name in candidates if norm_key(name) not in verdicts]
    usage: Dict[str, int] = {}
    if pending and client is not None:
        verdicts.update(
            classify_terms(
                client, model, pending, str(brand.get("product_category") or ""), usage
            )
        )
        save_verdicts(results_dir, verdicts)
    stats = scrub_rows(rows, verdicts, protected)
    generic_terms = sorted(
        {name for name in candidates if verdicts.get(norm_key(name)) is False}
    )
    return {
        "candidates": len(candidates),
        "judged_new": len(pending),
        "generic_terms": generic_terms,
        "usage": usage,
        **stats,
    }


# ── CLI — 기존 parsed CSV 소급 적용 ─────────────────────────────────────


def _load_brand(path: str) -> Dict[str, Any]:
    sys.path.insert(0, os.path.join(_REPO_ROOT, "pipeline"))
    from _brandcfg import load_brand_config

    return load_brand_config(path)


def main() -> int:
    parser = argparse.ArgumentParser(description="parsed CSV 브랜드 용어 LLM 검증·정화")
    parser.add_argument("--brand", required=True, help="brand_config.json 경로")
    parser.add_argument(
        "--parsed", action="append", required=True, help="정화할 parsed CSV (반복 지정 가능)"
    )
    args = parser.parse_args()

    brand = _load_brand(args.brand)
    brand_dir = os.path.dirname(os.path.abspath(args.brand))
    results_dir = os.path.join(brand_dir, "results")

    import config  # pipeline/config.py (sys.path 는 _load_brand 에서 주입됨)
    from anthropic import Anthropic

    client = Anthropic(api_key=config.ANTHROPIC_API_KEY)
    model = getattr(config, "PARSER_CLAUDE_MODEL", "claude-haiku-5-5")

    for csv_path in args.parsed:
        with open(csv_path, newline="", encoding="utf-8-sig") as handle:
            reader = csv.DictReader(handle)
            fields = list(reader.fieldnames or [])
            rows = list(reader)
        summary = apply_brand_term_filter(rows, brand, results_dir, client, model)
        fd, tmp = tempfile.mkstemp(
            prefix=f".{os.path.basename(csv_path)}.", dir=os.path.dirname(csv_path)
        )
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=fields, extrasaction="ignore")
            writer.writeheader()
            writer.writerows(rows)
        os.replace(tmp, csv_path)
        print(
            f"{csv_path}: 후보 {summary['candidates']} (신규판정 {summary['judged_new']}) → "
            f"제거 {summary['removed_entries']}건, top1 정리 {summary['top1_cleared']}건"
        )
        if summary["generic_terms"]:
            print("  generic:", ", ".join(summary["generic_terms"][:30]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
