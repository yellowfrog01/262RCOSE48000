"""레퍼런스 패널 DiD 기계 — 엔진 드리프트 통제 (W2).

문제: 고객 오딧은 통제군 없는 전후 비교라 "개선 조치 효과"와 "엔진 자체 변동
(모델 업데이트·검색 인덱스 변화)"을 구분할 수 없다 — 적대적 리뷰가 지적한
가장 큰 방법론 공백.

해법(차분의 차분, DiD): 아무 조치도 하지 않는 비고객 레퍼런스 브랜드 패널을
고객과 같은 시점·같은 모델·같은 프롬프트로 재측정한다.
  Δ_panel  = 패널 브랜드들의 지표 변화 평균  (= 엔진 드리프트 추정치)
  Δ_adj    = Δ_brand − Δ_panel               (= 드리프트 차감 후 순효과)
  Var(Δ_adj) = Var(Δ_brand) + Var(Δ_panel)   (보수적: 공분산 0 가정, 합산)

통계 세부:
  * 각 측정의 분산은 질문-군집 유효표본 n_eff = n/DEFF 기준
    (DEFF = 1+(m̄−1)·ICC, one-way ANOVA ICC — src/research/landscape/stats.py:icc_deff
    를 재사용, 05_aggregate_dashboard.py 와 동일한 임포트/폴백 구조).
  * 브랜드 i 드리프트 분산: var_i = p0(1−p0)/n_eff0 + p1(1−p1)/n_eff1
    (p=0 또는 1이면 Agresti-Coull 식 p̃=(x+1)/(n+2) 로 분산 하한 보정 — 0분산 방지).
  * 패널 드리프트 분산(보수적): 브랜드간 경험분산 S²(Δ_i)/B 와
    브랜드내 분산 평균 Σvar_i/B² 중 큰 쪽. (B가 작을 때 어느 한쪽 과소추정 방지)
  * 두 측정에 공통으로 존재하는 prompt_id 교집합만 사용(질문세트 변경 교란 차단).

유효성 게이트 (정직성):
  * 한 윈도우의 t0/t1 측정 모델이 다르면 valid=false (reason=model_mismatch)
    — 모델 교체 델타는 "드리프트"가 아니므로 대시보드 보정에 절대 쓰지 않는다.
    (기록은 남긴다: 모델 교체만으로 지표가 얼마나 흔들리는지의 감도 증거)
  * 지표별 매칭 브랜드 수 < MIN_PANEL_BRANDS(3) 이면 그 지표는 미산출.

사용:
  python3 panel.py                          # pipeline/panel_spec.json → brands/_panel/panel_drift.json
  python3 panel.py --spec my_spec.json --out custom.json
  python3 panel.py --list-panel-brands      # config.PANEL_BRANDS 출력 (스크립트 루프용)
  python3 panel.py --run-05                 # 패널 브랜드 05 재집계 (오프라인, API 0콜)

API 호출 없음 — 전부 로컬 parsed_results.csv 기반.
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import os
import subprocess
import sys
from collections import defaultdict
from datetime import datetime, timezone
from typing import Callable, Dict, List, Optional

PIPELINE_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(PIPELINE_DIR)

if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)
from common.paths import clinic_data_dir  # noqa: E402
DEFAULT_SPEC = os.path.join(PIPELINE_DIR, "panel_spec.json")
DEFAULT_BRANDS_ROOT = str(clinic_data_dir())
DEFAULT_OUT = os.path.join(DEFAULT_BRANDS_ROOT, "_panel", "panel_drift.json")

Z95 = 1.959964
MIN_PANEL_BRANDS = 3

TRUTHY = {"Y", "YES", "TRUE", "1"}


# ── ICC/DEFF — 연구 레이어 원본 재사용 (05_aggregate_dashboard.py 와 동일 구조) ──
def _icc_deff_replica(intent_values: Dict) -> Dict:
    """src/research/landscape/stats.py:icc_deff 복제본 (import 불가 환경 폴백).
    원본 변경 시 여기와 05_aggregate_dashboard.py 의 복제본을 함께 동기화할 것."""
    groups = [v for v in intent_values.values() if v]
    k = len(groups)
    N = sum(len(g) for g in groups)
    if k < 2 or N == 0:
        return {"icc": None, "deff": 1.0, "n_eff": N, "n_clusters": k, "N": N}
    grand = sum(sum(g) for g in groups) / N
    m = N / k
    msb = sum(len(g) * (sum(g) / len(g) - grand) ** 2 for g in groups) / (k - 1)
    msw = sum(sum((x - sum(g) / len(g)) ** 2 for x in g) for g in groups) / max(N - k, 1)
    m0 = (N - sum(len(g) ** 2 for g in groups) / N) / (k - 1)
    var_b = (msb - msw) / m0 if m0 > 0 else 0.0
    icc = var_b / (var_b + msw) if (var_b + msw) > 0 else 0.0
    icc = max(0.0, min(1.0, icc))
    deff = 1 + (m - 1) * icc
    return {"icc": round(icc, 3), "deff": round(deff, 2),
            "n_eff": round(N / deff, 1), "n_clusters": k, "N": N}


try:
    if REPO_ROOT not in sys.path:
        sys.path.insert(0, REPO_ROOT)
    from src.research.landscape.stats import icc_deff  # 연구 레이어 원본
except Exception:
    icc_deff = _icc_deff_replica


# ── 지표 정의 — 05_aggregate_dashboard.py 카드 지표와 1:1 대응 ─────────────
def _yn(v) -> bool:
    return str(v or "").strip().upper() in TRUTHY


def _neutral_rows(rows):
    return [r for r in rows if (r.get("category_code") or "").strip() == "NEUTRAL"]


def _comp_rows(rows):
    return [r for r in rows if (r.get("category_code") or "").strip() == "COMP_ONLY"]


def _h2h_compared_rows(rows):
    return [r for r in rows
            if (r.get("category_code") or "").strip() == "H2H"
            and (r.get("win_loss_draw") or "").strip().lower() in ("win", "loss", "draw")]


def _brandonly_mentioned_rows(rows):
    return [r for r in rows
            if (r.get("category_code") or "").strip() == "BRAND_ONLY" and _yn(r.get("mention_brand"))]


# metric_id → (분모 행 선택, 성공 판정) — 대시보드 category_cards 의 primary 지표와 동일.
METRICS: Dict[str, Dict] = {
    "NEUTRAL_mention": {
        "rows": _neutral_rows,
        "success": lambda r: _yn(r.get("mention_brand")),
        "label": "중립 언급률",
        "category_code": "NEUTRAL",
    },
    "COMP_ONLY_exposure": {
        "rows": _comp_rows,
        "success": lambda r: (r.get("surfacing_outcome") or "") in ("surfaced", "co_mentioned"),
        "label": "경쟁사 대안 노출률(단독+공동)",
        "category_code": "COMP_ONLY",
    },
    "H2H_win": {
        "rows": _h2h_compared_rows,
        "success": lambda r: (r.get("win_loss_draw") or "").strip().lower() == "win",
        "label": "직접 비교 승률",
        "category_code": "H2H",
    },
    "BRAND_ONLY_positive": {
        "rows": _brandonly_mentioned_rows,
        "success": lambda r: (r.get("sentiment_to_brand") or "") == "positive",
        "label": "브랜드 질문 긍정률",
        "category_code": "BRAND_ONLY",
    },
}


# ── 측정 로드 ──────────────────────────────────────────────────────────────
def load_parsed(path: str) -> List[Dict]:
    with open(path, "r", encoding="utf-8-sig") as f:
        return list(csv.DictReader(f))


def measurement_paths(brands_root: str, m: Dict) -> str:
    if m.get("parsed_path"):
        p = m["parsed_path"]
        return p if os.path.isabs(p) else os.path.join(REPO_ROOT, p)
    return os.path.join(brands_root, m["slug"], "results", "parsed_results.csv")


def detect_model(rows: List[Dict], brands_root: str, slug: str) -> str:
    """측정에 쓰인 모델 — parsed 행(model_returned 우선) → audit_metadata.json 폴백."""
    counts: Dict[str, int] = defaultdict(int)
    for r in rows:
        mdl = (r.get("model_returned") or r.get("model_requested") or "").strip()
        if mdl:
            counts[mdl] += 1
    if counts:
        return max(counts, key=lambda k: counts[k])
    meta_path = os.path.join(brands_root, slug, "results", "audit_metadata.json")
    try:
        with open(meta_path, "r", encoding="utf-8") as f:
            return (json.load(f).get("model") or "").strip() or "unknown"
    except Exception:
        return "unknown"


# ── 통계 코어 ──────────────────────────────────────────────────────────────
def _rate_with_neff(rows: List[Dict], success: Callable[[Dict], bool]) -> Optional[Dict]:
    """행 목록 → {p, n, n_eff, k(질문수)}. prompt_id 군집으로 DEFF 산출."""
    if not rows:
        return None
    clusters: Dict[str, List[float]] = defaultdict(list)
    hits = 0
    for r in rows:
        key = (r.get("prompt_id") or "").strip() or "UNSPEC"
        ok = 1.0 if success(r) else 0.0
        clusters[key].append(ok)
        hits += int(ok)
    n = len(rows)
    d = icc_deff(dict(clusters))
    n_eff = d.get("n_eff") or n
    return {"p": hits / n, "n": n, "n_eff": float(n_eff), "k": len(clusters),
            "icc": d.get("icc"), "deff": d.get("deff", 1.0)}


def _var_of_rate(p: float, n: int, n_eff: float) -> float:
    """비율 분산 (n_eff 기준). p∈{0,1}이면 Agresti-Coull p̃=(x+1)/(n+2)로 하한 보정."""
    if n_eff <= 0:
        return 0.0
    if p <= 0.0 or p >= 1.0:
        x = p * n
        p = (x + 1.0) / (n + 2.0)
    return p * (1.0 - p) / n_eff


def brand_drift(rows0: List[Dict], rows1: List[Dict], metric: Dict) -> Optional[Dict]:
    """한 패널 브랜드의 t0→t1 드리프트. 두 측정 공통 prompt_id 교집합만 사용."""
    sel0 = metric["rows"](rows0)
    sel1 = metric["rows"](rows1)
    pids0 = {(r.get("prompt_id") or "").strip() for r in sel0}
    pids1 = {(r.get("prompt_id") or "").strip() for r in sel1}
    matched = pids0 & pids1
    if not matched:
        return None
    m0 = _rate_with_neff([r for r in sel0 if (r.get("prompt_id") or "").strip() in matched],
                         metric["success"])
    m1 = _rate_with_neff([r for r in sel1 if (r.get("prompt_id") or "").strip() in matched],
                         metric["success"])
    if not m0 or not m1:
        return None
    var = _var_of_rate(m0["p"], m0["n"], m0["n_eff"]) + _var_of_rate(m1["p"], m1["n"], m1["n_eff"])
    return {
        "matched_prompts": len(matched),
        "p0": round(m0["p"] * 100, 2), "n0": m0["n"], "n_eff0": round(m0["n_eff"], 1),
        "p1": round(m1["p"] * 100, 2), "n1": m1["n"], "n_eff1": round(m1["n_eff"], 1),
        "delta_pp": round((m1["p"] - m0["p"]) * 100, 2),
        "var_pp2": var * 10000,  # (pp 단위 분산)
    }


def aggregate_panel(per_brand: List[Dict]) -> Dict:
    """패널 드리프트 = 브랜드 델타 등가중 평균. SE 는 브랜드간/브랜드내 중 보수적으로."""
    B = len(per_brand)
    deltas = [b["delta_pp"] for b in per_brand]
    mean_d = sum(deltas) / B
    var_within = sum(b["var_pp2"] for b in per_brand) / (B * B)
    if B > 1:
        s2 = sum((d - mean_d) ** 2 for d in deltas) / (B - 1)
        var_between = s2 / B
    else:
        var_between = var_within
    var_panel = max(var_within, var_between)
    se = math.sqrt(var_panel)
    return {
        "n_brands": B,
        "delta_pp": round(mean_d, 2),
        "se_pp": round(se, 2),
        "var_pp2": round(var_panel, 4),
        "ci_low_pp": round(mean_d - Z95 * se, 2),
        "ci_high_pp": round(mean_d + Z95 * se, 2),
        "var_source": "max(between-brand, within-brand)",
    }


def panel_adjusted_delta(delta_brand_pp: float, var_brand_pp2: float,
                         panel_metric: Dict) -> Dict:
    """Δ_adj = Δ_brand − Δ_panel, Var = Var(Δ_brand)+Var(Δ_panel) (보수적 합산).

    dashboard/lib/report/panel.ts:computePanelAdjustedDelta 와 동일 수식 — 변경 시 동기화.
    """
    adj = delta_brand_pp - panel_metric["delta_pp"]
    var = var_brand_pp2 + panel_metric["var_pp2"]
    se = math.sqrt(max(0.0, var))
    return {
        "adjusted_delta_pp": round(adj, 2),
        "se_pp": round(se, 2),
        "ci_low_pp": round(adj - Z95 * se, 2),
        "ci_high_pp": round(adj + Z95 * se, 2),
    }


# ── 스펙 → 드리프트 파일 빌드 ─────────────────────────────────────────────
def build(spec_path: str, brands_root: str, out_path: str) -> Dict:
    with open(spec_path, "r", encoding="utf-8") as f:
        spec = json.load(f)

    try:
        import config as _cfg
        protocol_version = getattr(_cfg, "PROTOCOL_VERSION", "2.1.0")
    except Exception:
        protocol_version = "2.1.0"

    windows_out = []
    for win in spec.get("windows", []):
        members_out = []
        metric_ids = win.get("metrics") or spec.get("metrics") or list(METRICS)
        per_metric_brands: Dict[str, List[Dict]] = defaultdict(list)
        models0: Dict[str, int] = defaultdict(int)
        models1: Dict[str, int] = defaultdict(int)

        for mem in win.get("members", []):
            t0, t1 = mem["t0"], mem["t1"]
            p0_path = measurement_paths(brands_root, t0)
            p1_path = measurement_paths(brands_root, t1)
            try:
                rows0 = load_parsed(p0_path)
                rows1 = load_parsed(p1_path)
            except FileNotFoundError as e:
                members_out.append({"brand": mem.get("brand", t0.get("slug", "?")),
                                    "status": "missing_data", "error": str(e)})
                continue
            model0 = detect_model(rows0, brands_root, t0["slug"])
            model1 = detect_model(rows1, brands_root, t1["slug"])
            models0[model0] += 1
            models1[model1] += 1
            entry: Dict = {
                "brand": mem.get("brand", t0["slug"]),
                "slug_t0": t0["slug"], "slug_t1": t1["slug"],
                "model_t0": model0, "model_t1": model1,
                "status": "ok" if model0 == model1 else "model_mismatch",
                "metrics": {},
            }
            for mid in metric_ids:
                metric = METRICS.get(mid)
                if not metric:
                    continue
                d = brand_drift(rows0, rows1, metric)
                if d:
                    entry["metrics"][mid] = d
                    if model0 == model1:
                        per_metric_brands[mid].append(d)
            members_out.append(entry)

        # 윈도우 유효성 — 같은 모델로 잰 t0/t1 쌍이 지표별 MIN_PANEL_BRANDS 이상일 때만.
        dominant0 = max(models0, key=lambda k: models0[k]) if models0 else "unknown"
        dominant1 = max(models1, key=lambda k: models1[k]) if models1 else "unknown"
        same_model = dominant0 == dominant1
        metrics_out = {}
        for mid, brands_list in per_metric_brands.items():
            if len(brands_list) >= MIN_PANEL_BRANDS:
                agg = aggregate_panel(brands_list)
                agg["label"] = METRICS[mid]["label"]
                agg["category_code"] = METRICS[mid]["category_code"]
                metrics_out[mid] = agg

        valid = same_model and bool(metrics_out)
        reason = None
        if not same_model:
            reason = "model_mismatch"
        elif not metrics_out:
            reason = "insufficient_matched_brands"

        # 참고용: model_mismatch 멤버들의 교차모델 델타 요약 (보정에 쓰면 안 됨 — 감도 증거)
        sensitivity = {}
        if not same_model:
            for mid in metric_ids:
                ds = [m["metrics"][mid]["delta_pp"] for m in members_out
                      if m.get("metrics", {}).get(mid)]
                if len(ds) >= MIN_PANEL_BRANDS:
                    sensitivity[mid] = {
                        "n_brands": len(ds),
                        "mean_delta_pp": round(sum(ds) / len(ds), 2),
                        "min_delta_pp": round(min(ds), 2),
                        "max_delta_pp": round(max(ds), 2),
                        "note": f"{dominant0} → {dominant1} 모델 교체 전후 차이 — 드리프트 보정용 아님",
                    }

        windows_out.append({
            "window_id": win.get("window_id", f"{win.get('t0_date','?')}__{win.get('t1_date','?')}"),
            "t0_date": win.get("t0_date"),
            "t1_date": win.get("t1_date"),
            "model_t0": dominant0,
            "model_t1": dominant1,
            "valid": valid,
            "invalid_reason": reason,
            "metrics": metrics_out,           # valid 윈도우에서만 채워짐 (동일 모델 쌍 기준)
            "cross_model_sensitivity": sensitivity or None,
            "members": members_out,
        })

    out = {
        "schema_version": "1.0",
        "protocol_version": protocol_version,
        "panel_name": spec.get("panel_name", "reference-panel"),
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "spec_path": os.path.relpath(spec_path, REPO_ROOT),
        "min_panel_brands": MIN_PANEL_BRANDS,
        "windows": windows_out,
    }
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)
    return out


# ── 패널 브랜드 05 재집계 (오프라인) ───────────────────────────────────────
def run_05_for_panel(brands_root: str) -> None:
    try:
        import config as _cfg
        slugs = list(getattr(_cfg, "PANEL_BRANDS", []))
    except Exception:
        slugs = []
    if not slugs:
        print("config.PANEL_BRANDS 가 비어 있습니다.")
        return
    for slug in slugs:
        cfg_path = os.path.join(brands_root, slug, "brand_config.json")
        if not os.path.exists(cfg_path):
            print(f"  skip {slug}: brand_config.json 없음")
            continue
        r = subprocess.run(
            [sys.executable, os.path.join(PIPELINE_DIR, "05_aggregate_dashboard.py"),
             "--brand", cfg_path],
            capture_output=True, text=True,
        )
        tag = "OK" if r.returncode == 0 else f"ERR({r.returncode})"
        print(f"  {tag} {slug}: {(r.stdout or r.stderr).strip().splitlines()[-1] if (r.stdout or r.stderr).strip() else ''}")


def main() -> None:
    ap = argparse.ArgumentParser(description="레퍼런스 패널 DiD — 엔진 드리프트 산출 (API 0콜)")
    ap.add_argument("--spec", default=DEFAULT_SPEC, help="panel_spec.json 경로")
    ap.add_argument("--brands-root", default=DEFAULT_BRANDS_ROOT)
    ap.add_argument("--out", default=DEFAULT_OUT, help="panel_drift.json 출력 경로")
    ap.add_argument("--list-panel-brands", action="store_true",
                    help="config.PANEL_BRANDS 를 한 줄씩 출력")
    ap.add_argument("--run-05", action="store_true",
                    help="패널 브랜드 전체 05 재집계 (오프라인)")
    args = ap.parse_args()

    if args.list_panel_brands:
        try:
            import config as _cfg
            for s in getattr(_cfg, "PANEL_BRANDS", []):
                print(s)
        except Exception:
            pass
        return

    if args.run_05:
        run_05_for_panel(args.brands_root)
        return

    if not os.path.exists(args.spec):
        print(f"스펙 파일이 없습니다: {args.spec}\n→ pipeline/PANEL_README.md 의 활성화 절차 참고")
        return
    out = build(args.spec, args.brands_root, args.out)
    print(f"패널 드리프트 산출 완료 → {args.out}")
    for w in out["windows"]:
        head = f"  [{w['window_id']}] {w['t0_date']} → {w['t1_date']}"
        if w["valid"]:
            print(f"{head} · VALID (model={w['model_t1']})")
            for mid, m in w["metrics"].items():
                print(f"    {m['label']}: Δ_panel={m['delta_pp']:+.2f}pp "
                      f"(95% CI [{m['ci_low_pp']:+.2f}, {m['ci_high_pp']:+.2f}], B={m['n_brands']})")
        else:
            print(f"{head} · INVALID ({w['invalid_reason']}: {w['model_t0']} → {w['model_t1']})")
            for mid, s in (w.get("cross_model_sensitivity") or {}).items():
                print(f"    (감도 참고) {METRICS[mid]['label']}: 평균 {s['mean_delta_pp']:+.2f}pp "
                      f"[{s['min_delta_pp']:+.2f}, {s['max_delta_pp']:+.2f}] — 보정용 아님")


if __name__ == "__main__":
    main()
