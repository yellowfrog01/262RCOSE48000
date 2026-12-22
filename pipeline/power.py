"""사전 검정력 / MDE(최소 검출 가능 효과) 계산기 (W3). 순수 stdlib.

목적: "이번 오딧 설계(질문 k개 × 반복 r회)로 몇 %p 변화까지 잡아낼 수 있는가"를
측정 전에 숫자로 못박는다. MDE 보다 작은 전후 변화는 '개선 증거'로 팔지 않는다
— 과잉 해석 방지가 곧 신뢰의 상품성.

공식 (두 비율 차이, 전후 각 1회 측정, 양측 α=0.05, 검정력 80%, 정규 근사):

  n        = k · r                         (한 시점의 응답 행 수)
  DEFF     = 1 + (m̄ − 1) · ICC            (m̄ = 질문당 평균 반복 ≈ r)
  n_eff    = n / DEFF                      (질문-군집 유효표본; Kish 1965)
  SE(δ)    = sqrt( p0(1−p0)/n_eff + p1(1−p1)/n_eff )  ≈ sqrt( 2·p0(1−p0) / n_eff )
  MDE      = (z_{1−α/2} + z_{power}) · SE ≈ (1.9600 + 0.8416) · sqrt( 2·p0(1−p0) / n_eff )

  * p1 을 모르는 사전 단계에서는 p1≈p0 근사(소효과 기준 표준 관행)를 쓴다.
    p0 가 0 이나 1 에 가까우면 Agresti-Coull 식 p̃=(x+1)/(n+2) 하한 보정으로
    0-분산(=MDE 0) 착시를 막는다.
  * ICC 는 관측 DEFF 에서 역산하는 것을 권장: ICC = (DEFF−1)/(m̄−1).
    (05_aggregate_dashboard.py 가 카드에 병기하는 primary_metric_deff 사용)
  * 근사 한계: 정규 근사이므로 n_eff 가 아주 작으면(≲15) 과소추정 가능 — 표에
    경고를 붙인다. 상세 근거: Kish(1965) 설계효과, 표준 2-proportion power 공식.

CLI:
  python3 power.py --brand ../brands/example_clinic/brand_config.json
  python3 power.py --k 43 --r 2 --p0 0.023 --icc 0.10
"""

from __future__ import annotations

import argparse
import json
import math
import os
from typing import Dict, List, Optional

Z_ALPHA_2SIDED_05 = 1.959964   # z_{0.975}
Z_POWER_80 = 0.841621          # z_{0.80}

# 사전(관측값 없음) 기본 ICC — 초기 고객사 실측 DEFF 1.0~1.66 (r=2 → ICC 0~0.66)의
# 중간값대. 관측 DEFF 가 있으면 항상 그것으로 역산해 덮어쓴다.
DEFAULT_ICC = 0.3


def icc_from_deff(deff: float, m_bar: float) -> Optional[float]:
    """관측 DEFF → ICC 역산. m̄≤1 (반복 없음) 이면 ICC 식별 불가 → None."""
    if m_bar <= 1.0:
        return None
    return max(0.0, min(1.0, (deff - 1.0) / (m_bar - 1.0)))


def mde_proportion(p0: float, k: int, r: int, icc: float,
                   z_alpha: float = Z_ALPHA_2SIDED_05,
                   z_power: float = Z_POWER_80) -> Dict:
    """전후 비교(각 시점 n=k·r)에서 80% 검정력으로 검출 가능한 최소 |Δp| (비율 단위).

    반환: {mde(0..1), mde_pp, n, n_eff, deff, small_sample_warning}
    """
    k = max(0, int(k))
    r = max(1, int(r))
    n = k * r
    if n == 0:
        return {"mde": None, "mde_pp": None, "n": 0, "n_eff": 0.0, "deff": 1.0,
                "small_sample_warning": True}
    deff = 1.0 + (r - 1.0) * max(0.0, min(1.0, icc))
    n_eff = n / deff
    p = min(max(p0, 0.0), 1.0)
    if p <= 0.0 or p >= 1.0:
        # Agresti-Coull 하한 보정 — p0=0 이어도 "무한히 민감"하지 않다.
        x = p * n
        p = (x + 1.0) / (n + 2.0)
    se = math.sqrt(2.0 * p * (1.0 - p) / n_eff)
    mde = (z_alpha + z_power) * se
    return {
        "mde": mde,
        "mde_pp": round(mde * 100, 1),
        "n": n,
        "n_eff": round(n_eff, 1),
        "deff": round(deff, 2),
        "small_sample_warning": n_eff < 15,
    }


# ── 오딧 구성 시점용 MDE 표 (03_run_audit.py 훅) ──────────────────────────
CATEGORY_LABELS = {
    "NEUTRAL": "중립 언급률",
    "BRAND_ONLY": "브랜드 긍정률",
    "COMP_ONLY": "대안 노출률",
    "H2H": "직접 비교 승률",
}

# 사전 p0 기본값 — 실측 요약이 없을 때의 보수적 가정 (p0=0.5 가 MDE 최대).
DEFAULT_P0 = 0.5


def _observed_card_stats(brand_dir: str) -> Dict[str, Dict]:
    """직전 summary.json 이 있으면 카테고리별 관측 p0/DEFF 를 가져온다 (없으면 {})."""
    path = os.path.join(brand_dir, "results", "dashboard", "summary.json")
    out: Dict[str, Dict] = {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            summary = json.load(f)
        for card in summary.get("category_cards", []):
            code = card.get("category_code")
            if not code:
                continue
            out[code] = {
                "p0": (card.get("primary_metric_value") or 0.0) / 100.0,
                "deff": card.get("primary_metric_deff"),
                "clusters": card.get("primary_metric_clusters"),
                "denom": card.get("primary_metric_denom"),
            }
    except Exception:
        pass
    return out


def mde_table_for_audit(prompts: List[Dict], repeat_count: int,
                        brand_dir: Optional[str] = None) -> List[Dict]:
    """카테고리별 (k, r, ICC, p0) → MDE 행. 관측 요약 있으면 관측값 우선."""
    by_cat: Dict[str, set] = {}
    for p in prompts:
        code = (p.get("category_code") or "").strip()
        if code:
            by_cat.setdefault(code, set()).add(p.get("prompt_id"))
    observed = _observed_card_stats(brand_dir) if brand_dir else {}

    rows: List[Dict] = []
    for code in ["NEUTRAL", "BRAND_ONLY", "COMP_ONLY", "H2H"]:
        k = len(by_cat.get(code, set()))
        if k == 0:
            continue
        obs = observed.get(code, {})
        m_bar = float(repeat_count)
        icc = None
        if obs.get("deff") is not None and obs.get("denom") and obs.get("clusters"):
            # 관측 평균 군집 크기 = denom/clusters (r 과 다를 수 있음 — 관측치 우선)
            m_obs = obs["denom"] / max(1, obs["clusters"])
            icc = icc_from_deff(float(obs["deff"]), m_obs)
        if icc is None:
            icc = DEFAULT_ICC if repeat_count > 1 else 0.0
        p0 = obs.get("p0", DEFAULT_P0)
        res = mde_proportion(p0=p0, k=k, r=repeat_count, icc=icc)
        rows.append({
            "category_code": code,
            "label": CATEGORY_LABELS.get(code, code),
            "k": k, "r": repeat_count,
            "icc": round(icc, 3),
            "p0_pct": round(p0 * 100, 1),
            "p0_source": "관측" if code in observed else "가정",
            **res,
        })
    return rows


def print_mde_table(prompts: List[Dict], repeat_count: int,
                    brand_dir: Optional[str] = None) -> None:
    rows = mde_table_for_audit(prompts, repeat_count, brand_dir)
    if not rows:
        return
    print("─ 사전 검정력 / 검출 한계 (MDE · 80% 검정력 · α=0.05 양측 · DEFF 보정) ─")
    for row in rows:
        warn = " ⚠ n_eff 소표본 — 정규근사 낙관적일 수 있음" if row["small_sample_warning"] else ""
        print(f"  {row['label']:<10s} k={row['k']:>3d} r={row['r']} "
              f"ICC={row['icc']:.2f}({row['p0_source']}) p0={row['p0_pct']:.1f}% "
              f"n_eff={row['n_eff']:.1f} → MDE ±{row['mde_pp']:.1f}%p{warn}")
    print("  → MDE 보다 작은 전후 변화는 이 설계로는 우연과 구분 불가 (개선 근거로 쓰지 말 것)")


def main() -> None:
    ap = argparse.ArgumentParser(description="사전 검정력/MDE 계산기 (stdlib)")
    ap.add_argument("--brand", help="brand_config.json 경로 — prompts.csv/요약에서 k·r·ICC·p0 자동")
    ap.add_argument("--k", type=int, help="질문 수")
    ap.add_argument("--r", type=int, default=1, help="반복 수")
    ap.add_argument("--p0", type=float, default=DEFAULT_P0, help="기저율 (0..1)")
    ap.add_argument("--icc", type=float, default=DEFAULT_ICC, help="ICC (0..1)")
    args = ap.parse_args()

    if args.brand:
        import csv as _csv
        brand_dir = os.path.dirname(os.path.abspath(args.brand))
        prompts_path = os.path.join(brand_dir, "prompts.csv")
        with open(prompts_path, "r", encoding="utf-8-sig") as f:
            prompts = list(_csv.DictReader(f))
        repeat = args.r
        cfg_path = os.path.join(brand_dir, "brand_config.json")
        try:
            with open(cfg_path, "r", encoding="utf-8") as f:
                cfg = json.load(f)
            repeat = int((cfg.get("audit_settings") or {}).get("repeat_count") or repeat)
        except Exception:
            pass
        print_mde_table(prompts, repeat, brand_dir)
        return

    if args.k:
        res = mde_proportion(p0=args.p0, k=args.k, r=args.r, icc=args.icc)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return
    ap.print_help()


if __name__ == "__main__":
    main()
