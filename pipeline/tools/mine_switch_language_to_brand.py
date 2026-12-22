"""브랜드 카테고리 → 실제 경쟁 비교·전환 언어 마이닝 → brands/<slug>/switch_language.json (opt-in).

02_generate_prompts.py 는 이 파일이 있으면 실제 전환 트리거(가격·소음·효과·편의 등)를
COMP_ONLY·H2H 질문 생성에 접지한다(load_switch_intents/switch_hint_block; 없으면 폴백 →
정적 few-shot 그대로, 현 동작 불변). 정적 비교 템플릿을 실전환 문장으로 대체하는 대응(#5).

⚠️ web_search + LLM 을 호출하므로 크레딧을 소모한다. dry-run 이 기본이고, 실제 실행은 --yes.

    python3 pipeline/tools/mine_switch_language_to_brand.py brands/<slug> [--category "..."] [--n 15] --yes
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[2]  # aao-gn/
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))


def _load_brand_cfg(cfg_path: Path) -> dict:
    """brand_config 정본 로더(pipeline/_brandcfg.load_brand_config) — 읽기 전용.

    Supabase env 가 있으면 DB 정본(product_category·competitors 등)을 병합하고, 없으면 파일 그대로.
    이 도구는 brand_config.json 에 쓰지 않는다(산출은 별도 json) — 병합값이 캐시로 역류할 일 없음.
    """
    pdir = str(_ROOT / "pipeline")
    if pdir not in sys.path:
        sys.path.append(pdir)
    from _brandcfg import load_brand_config

    return load_brand_config(str(cfg_path))


def _competitor_names(cfg: dict) -> list[str]:
    out = []
    for c in cfg.get("competitors", []) or []:
        if isinstance(c, dict) and c.get("name"):
            out.append(str(c["name"]).strip())
        elif isinstance(c, str) and c.strip():
            out.append(c.strip())
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="경쟁 비교·전환 언어 마이닝 → switch_language.json")
    ap.add_argument("brand_dir", help="브랜드 폴더 (brand_config.json 포함)")
    ap.add_argument("--category", default=None, help="카테고리 라벨 (기본: brand_config 의 product_category)")
    ap.add_argument("--n", type=int, default=15, help="목표 전환-트리거 수 (기본 15)")
    ap.add_argument("--yes", action="store_true", help="실제 실행(크레딧 소모). 없으면 dry-run.")
    a = ap.parse_args()

    bdir = Path(a.brand_dir)
    cfg_path = bdir / "brand_config.json"
    if not cfg_path.exists():
        print(f"✗ brand_config.json 없음: {cfg_path}")
        return 1
    cfg = _load_brand_cfg(cfg_path)
    category = a.category or cfg.get("product_category") or cfg.get("category") or cfg.get("brand_name")
    if not category:
        print("✗ 카테고리를 알 수 없음. --category 로 지정하세요.")
        return 1

    # 비교·전환 프레이밍: 실제 소비자가 이 카테고리에서 제품을 갈아타거나 대안을 찾는 이유.
    switch_label = f"{category} 경쟁 제품 비교·대안·전환 이유(갈아탄 이유, 장단점 비교)"

    if not a.yes:
        comps = _competitor_names(cfg)
        print(f"[dry-run] '{switch_label}' 실검색 마이닝 예정 (web_search + LLM, 크레딧 소모).")
        if comps:
            print(f"          경쟁사 참고: {', '.join(comps)}")
        print(f"          실제 실행: 위 명령에 --yes 추가 → {bdir / 'switch_language.json'}")
        return 0

    from src.research.landscape.intent_mining import mine_intents  # 지연 import(무 API 정상경로 보호)

    res = mine_intents(switch_label, target_n=a.n)
    out = bdir / "switch_language.json"
    out.write_text(json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8")
    print(
        f"✓ 전환 트리거 {len(res.get('intents', []))}개 → {out}  "
        f"(원문 {res.get('raw_count')}건 · 비소비자 제외 {len(res.get('dropped_non_consumer', []))} · ${res.get('cost_usd')})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
