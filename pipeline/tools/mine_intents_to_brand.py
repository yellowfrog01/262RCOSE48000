"""브랜드 카테고리 → 실검색 수요 intent 마이닝 → brands/<slug>/mined_intents.json (opt-in).

02_generate_prompts.py 는 이 파일이 있으면 실수요 의도를 NEUTRAL 질문 풀에 태운다
(load_mined_intents; 없으면 폴백 → 현 동작 불변). 엔서 "컨텍스트 맵"의 실수요 기반화 대응.

⚠️ web_search + LLM 을 호출하므로 크레딧을 소모한다. dry-run 이 기본이고, 실제 실행은 --yes.

    python3 pipeline/tools/mine_intents_to_brand.py brands/<slug> [--category "..."] [--n 15] --yes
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


def main() -> int:
    ap = argparse.ArgumentParser(description="실검색 수요 intent 마이닝 → mined_intents.json")
    ap.add_argument("brand_dir", help="브랜드 폴더 (brand_config.json 포함)")
    ap.add_argument("--category", default=None, help="카테고리 라벨 (기본: brand_config 의 product_category)")
    ap.add_argument("--n", type=int, default=15, help="목표 intent 수 (기본 15)")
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

    if not a.yes:
        print(f"[dry-run] '{category}' 실검색 마이닝 예정 (web_search + LLM, 크레딧 소모).")
        print(f"          실제 실행: 위 명령에 --yes 추가 → {bdir / 'mined_intents.json'}")
        return 0

    from src.research.landscape.intent_mining import mine_intents  # 지연 import(무 API 정상경로 보호)

    res = mine_intents(category, target_n=a.n)
    out = bdir / "mined_intents.json"
    out.write_text(json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8")
    print(
        f"✓ intent {len(res.get('intents', []))}개 → {out}  "
        f"(원문 {res.get('raw_count')}건 · 비소비자 제외 {len(res.get('dropped_non_consumer', []))} · ${res.get('cost_usd')})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
