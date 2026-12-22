
"""
GEO 대시보드 집계 스크립트 (초보자 친화형)

핵심 원칙:
- 전체 언급률보다 카테고리별 핵심 지표를 먼저 보여줌
- NEUTRAL: 언급률
- BRAND_ONLY: 긍정/중립/부정 비율
- COMP_ONLY: 대안 소환율 및 평균 추천 순위
- H2H: 승/무/패 비율

입력:
  - brands/<brand>/results/parsed_results.csv

출력:
  - brands/<brand>/results/dashboard/category_cards.csv
  - brands/<brand>/results/dashboard/by_prompt_type.csv
  - brands/<brand>/results/dashboard/h2h_by_competitor.csv
  - brands/<brand>/results/dashboard/comp_only_by_competitor.csv
  - brands/<brand>/results/dashboard/by_prompt.csv
  - brands/<brand>/results/dashboard/summary.json
"""

import argparse
import csv
import hashlib
import json
import os
import sys
from collections import Counter, defaultdict
from statistics import mean
from typing import Dict, List, Optional

_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)
from pipeline.tools.brand_normalize import canonicalize_brand_list
from pipeline.tools.call_trace import (
    FINAL_CITATION_STAGES,
    build_citations_by_call,
    build_fanout_by_call,
    latest_call_records,
)
from pipeline.tools.diagnostic_bottlenecks import build_bottleneck_portfolio
from pipeline.tools.stability_metrics import build_stability_outputs


TRUTHY = {"Y", "YES", "TRUE", "1", 1, True}
FALSY = {"N", "NO", "FALSE", "0", 0, False}
INT_FIELDS = {"run_number", "our_brand_rank", "target_competitor_rank"}
DASHBOARD_MANIFEST_NAME = "dashboard_manifest.json"
PROMPT_ANALYSIS_FIELDS = {
    "intent_id", "intent_source", "source_volume", "is_longtail", "lang",
}

CATEGORY_LABELS = {
    "NEUTRAL": "중립",
    "BRAND_ONLY": "브랜드 지명",
    "COMP_ONLY": "경쟁사 대안",
    "H2H": "직접 비교",
}


try:
    from _brandcfg import load_brand_config
except ImportError:
    def load_brand_config(config_path: str) -> Dict:
        with open(config_path, "r", encoding="utf-8") as f:
            return json.load(f)


# ── 질문-군집 보정 (ICC/DEFF/n_eff) ──────────────────────────────────────
# 대시보드 Wilson CI 의 분모 n 은 prompt×repeat 행인데, 같은 질문(프롬프트)의 반복
# 응답끼리는 상관되므로 iid 가정이 깨진다(연구 레이어가 iid 를 폐기한 것과 동일 논리).
# 연구 레이어(src/research/landscape/stats.py:icc_deff)와 같은 ANOVA 추정으로
# DEFF = 1 + (m̄−1)·ICC 를 구해 n_eff = n/DEFF 를 카드에 병기한다.
# 가능하면 원본 추정기를 그대로 import 하고, (pydantic 등 연구 의존성이 없는 환경이면)
# 아래 동일 구현 복제본으로 폴백한다.
def _icc_deff_replica(intent_values: Dict) -> Dict:
    """src/research/landscape/stats.py:icc_deff 의 복제본 (import 불가 환경 폴백).

    one-way random-effects ANOVA 로 이진 결과의 ICC 를 추정하고
    DEFF = 1 + (m̄−1)·ICC, n_eff = N/DEFF 를 반환. 원본 변경 시 여기도 동기화할 것.
    """
    groups = [v for v in intent_values.values() if v]
    k = len(groups)
    N = sum(len(g) for g in groups)
    if k < 2 or N == 0:
        return {"icc": None, "deff": 1.0, "n_eff": N, "n_clusters": k, "N": N}
    grand = sum(sum(g) for g in groups) / N
    m = N / k  # 평균 클러스터 크기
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
    import sys as _sys
    _repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if _repo_root not in _sys.path:
        _sys.path.insert(0, _repo_root)
    from src.research.landscape.stats import icc_deff  # 연구 레이어 원본 재사용
except Exception:
    icc_deff = _icc_deff_replica


def cluster_ci_meta(items: List[Dict], success_fn, prefix: str) -> Dict:
    """항목 목록을 prompt_id(질문) 군집으로 묶어 DEFF·n_eff 를 산출.

    반환 키: {prefix}_clusters(k), {prefix}_deff, {prefix}_n_eff.
    repeat=1(질문당 1행)이면 군집이 전부 싱글턴 → DEFF=1, n_eff=n
    (기존 브랜드 데이터는 시각 변화 없음 — 보정 기계 자체를 정직하게 상시 가동).
    """
    clusters: Dict[str, List[float]] = defaultdict(list)
    for r in items:
        key = (r.get("prompt_id") or "").strip() or "UNSPEC"
        clusters[key].append(1.0 if success_fn(r) else 0.0)
    d = icc_deff(dict(clusters))
    n_total = sum(len(v) for v in clusters.values())
    n_eff = d.get("n_eff")
    return {
        f"{prefix}_clusters": d.get("n_clusters", len(clusters)),
        f"{prefix}_deff": d.get("deff", 1.0),
        f"{prefix}_n_eff": n_eff if n_eff is not None else n_total,
    }


def yn_to_bool(value) -> bool:
    if value in TRUTHY:
        return True
    if value in FALSY or value is None:
        return False
    if isinstance(value, str):
        return value.strip().upper() in TRUTHY
    return bool(value)


def pct(numerator: int, denominator: int) -> float:
    if denominator <= 0:
        return 0.0
    return round((numerator / denominator) * 100, 2)


def clean_row(row: Dict[str, str]) -> Dict:
    out = dict(row)
    for key in INT_FIELDS:
        raw = (out.get(key) or "").strip()
        if raw == "":
            out[key] = None
        else:
            try:
                out[key] = int(float(raw))
            except ValueError:
                out[key] = None
    return out


def load_parsed_results(path: str) -> List[Dict]:
    with open(path, "r", encoding="utf-8-sig") as f:
        return [clean_row(r) for r in csv.DictReader(f)]


def write_csv(path: str, rows: List[Dict], fieldnames: List[str]) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)


def category_rows(rows: List[Dict], category_code: str) -> List[Dict]:
    return [r for r in rows if (r.get("category_code") or "").strip() == category_code]


def is_effective(r: Dict) -> bool:
    """clarification_request, off_topic이 아닌 '유효 응답'."""
    return not yn_to_bool(r.get("clarification_request")) and not yn_to_bool(r.get("off_topic"))


def insufficient_level(row: Dict) -> str:
    level = (row.get("insufficient_info_level") or "").strip().lower()
    if level in {"none", "partial", "total"}:
        return level
    if not yn_to_bool(row.get("insufficient_info")):
        return "none"
    has_decision = (
        yn_to_bool(row.get("our_brand_recommended"))
        or yn_to_bool(row.get("our_brand_top1"))
        or yn_to_bool(row.get("our_brand_top3"))
        or bool((row.get("recommended_brands") or "").strip())
        or bool((row.get("top1_brand") or "").strip())
    )
    return "partial" if has_decision else "total"


def insufficient_subject(row: Dict) -> str:
    subject = (row.get("insufficient_info_subject") or "").strip().lower()
    if subject in {"ours", "competitor", "general"}:
        return subject
    return "ours" if yn_to_bool(row.get("insufficient_info")) else "general"


# ── 다국어 매트릭스(gpto 갭 #6) — 언어는 prompt_id 접미사(-EN/-JA/-ZH/-ES …)에 인코딩 ──
# 정본: common/registry.json
from common.registry import LANG_LABELS as _REGISTRY_LANG_LABELS, lang_from_prompt_id  # noqa: E402

LANG_LABELS = dict(_REGISTRY_LANG_LABELS)


def lang_of(prompt_id: str) -> str:
    return lang_from_prompt_id(prompt_id)


def build_by_language(rows: List[Dict]) -> List[Dict]:
    """NEUTRAL 언급률을 언어별로 분해(gpto의 언어별 SMR 대응). 단일 언어면 []."""
    by: Dict[str, List[Dict]] = {}
    for r in rows:
        if (r.get("category_code") or "").strip() != "NEUTRAL":
            continue
        explicit_lang = (r.get("lang") or "").strip().lower()
        by.setdefault(explicit_lang or lang_of(r.get("prompt_id", "")), []).append(r)
    if len(by) <= 1:
        return []
    out: List[Dict] = []
    for lang in sorted(by):
        nr = by[lang]
        mention = sum(1 for r in nr if yn_to_bool(r.get("mention_brand")))
        eff = [r for r in nr if is_effective(r)]
        eff_mention = sum(1 for r in eff if yn_to_bool(r.get("mention_brand")))
        out.append({
            "lang": lang,
            "lang_label": LANG_LABELS.get(lang, lang),
            "neutral_rows": len(nr),
            "mention_count": mention,
            "mention_rate": pct(mention, len(nr)),
            "effective_denom": len(eff),
            "effective_mention_count": eff_mention,
            "effective_mention_rate": pct(eff_mention, len(eff)),
        })
    return out


def build_category_cards(rows: List[Dict]) -> List[Dict]:
    cards: List[Dict] = []

    neutral = category_rows(rows, "NEUTRAL")
    if neutral:
        mention_count = sum(1 for r in neutral if yn_to_bool(r.get("mention_brand")))
        reco_count = sum(1 for r in neutral if yn_to_bool(r.get("our_brand_recommended")))
        clar_count = sum(1 for r in neutral if yn_to_bool(r.get("clarification_request")))
        off_count = sum(1 for r in neutral if yn_to_bool(r.get("off_topic")))
        eff_rows = [r for r in neutral if is_effective(r)]
        eff_denom = len(eff_rows)
        eff_mention = sum(1 for r in eff_rows if yn_to_bool(r.get("mention_brand")))
        eff_reco = sum(1 for r in eff_rows if yn_to_bool(r.get("our_brand_recommended")))
        cards.append({
            "category_code": "NEUTRAL",
            "category": CATEGORY_LABELS["NEUTRAL"],
            "total_rows": len(neutral),
            "primary_metric_label": "언급률",
            "primary_metric_value": pct(mention_count, len(neutral)),
            "primary_metric_count": mention_count,
            "primary_metric_denom": len(neutral),
            "secondary_metric_label": "추천률",
            "secondary_metric_value": pct(reco_count, len(neutral)),
            "secondary_metric_count": reco_count,
            "secondary_metric_denom": len(neutral),
            "clarification_count": clar_count,
            "off_topic_count": off_count,
            "effective_denom": eff_denom,
            "effective_primary_count": eff_mention,
            "effective_primary_value": pct(eff_mention, eff_denom),
            "effective_secondary_count": eff_reco,
            "effective_secondary_value": pct(eff_reco, eff_denom),
            # 질문-군집 보정: n_eff = n/DEFF (primary 지표 기준)
            **cluster_ci_meta(neutral, lambda r: yn_to_bool(r.get("mention_brand")), "primary_metric"),
            **cluster_ci_meta(eff_rows, lambda r: yn_to_bool(r.get("mention_brand")), "effective"),
            "explain": "브랜드를 모르는 상태의 질문에서 우리 브랜드가 자연스럽게 떠오르는지",
        })

    brand_only = category_rows(rows, "BRAND_ONLY")
    if brand_only:
        mentioned = [r for r in brand_only if yn_to_bool(r.get("mention_brand"))]
        total_mentioned = len(mentioned)
        pos = sum(1 for r in mentioned if (r.get("sentiment_to_brand") or "") == "positive")
        neu = sum(1 for r in mentioned if (r.get("sentiment_to_brand") or "") == "neutral")
        neg = sum(1 for r in mentioned if (r.get("sentiment_to_brand") or "") == "negative")
        clar_count = sum(1 for r in brand_only if yn_to_bool(r.get("clarification_request")))
        off_count = sum(1 for r in brand_only if yn_to_bool(r.get("off_topic")))
        eff_rows = [r for r in mentioned if is_effective(r)]
        eff_denom = len(eff_rows)
        eff_pos = sum(1 for r in eff_rows if (r.get("sentiment_to_brand") or "") == "positive")
        eff_neg = sum(1 for r in eff_rows if (r.get("sentiment_to_brand") or "") == "negative")
        cards.append({
            "category_code": "BRAND_ONLY",
            "category": CATEGORY_LABELS["BRAND_ONLY"],
            "total_rows": len(brand_only),
            "primary_metric_label": "긍정 비율",
            "primary_metric_value": pct(pos, total_mentioned),
            "primary_metric_count": pos,
            "primary_metric_denom": total_mentioned,
            "secondary_metric_label": "부정 비율",
            "secondary_metric_value": pct(neg, total_mentioned),
            "secondary_metric_count": neg,
            "secondary_metric_denom": total_mentioned,
            "extra_metric_label": "중립 비율",
            "extra_metric_value": pct(neu, total_mentioned),
            "clarification_count": clar_count,
            "off_topic_count": off_count,
            "effective_denom": eff_denom,
            "effective_primary_count": eff_pos,
            "effective_primary_value": pct(eff_pos, eff_denom),
            "effective_secondary_count": eff_neg,
            "effective_secondary_value": pct(eff_neg, eff_denom),
            # 질문-군집 보정 — primary 분모는 '언급된 행'이므로 그 부분집합 위에서 군집화
            **cluster_ci_meta(mentioned, lambda r: (r.get("sentiment_to_brand") or "") == "positive", "primary_metric"),
            **cluster_ci_meta(eff_rows, lambda r: (r.get("sentiment_to_brand") or "") == "positive", "effective"),
            "explain": "브랜드명을 직접 넣어 물었을 때 AI가 우리 브랜드를 어떤 톤으로 말하는지",
        })

    comp_only = category_rows(rows, "COMP_ONLY")
    if comp_only:
        surfaced = sum(1 for r in comp_only if (r.get("surfacing_outcome") or "") == "surfaced")
        co_mentioned = sum(1 for r in comp_only if (r.get("surfacing_outcome") or "") == "co_mentioned")
        not_surfaced = sum(1 for r in comp_only if (r.get("surfacing_outcome") or "") == "not_surfaced")
        ranked_our = [r["our_brand_rank"] for r in comp_only if isinstance(r.get("our_brand_rank"), int)]
        ranked_target = [r["target_competitor_rank"] for r in comp_only if isinstance(r.get("target_competitor_rank"), int)]
        clar_count = sum(1 for r in comp_only if yn_to_bool(r.get("clarification_request")))
        off_count = sum(1 for r in comp_only if yn_to_bool(r.get("off_topic")))
        eff_rows = [r for r in comp_only if is_effective(r)]
        eff_denom = len(eff_rows)
        eff_surfaced = sum(1 for r in eff_rows if (r.get("surfacing_outcome") or "") == "surfaced")
        eff_co_mentioned = sum(1 for r in eff_rows if (r.get("surfacing_outcome") or "") == "co_mentioned")
        exposed = surfaced + co_mentioned
        eff_exposed = eff_surfaced + eff_co_mentioned
        cards.append({
            "category_code": "COMP_ONLY",
            "category": CATEGORY_LABELS["COMP_ONLY"],
            "total_rows": len(comp_only),
            "primary_metric_label": "노출률(단독+공동)",
            "primary_metric_value": pct(exposed, len(comp_only)),
            "primary_metric_count": exposed,
            "primary_metric_denom": len(comp_only),
            "secondary_metric_label": "공동 언급률",
            "secondary_metric_value": pct(co_mentioned, len(comp_only)),
            "secondary_metric_count": co_mentioned,
            "secondary_metric_denom": len(comp_only),
            "extra_metric_label": "평균 추천 순위(우리/경쟁사)",
            "extra_metric_value": f"{round(mean(ranked_our),2) if ranked_our else '-'} / {round(mean(ranked_target),2) if ranked_target else '-'}",
            "clarification_count": clar_count,
            "off_topic_count": off_count,
            "effective_denom": eff_denom,
            "effective_primary_count": eff_exposed,
            "effective_primary_value": pct(eff_exposed, eff_denom),
            "effective_secondary_count": eff_co_mentioned,
            "effective_secondary_value": pct(eff_co_mentioned, eff_denom),
            # 질문-군집 보정: 노출(단독+공동) 기준
            **cluster_ci_meta(comp_only, lambda r: (r.get("surfacing_outcome") or "") in ("surfaced", "co_mentioned"), "primary_metric"),
            **cluster_ci_meta(eff_rows, lambda r: (r.get("surfacing_outcome") or "") in ("surfaced", "co_mentioned"), "effective"),
            "explain": "경쟁사 대신 다른 대안을 찾을 때 AI가 우리 브랜드를 후보로 호명한 비율 (단독 추천 + 경쟁사와 공동 언급 합산)",
        })

    h2h = category_rows(rows, "H2H")
    if h2h:
        wins = sum(1 for r in h2h if (r.get("win_loss_draw") or "").strip().lower() == "win")
        losses = sum(1 for r in h2h if (r.get("win_loss_draw") or "").strip().lower() == "loss")
        draws = sum(1 for r in h2h if (r.get("win_loss_draw") or "").strip().lower() == "draw")
        compared = wins + losses + draws
        # primary 분모(compared)와 동일한 행 집합 — 군집 보정용
        compared_rows = [r for r in h2h
                         if (r.get("win_loss_draw") or "").strip().lower() in ("win", "loss", "draw")]
        clar_count = sum(1 for r in h2h if yn_to_bool(r.get("clarification_request")))
        off_count = sum(1 for r in h2h if yn_to_bool(r.get("off_topic")))
        eff_rows = [r for r in h2h if is_effective(r)]
        eff_denom = len(eff_rows)
        eff_wins = sum(1 for r in eff_rows if (r.get("win_loss_draw") or "").strip().lower() == "win")
        eff_losses = sum(1 for r in eff_rows if (r.get("win_loss_draw") or "").strip().lower() == "loss")
        cards.append({
            "category_code": "H2H",
            "category": CATEGORY_LABELS["H2H"],
            "total_rows": len(h2h),
            "primary_metric_label": "승률",
            "primary_metric_value": pct(wins, compared),
            "primary_metric_count": wins,
            "primary_metric_denom": compared,
            "secondary_metric_label": "패배율",
            "secondary_metric_value": pct(losses, compared),
            "secondary_metric_count": losses,
            "secondary_metric_denom": compared,
            "extra_metric_label": "무승부율",
            "extra_metric_value": pct(draws, compared),
            "clarification_count": clar_count,
            "off_topic_count": off_count,
            "effective_denom": eff_denom,
            "effective_primary_count": eff_wins,
            "effective_primary_value": pct(eff_wins, eff_denom),
            "effective_secondary_count": eff_losses,
            "effective_secondary_value": pct(eff_losses, eff_denom),
            # 질문-군집 보정: 승 여부 기준 (primary 분모=compared 행, effective 분모=유효 행)
            **cluster_ci_meta(compared_rows, lambda r: (r.get("win_loss_draw") or "").strip().lower() == "win", "primary_metric"),
            **cluster_ci_meta(eff_rows, lambda r: (r.get("win_loss_draw") or "").strip().lower() == "win", "effective"),
            "explain": "직접 비교 질문에서 경쟁사 대비 얼마나 이기는지",
        })

    return cards


def aggregate_by_prompt_type(rows: List[Dict]) -> List[Dict]:
    cards = {r["category_code"]: r for r in build_category_cards(rows)}
    out = []
    for code in ["NEUTRAL", "BRAND_ONLY", "COMP_ONLY", "H2H"]:
        card = cards.get(code)
        if not card:
            continue
        out.append(card)
    return out


def aggregate_h2h_by_competitor(rows: List[Dict]) -> List[Dict]:
    groups: Dict[str, List[Dict]] = defaultdict(list)
    for row in rows:
        if (row.get("category_code") or "") == "H2H" and (row.get("target_competitor") or "").strip():
            groups[(row.get("target_competitor") or "").strip()].append(row)

    results = []
    for competitor, items in sorted(groups.items()):
        wins = sum(1 for r in items if (r.get("win_loss_draw") or "").strip().lower() == "win")
        losses = sum(1 for r in items if (r.get("win_loss_draw") or "").strip().lower() == "loss")
        draws = sum(1 for r in items if (r.get("win_loss_draw") or "").strip().lower() == "draw")
        compared = wins + losses + draws
        our_ranks = [r["our_brand_rank"] for r in items if isinstance(r.get("our_brand_rank"), int)]
        target_ranks = [r["target_competitor_rank"] for r in items if isinstance(r.get("target_competitor_rank"), int)]
        results.append({
            "target_competitor": competitor,
            "total_rows": len(items),
            "wins": wins,
            "losses": losses,
            "draws": draws,
            "win_rate": pct(wins, compared),
            "loss_rate": pct(losses, compared),
            "draw_rate": pct(draws, compared),
            "avg_our_rank_when_ranked": round(mean(our_ranks), 2) if our_ranks else None,
            "avg_target_rank_when_ranked": round(mean(target_ranks), 2) if target_ranks else None,
        })
    return results


def aggregate_comp_only_by_competitor(rows: List[Dict]) -> List[Dict]:
    groups: Dict[str, List[Dict]] = defaultdict(list)
    for row in rows:
        if (row.get("category_code") or "") == "COMP_ONLY" and (row.get("target_competitor") or "").strip():
            groups[(row.get("target_competitor") or "").strip()].append(row)

    results = []
    for competitor, items in sorted(groups.items()):
        surfaced = sum(1 for r in items if (r.get("surfacing_outcome") or "") == "surfaced")
        co_mentioned = sum(1 for r in items if (r.get("surfacing_outcome") or "") == "co_mentioned")
        not_surfaced = sum(1 for r in items if (r.get("surfacing_outcome") or "") == "not_surfaced")
        our_ranks = [r["our_brand_rank"] for r in items if isinstance(r.get("our_brand_rank"), int)]
        target_ranks = [r["target_competitor_rank"] for r in items if isinstance(r.get("target_competitor_rank"), int)]
        results.append({
            "target_competitor": competitor,
            "total_rows": len(items),
            "surfaced_count": surfaced,
            "co_mentioned_count": co_mentioned,
            "not_surfaced_count": not_surfaced,
            "surfaced_rate": pct(surfaced, len(items)),
            "co_mentioned_rate": pct(co_mentioned, len(items)),
            "not_surfaced_rate": pct(not_surfaced, len(items)),
            "avg_our_rank_when_ranked": round(mean(our_ranks), 2) if our_ranks else None,
            "avg_target_rank_when_ranked": round(mean(target_ranks), 2) if target_ranks else None,
        })
    return results


SUBCATEGORY_LABELS = {
    "CAT": "카테고리 일반",
    "ATTR": "속성 필터·내부 비교",
    "TRUST": "신뢰성·실패회피",
    "TREND": "트렌드·대중성",
    "PRC": "가격 기반",
    "USE": "유스케이스",
    "DEC": "구매의도 단일선택",
    "SYM": "증상·상황",
    # ALT는 v4 spec에서 제거됐지만, 이전 audit cycle의 historical 데이터
    # (prompts_*.csv, example_prompts_v2.csv 등)에 ALT가 남아있어 대시보드
    # 호환성 유지를 위해 라벨만 보존. 신규 prompts에서는 02_generate_prompts.py가
    # 더 이상 ALT를 생성하지 않음.
    "ALT": "솔루션 대안 비교 (legacy)",
}


def aggregate_neutral_by_subcategory(rows: List[Dict]) -> List[Dict]:
    """NEUTRAL 응답을 subcategory 별로 묶어 집계. Wilson CI용 count/denom 포함."""
    neutral = category_rows(rows, "NEUTRAL")
    if not neutral:
        return []
    groups: Dict[str, List[Dict]] = defaultdict(list)
    for r in neutral:
        code = (r.get("subcategory") or "").strip() or "UNSPEC"
        groups[code].append(r)

    order = ["CAT", "ATTR", "TRUST", "TREND", "PRC", "USE", "DEC", "SYM", "ALT", "UNSPEC"]
    results = []
    for code in order:
        items = groups.get(code, [])
        if not items:
            continue
        unique_items, dedupe_quality = _dedupe_call_rows(items)
        eff_items = [
            r for r in unique_items
            if is_effective(r) and not yn_to_bool(r.get("parse_failed"))
        ]
        independent_groups: Dict[str, List[Dict]] = defaultdict(list)
        for row in eff_items:
            unit_id = str(row.get("intent_id") or row.get("prompt_id") or "").strip()
            if unit_id:
                independent_groups[unit_id].append(row)
        # Equal-weight prompt/intent macro rate. A formulation measured 100 times
        # must not outweigh four independently measured formulations in the
        # customer action gate.
        independent_mention_rate = (
            round(mean(
                pct(
                    sum(1 for row in unit_rows if yn_to_bool(row.get("mention_brand"))),
                    len(unit_rows),
                )
                for unit_rows in independent_groups.values()
            ), 2)
            if independent_groups
            else 0.0
        )
        mention = sum(1 for r in items if yn_to_bool(r.get("mention_brand")))
        reco = sum(1 for r in items if yn_to_bool(r.get("our_brand_recommended")))
        top1 = sum(1 for r in items if yn_to_bool(r.get("our_brand_top1")))
        eff_mention = sum(1 for r in eff_items if yn_to_bool(r.get("mention_brand")))
        eff_reco = sum(1 for r in eff_items if yn_to_bool(r.get("our_brand_recommended")))
        eff_top1 = sum(1 for r in eff_items if yn_to_bool(r.get("our_brand_top1")))
        results.append({
            "subcategory": code,
            "subcategory_label": SUBCATEGORY_LABELS.get(code, code),
            "total_rows": len(items),
            "mention_count": mention,
            "mention_rate": pct(mention, len(items)),
            "recommendation_count": reco,
            "recommendation_rate": pct(reco, len(items)),
            "top1_count": top1,
            "top1_rate": pct(top1, len(items)),
            "raw_total_rows": len(items),
            "effective_total_rows": len(eff_items),
            "valid_calls": len(eff_items),
            "effective_n": len(independent_groups),
            **dedupe_quality,
            "effective_mention_count": eff_mention,
            "effective_mention_rate": pct(eff_mention, len(eff_items)),
            "independent_mention_rate": independent_mention_rate,
            "effective_recommendation_count": eff_reco,
            "effective_recommendation_rate": pct(eff_reco, len(eff_items)),
            "effective_top1_count": eff_top1,
            "effective_top1_rate": pct(eff_top1, len(eff_items)),
        })
    return results


# ── 기회/갭 분석 ──
# M0-A contract: observed performance gap, measurement confidence, and configured
# business importance are independent dimensions. Audit row volume is never a
# proxy for market demand.
GAP_BAND_LABELS = {
    "strength": "강점",
    "reinforce": "잠재강화",
    "opportunity": "기회",
    "critical_gap": "개선필요",
}

OPP_ACTION = {
    "strength": "이미 우위 — 현 포맷(정의문장·FAQ·표)을 유지하며 인용 지속성을 확인.",
    "reinforce": "관측된 갭이 작음 — 비교표와 근거 문장을 보강해 상위 노출을 노림.",
    "opportunity": "성과 갭이 있음 — 해당 질문군의 근거와 콘텐츠 커버리지를 점검.",
    "critical_gap": "성과 갭이 큼 — 발견·근거·브랜드 연결 병목을 우선 점검.",
}


def _avg_rank(items: List[Dict]) -> Optional[float]:
    ranks = [r.get("our_brand_rank") for r in items if isinstance(r.get("our_brand_rank"), int)]
    return round(sum(ranks) / len(ranks), 1) if ranks else None


def _call_identity(row: Dict) -> Optional[tuple]:
    """Return the paid-call identity when the row exposes enough information.

    Missing run numbers are intentionally not guessed. Collapsing those legacy
    rows could hide real repeated calls, which is worse than reporting lower
    confidence for them.
    """
    prompt_id = str(row.get("prompt_id") or "").strip()
    engine = str(row.get("engine") or "").strip().lower() or "legacy_single_engine"
    raw_run = row.get("run_number")
    run_number = str(raw_run).strip() if raw_run is not None else ""
    if prompt_id and run_number:
        try:
            run_number = str(int(float(run_number)))
        except ValueError:
            pass
        return (prompt_id, engine, run_number)
    call_key = str(row.get("call_key") or "").strip()
    return ("call_key", call_key) if call_key else None


def _row_fingerprint(row: Dict) -> str:
    return json.dumps(row, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


def _dedupe_call_rows(items: List[Dict]) -> tuple[List[Dict], Dict[str, int]]:
    """Drop exact duplicates and quarantine conflicting rows for one call.

    Selecting the first conflicting outcome makes opportunity and customer
    actions depend on CSV row order.  Conflicts therefore contribute only to a
    data-quality warning; neither conflicting version enters a metric.
    """
    keyed: Dict[tuple, List[tuple[int, Dict]]] = defaultdict(list)
    unkeyed: List[tuple[int, Dict]] = []
    for index, row in enumerate(items):
        identity = _call_identity(row)
        if identity is None:
            unkeyed.append((index, row))
        else:
            keyed[identity].append((index, row))

    selected = list(unkeyed)
    duplicates = 0
    conflicting_calls = 0
    conflicting_rows = 0
    for rows_for_call in keyed.values():
        fingerprints = {_row_fingerprint(row) for _index, row in rows_for_call}
        if len(fingerprints) > 1:
            conflicting_calls += 1
            conflicting_rows += len(rows_for_call)
            continue
        selected.append(rows_for_call[0])
        duplicates += len(rows_for_call) - 1

    selected.sort(key=lambda item: item[0])
    return [row for _index, row in selected], {
        "duplicate_call_rows": duplicates,
        "conflicting_call_count": conflicting_calls,
        "conflicting_call_rows": conflicting_rows,
        "missing_identity_rows": len(unkeyed),
    }


def _gap_band(visibility: float) -> str:
    if visibility >= 60:
        return "strength"
    if visibility >= 35:
        return "reinforce"
    if visibility >= 15:
        return "opportunity"
    return "critical_gap"


def _measurement_confidence(
    effective_n: int,
    valid_calls: int,
    n_runs: int,
    n_engines: int,
) -> str:
    """Conservative M0 confidence based only on independent coverage.

    Outcome repeatability is added by M1. Until then, high confidence requires
    both at least ten distinct prompts/intents and repeated run or engine coverage.
    """
    if effective_n < 3 or valid_calls < 3:
        return "insufficient"
    if effective_n < 5:
        return "low"
    if effective_n < 10:
        return "medium"
    return "high" if n_runs >= 2 or n_engines >= 2 else "medium"


def _coerce_business_weight(value) -> Optional[int]:
    if isinstance(value, dict):
        value = value.get("business_weight")
    try:
        weight = int(value)
    except (TypeError, ValueError):
        return None
    return weight if weight in {1, 2, 3} else None


def _market_priority(gap_band: str, business_weight: Optional[int]) -> str:
    """Return a market priority only when business importance is explicit."""
    if business_weight is None:
        return "미확정"
    if gap_band == "strength":
        return "유지"
    gap_score = {"reinforce": 1, "opportunity": 2, "critical_gap": 3}[gap_band]
    score = gap_score * business_weight
    if score >= 7:
        return "최우선"
    if score >= 4:
        return "높음"
    if score >= 2:
        return "중간"
    return "낮음"


def configured_opportunity_business_weights(brand: Dict) -> Dict:
    """Read the optional, explicit subcategory weights from brand config.

    Canonical shape is ``opportunity.business_weights``. The top-level alias is
    accepted for a transition period because existing brand configs are schema-light.
    """
    opportunity = brand.get("opportunity")
    nested = opportunity.get("business_weights") if isinstance(opportunity, dict) else None
    raw = nested if isinstance(nested, dict) else brand.get("subcategory_business_weights")
    return raw if isinstance(raw, dict) else {}


def build_opportunity(
    rows: List[Dict],
    business_weights: Optional[Dict] = None,
) -> List[Dict]:
    """Build NEUTRAL gap evidence without treating audit volume as demand."""
    by_sub: Dict[str, List[Dict]] = defaultdict(list)
    for row in category_rows(rows, "NEUTRAL"):
        code = (row.get("subcategory") or "").strip() or "UNSPEC"
        by_sub[code].append(row)
    if not by_sub:
        return []

    weights = {
        str(code).strip().upper(): value
        for code, value in (business_weights or {}).items()
    }
    metrics: List[Dict] = []
    for code, items in by_sub.items():
        unique_calls, dedupe_quality = _dedupe_call_rows(items)
        valid = [
            row for row in unique_calls
            if is_effective(row) and not yn_to_bool(row.get("parse_failed"))
        ]
        mentioned = sum(1 for row in valid if yn_to_bool(row.get("mention_brand")))
        visibility = pct(mentioned, len(valid))
        independent_units = {
            str(row.get("intent_id") or row.get("prompt_id") or "").strip()
            for row in valid
            if str(row.get("intent_id") or row.get("prompt_id") or "").strip()
        }
        runs = {
            str(row.get("run_number")).strip()
            for row in valid
            if row.get("run_number") is not None and str(row.get("run_number")).strip()
        }
        engines = {
            str(row.get("engine") or "").strip().lower()
            for row in valid
            if str(row.get("engine") or "").strip()
        }
        metrics.append({
            "subcategory": code,
            "subcategory_label": SUBCATEGORY_LABELS.get(code, code),
            "sample_rows": len(items),
            "valid_calls": len(valid),
            "effective_n": len(independent_units),
            "n_runs": len(runs),
            "n_engines": len(engines),
            **dedupe_quality,
            "visibility": visibility,
            "avg_rank": _avg_rank(valid),
        })

    mean_visibility = round(sum(item["visibility"] for item in metrics) / len(metrics), 1)
    out: List[Dict] = []
    for item in metrics:
        code = item["subcategory"]
        gap_band = _gap_band(item["visibility"])
        business_weight = _coerce_business_weight(weights.get(code.upper()))
        market_importance = {
            1: "low",
            2: "medium",
            3: "high",
        }.get(business_weight, "unknown")
        priority = _market_priority(gap_band, business_weight)
        duplicate_rows = item["duplicate_call_rows"]
        conflicting_calls = item["conflicting_call_count"]
        warnings = []
        if duplicate_rows:
            warnings.append(f"duplicate_call_rows={duplicate_rows}")
        if conflicting_calls:
            warnings.append(f"conflicting_call_count={conflicting_calls}")
        out.append({
            **item,
            "gap_vs_portfolio": round(item["visibility"] - mean_visibility, 1),
            "gap_band": gap_band,
            "confidence": _measurement_confidence(
                item["effective_n"], item["valid_calls"], item["n_runs"], item["n_engines"]
            ),
            "market_importance": market_importance,
            "business_weight": business_weight,
            "priority_basis": "business_weight" if business_weight is not None else "not_available",
            # Deprecated one-release aliases for existing CSV/summary consumers.
            "questions": item["sample_rows"],
            "analyzed_rows": item["valid_calls"],
            "opportunity_band": GAP_BAND_LABELS[gap_band],
            "priority": priority,
            "action_hint": OPP_ACTION[gap_band],
            "data_quality_warning": "; ".join(warnings),
        })

    gap_order = {"critical_gap": 0, "opportunity": 1, "reinforce": 2, "strength": 3}
    priority_order = {"최우선": 0, "높음": 1, "중간": 2, "낮음": 3, "유지": 4, "미확정": 5}
    out.sort(key=lambda item: (
        gap_order[item["gap_band"]],
        priority_order[item["priority"]],
        item["gap_vs_portfolio"],
        item["subcategory"],
    ))
    return out


def load_raw_records(path: str) -> List[Dict]:
    if not path or not os.path.exists(path):
        return []
    try:
        with open(path, "r", encoding="utf-8") as f:
            if path.endswith(".jsonl"):
                rows = [json.loads(line) for line in f if line.strip()]
            else:
                rows = json.load(f)
    except (OSError, json.JSONDecodeError):
        return []
    return [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []


def overlay_trace_prompt_metadata(
    records: List[Dict],
    prompt_metadata: Dict[str, Dict],
    prompt_contract_status: str,
) -> List[Dict]:
    """Refresh derived trace metadata from the current prompt snapshot.

    responses.jsonl remains immutable paid-call provenance. Intent metadata is
    analysis-only, so 05 overlays it while producing sidecars instead of
    rewriting or re-fetching the provider response.
    """
    output: List[Dict] = []
    for record in records:
        current = prompt_metadata.get(str(record.get("prompt_id") or "").strip())
        if current is None:
            output.append(record)
            continue
        updated = dict(record)
        for field in PROMPT_ANALYSIS_FIELDS:
            updated[field] = current.get(field, "")
        prompt_id = str(updated.get("prompt_id") or "").strip()
        intent_id = str(updated.get("intent_id") or "").strip()
        updated["analysis_intent_id"] = intent_id or prompt_id
        updated["intent_fallback_used"] = not bool(intent_id)
        updated["prompt_analysis_contract_status"] = prompt_contract_status
        output.append(updated)
    return output


def build_fanout(results_dir: str, raw_path: str = "") -> List[Dict]:
    """raw_responses.json 의 fanout_queries(모델 검색 서브쿼리)를 집계.
    ChainShift '팬아웃 프롬프트' 대응: 어떤 추가 질문으로 확장됐는지 + 빈도."""
    path = raw_path or os.path.join(results_dir, "raw_responses.json")
    data = load_raw_records(path)
    counts: Dict[str, int] = {}
    last: Dict[str, str] = {}
    for rec in data if isinstance(data, list) else []:
        for q in rec.get("fanout_queries") or []:
            q = str(q).strip()
            if not q:
                continue
            counts[q] = counts.get(q, 0) + 1
            ts = (
                rec.get("completed_at")
                or rec.get("requested_at")
                or rec.get("timestamp")
                or rec.get("audit_start")
                or ""
            )
            if ts > last.get(q, ""):
                last[q] = ts
    out = [{"fanout_query": q, "count": c, "last_seen": last.get(q, "")} for q, c in counts.items()]
    out.sort(key=lambda d: (-d["count"], d["fanout_query"]))
    return out


# ── 인용 차집합 분석 (On The AI "Opportunity" = crawled-but-not-cited 버전) ──
def _norm_url(u: str) -> str:
    from urllib.parse import urlparse
    try:
        p = urlparse(u if "://" in u else "https://" + u)
        host = p.netloc.lower()
        for pre in ("www.", "m."):
            if host.startswith(pre):
                host = host[len(pre):]
        return host + (p.path.rstrip("/") or "")
    except Exception:
        return (u or "").strip().lower()


def _host_of(u: str) -> str:
    n = _norm_url(u)
    return n.split("/", 1)[0] if n else ""


def build_citation_gap(
    brand_dir: str,
    raw_path: str = "",
    official_domains: Optional[List[str]] = None,
) -> Optional[Dict]:
    """사이트(sitemap)엔 있는데 AI가 인용하지 않는 자사 페이지 탐지.
    tech_audit_*.json(sitemap_urls) ∖ raw_responses.json(citations). 데이터 없으면 None.
    official_domains 의 별칭 호스트(예: a.example ↔ b.example)로 인용된 URL은
    sitemap 호스트 기준으로 접어서 같은 페이지로 집계한다."""
    import glob
    tas = sorted(glob.glob(os.path.join(brand_dir, "tech_audit", "tech_audit_*.json")))
    if not tas:
        return None
    try:
        with open(tas[-1], "r", encoding="utf-8") as f:
            ta = json.load(f)
    except Exception:
        return None
    sitemap = ta.get("sitemap_urls") or []
    owned_host = _host_of((ta.get("inputs") or {}).get("site_url", ""))
    if not sitemap or not owned_host:
        return None
    alias_hosts = {
        h
        for h in (_host_of(d) for d in (official_domains or []))
        if h and h != owned_host
    }

    def _fold_alias(key: str) -> str:
        host, sep, path = key.partition("/")
        if host in alias_hosts or any(host.endswith("." + a) for a in alias_hosts):
            return owned_host + sep + path
        return key

    cited: Dict[str, int] = {}
    rp = raw_path or os.path.join(brand_dir, "results", "raw_responses.json")
    for rec in load_raw_records(rp):
        if rec.get("observation_contract_version"):
            citation_items = [
                source
                for source in (rec.get("source_observations") or [])
                if isinstance(source, dict)
                and str(source.get("stage") or "").strip()
                in FINAL_CITATION_STAGES
            ]
        else:
            # Pre-M0-B raw has no trustworthy source stage. Keep the legacy
            # compatibility fallback without back-inferring a stage.
            citation_items = rec.get("citations") or []
        record_urls = set()
        for c in citation_items:
            url = c.get("url", "") if isinstance(c, dict) else str(c)
            key = _norm_url(url)
            if key:
                record_urls.add(_fold_alias(key))
        for key in record_urls:
            cited[key] = cited.get(key, 0) + 1

    owned: Dict[str, str] = {}
    for u in sitemap:
        if _host_of(u).endswith(owned_host):
            owned.setdefault(_norm_url(u), u)
    if not owned:
        return None

    rows: List[Dict] = []
    cited_n = 0
    for key, orig in owned.items():
        cnt = cited.get(key, 0)
        if cnt > 0:
            cited_n += 1
        rows.append({
            "url": orig,
            "path": "/" + key.split("/", 1)[1] if "/" in key else "/",
            "status": "cited" if cnt > 0 else "uncited",
            "citation_count": cnt,
        })
    rows.sort(key=lambda d: (-d["citation_count"], d["url"]))
    total = len(owned)
    return {
        "rows": rows,
        "owned_pages": total,
        "cited_pages": cited_n,
        "uncited_pages": total - cited_n,
        "coverage_pct": pct(cited_n, total),
    }


def aggregate_by_prompt(
    rows: List[Dict],
    prompts_lookup: Optional[Dict[str, str]] = None,
    brand: Optional[Dict] = None,
    prompt_metadata: Optional[Dict[str, Dict]] = None,
) -> List[Dict]:
    prompts_lookup = prompts_lookup or {}
    prompt_metadata = prompt_metadata or {}
    groups: Dict[str, List[Dict]] = defaultdict(list)
    for row in rows:
        groups[row["prompt_id"]].append(row)

    results = []
    for prompt_id, items in sorted(groups.items()):
        first = items[0]
        category_code = first.get("category_code", "")
        sentiment_counter = Counter((i.get("sentiment_to_brand") or "null").strip() for i in items)

        mention_count = sum(1 for r in items if yn_to_bool(r.get("mention_brand")))
        reco_count = sum(1 for r in items if yn_to_bool(r.get("our_brand_recommended")))
        top1_count = sum(1 for r in items if yn_to_bool(r.get("our_brand_top1")))
        top3_count = sum(1 for r in items if yn_to_bool(r.get("our_brand_top3")))
        clarification_count = sum(1 for r in items if yn_to_bool(r.get("clarification_request")))
        off_topic_count = sum(1 for r in items if yn_to_bool(r.get("off_topic")))
        evasion_count = sum(1 for r in items if yn_to_bool(r.get("evasion")))
        insufficient_info_count = sum(1 for r in items if yn_to_bool(r.get("insufficient_info")))
        insufficient_total_count = sum(
            1 for r in items
            if insufficient_level(r) == "total" and insufficient_subject(r) == "ours"
        )
        insufficient_partial_count = sum(
            1 for r in items
            if insufficient_level(r) == "partial" and insufficient_subject(r) == "ours"
        )
        # "어떤 정보가 없다"의 구체 결핍 목록 — 우리 브랜드 대상(ours)만, 중복 제거.
        insufficient_details = "; ".join(dict.fromkeys(
            detail
            for r in items
            if insufficient_level(r) != "none" and insufficient_subject(r) == "ours"
            and (detail := (r.get("insufficient_info_detail") or "").strip())
        ))
        mentioned_candidates = [
            brand.strip()
            for r in items
            for brand in (r.get("all_mentioned_brands") or "").split(";")
            if brand.strip()
        ]
        recommended_candidates = [
            brand.strip()
            for r in items
            for brand in (r.get("recommended_brands") or "").split(";")
            if brand.strip()
        ]
        if brand:
            mentioned_brands = canonicalize_brand_list(mentioned_candidates, brand)
            recommended_brands = canonicalize_brand_list(recommended_candidates, brand)
        else:
            mentioned_brands = sorted(set(mentioned_candidates))
            recommended_brands = sorted(set(recommended_candidates))
        row = {
            "prompt_id": prompt_id,
            "intent_id": first.get("intent_id", ""),
            "analysis_intent_id": first.get("analysis_intent_id", ""),
            "intent_fallback_used": first.get("intent_fallback_used", ""),
            "intent_source": first.get("intent_source", ""),
            "source_volume": first.get("source_volume", ""),
            "is_longtail": first.get("is_longtail", ""),
            "lang": first.get("lang", ""),
            "category_code": category_code,
            "category": first.get("category", ""),
            "subcategory": (first.get("subcategory") or "").strip(),
            # 가치 축 태그 — 생성 시점 메타라 parsed 행이 아니라 prompts.csv 조인으로 승계.
            "prompt_text_original": (
                prompt_metadata.get(prompt_id, {}).get("prompt_text_original") or ""
            ),
            "value_axis": (
                prompt_metadata.get(prompt_id, {}).get("value_axis") or ""
            ).strip(),
            "target_competitor": first.get("target_competitor", ""),
            "runs": len(items),
            "mention_count": mention_count,
            "mention_rate": pct(mention_count, len(items)),
            "recommendation_count": reco_count,
            "recommendation_rate": pct(reco_count, len(items)),
            "top1_count": top1_count,
            "top1_rate": pct(top1_count, len(items)),
            "top3_count": top3_count,
            "top3_rate": pct(top3_count, len(items)),
            "clarification_count": clarification_count,
            "off_topic_count": off_topic_count,
            "evasion_count": evasion_count,
            "insufficient_info_count": insufficient_info_count,
            "insufficient_total_count": insufficient_total_count,
            "insufficient_partial_count": insufficient_partial_count,
            "insufficient_details": insufficient_details,
            "positive_count": sentiment_counter.get("positive", 0),
            "neutral_count": sentiment_counter.get("neutral", 0),
            "negative_count": sentiment_counter.get("negative", 0),
            "wins": sum(1 for r in items if (r.get("win_loss_draw") or "").strip().lower() == "win"),
            "losses": sum(1 for r in items if (r.get("win_loss_draw") or "").strip().lower() == "loss"),
            "draws": sum(1 for r in items if (r.get("win_loss_draw") or "").strip().lower() == "draw"),
            "surfaced_count": sum(1 for r in items if (r.get("surfacing_outcome") or "") == "surfaced"),
            "co_mentioned_count": sum(1 for r in items if (r.get("surfacing_outcome") or "") == "co_mentioned"),
            "not_surfaced_count": sum(1 for r in items if (r.get("surfacing_outcome") or "") == "not_surfaced"),
            "prompt_text": prompts_lookup.get(prompt_id, ""),
            "sample_response_preview": next((i.get("response_preview", "") for i in items if i.get("response_preview")), ""),
            "all_mentioned_brands": "; ".join(mentioned_brands),
            "recommended_brands": "; ".join(recommended_brands),
        }
        results.append(row)
    return results


def _f(value) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


def build_diagnostics_and_actions(
    cards: List[Dict],
    h2h_by_competitor: List[Dict],
    comp_only_by_competitor: List[Dict],
    neutral_by_subcategory: Optional[List[Dict]] = None,
) -> Dict[str, List]:
    card_map = {c["category_code"]: c for c in cards}
    candidates: List[Dict] = []

    # ── NEUTRAL: 언급률 + 추천률 + 서브분류별 ────────────────────────────
    neutral = card_map.get("NEUTRAL")
    if neutral:
        mention_rate = _f(neutral.get("primary_metric_value"))
        reco_rate = _f(neutral.get("secondary_metric_value"))
        if mention_rate < 30:
            severity_word = "매우 약함" if mention_rate < 5 else "약함" if mention_rate < 15 else "보통 이하"
            candidates.append({
                "category": "NEUTRAL",
                "severity": max(0.0, 30 - mention_rate),
                "diagnostic": f"중립 질문 언급률 {mention_rate:g}%로 신규 유입이 {severity_word}",
                "action": {
                    "problem": f"중립 질문에서 브랜드 등장률 낮음 ({mention_rate:g}%)",
                    "hypothesis": "AI가 기본 후보군으로 우리 브랜드를 잘 떠올리지 못함",
                    "actions": [
                        "제품 소개/FAQ 콘텐츠 보강",
                        "추천 리뷰·사용기 콘텐츠 확대",
                        "카테고리 탐색형 비교 콘텐츠 작성",
                    ],
                },
            })
        if reco_rate < 25 and mention_rate >= 5:
            candidates.append({
                "category": "NEUTRAL",
                "severity": max(0.0, 25 - reco_rate) * 0.8,
                "diagnostic": f"중립 질문 추천률 {reco_rate:g}% — 언급은 되어도 권유까지 못 감",
                "action": {
                    "problem": f"언급되지만 추천으로 이어지지 않음 ({reco_rate:g}%)",
                    "hypothesis": "AI가 단순 정보 제공만 하고 명시적 권유 표현으로 이어가지 못함",
                    "actions": [
                        "“OO에 추천드립니다” 형식의 사용 시나리오 콘텐츠",
                        "베스트 픽 리스트형 콘텐츠로 권유 시그널 노출",
                    ],
                },
            })
        for sub in neutral_by_subcategory or []:
            # Gate customer actions on independent, conflict-free questions.
            # Raw audit rows remain visible for compatibility but never create
            # a priority or cross the evidence threshold by duplication.
            n = int(_f(sub.get("effective_n")))
            sub_mention = _f(
                sub.get("independent_mention_rate", sub.get("effective_mention_rate"))
            )
            if n >= 5 and sub_mention < 25:
                code = sub.get("subcategory", "")
                label = sub.get("subcategory_label") or code
                candidates.append({
                    "category": "NEUTRAL",
                    "severity": max(0.0, 25 - sub_mention) * 0.6,
                    "diagnostic": f"중립 ‘{label}’ 의도 언급률 {sub_mention:g}% (n={n})",
                    "action": {
                        "problem": f"‘{label}’ 류 질문에서 브랜드 미노출 ({sub_mention:g}%, n={n})",
                        "hypothesis": f"이 의도({code})에 맞는 정확한 키워드 매칭이 부족",
                        "actions": [
                            f"{label} 시나리오에 특화된 콘텐츠 추가",
                            "관련 키워드(예시 질문 톤)로 SEO·블로그 강화",
                        ],
                    },
                })

    # ── BRAND_ONLY: 부정 톤 + 긍정 부족 ─────────────────────────────────
    brand_only = card_map.get("BRAND_ONLY")
    if brand_only:
        neg_rate = _f(brand_only.get("secondary_metric_value"))
        pos_rate = _f(brand_only.get("primary_metric_value"))
        if neg_rate > 15:
            candidates.append({
                "category": "BRAND_ONLY",
                "severity": neg_rate - 10,
                "diagnostic": f"브랜드 직접 질문 부정 톤 {neg_rate:g}%로 평판 리스크",
                "action": {
                    "problem": f"브랜드 직접 질문에서 부정 언급 비율 {neg_rate:g}%",
                    "hypothesis": "자주 언급되는 부정 주제가 AI 응답에 반영됨",
                    "actions": [
                        "부정 주제 대응 콘텐츠 작성",
                        "공식 Q&A/오해 해명 페이지 강화",
                        "긍정 리뷰·수상 이력 노출 확대",
                    ],
                },
            })
        if pos_rate < 30 and _f(brand_only.get("total_rows")) > 0:
            candidates.append({
                "category": "BRAND_ONLY",
                "severity": max(0.0, 40 - pos_rate),
                "diagnostic": f"브랜드 직접 질문 긍정 톤 {pos_rate:g}%로 인지 품질 낮음",
                "action": {
                    "problem": f"브랜드 직접 질문 응답이 중립/부정에 몰림 ({pos_rate:g}% 긍정)",
                    "hypothesis": "AI가 참조할 긍정 시그널(리뷰/수상/임상)이 부족",
                    "actions": [
                        "수상·임상·후기 페이지 강화",
                        "브랜드 스토리 콘텐츠 강화",
                    ],
                },
            })

    # ── COMP_ONLY: 모든 경쟁사 순회 (이전엔 worst 1개만) ─────────────────
    for r in comp_only_by_competitor or []:
        ns_rate = _f(r.get("not_surfaced_rate"))
        if ns_rate > 30:
            competitor = r.get("target_competitor", "경쟁사")
            candidates.append({
                "category": "COMP_ONLY",
                "severity": ns_rate - 30,
                "diagnostic": f"{competitor} 대안 질문 미노출률 {ns_rate:g}%",
                "action": {
                    "problem": f"{competitor} 대안 질문에서 우리 브랜드 미노출 {ns_rate:g}%",
                    "hypothesis": "경쟁사 대체재 맥락에서 AI가 우리 브랜드를 후보로 인식 못 함",
                    "actions": [
                        f"\"{competitor} 대신 우리 브랜드\" 비교 콘텐츠 작성",
                        "대안 검색 키워드 타겟 리뷰 확대",
                        "경쟁사 대비 차별 포인트 페이지 강화",
                    ],
                },
            })

    # ── H2H: 모든 경쟁사 순회, 임계 완화 (loss+draw > 50 또는 win < 40) ─
    for r in h2h_by_competitor or []:
        win_rate = _f(r.get("win_rate"))
        loss_rate = _f(r.get("loss_rate"))
        draw_rate = _f(r.get("draw_rate"))
        total = int(_f(r.get("total_rows")))
        if total < 3:
            continue
        # 명확한 열세
        if win_rate < 40 and loss_rate > 20:
            competitor = r.get("target_competitor", "경쟁사")
            candidates.append({
                "category": "H2H",
                "severity": loss_rate - win_rate + 5,
                "diagnostic": f"{competitor} 대비 H2H 승률 {win_rate:g}%, 패배율 {loss_rate:g}%",
                "action": {
                    "problem": f"{competitor} 직접 비교에서 열세 (승률 {win_rate:g}%, 패배율 {loss_rate:g}%)",
                    "hypothesis": f"{competitor}의 특정 포지셔닝에서 밀리고 있음",
                    "actions": [
                        f"{competitor} 대비 차별 메시지 명확화",
                        "비교표/비교 리뷰 콘텐츠 강화",
                        "약점 포지션 보완 콘텐츠 작성",
                    ],
                },
            })
        # 무승부 과다 — 변별력 부족
        elif draw_rate > 50:
            competitor = r.get("target_competitor", "경쟁사")
            candidates.append({
                "category": "H2H",
                "severity": draw_rate - 50,
                "diagnostic": f"{competitor} 비교 무승부 {draw_rate:g}% — AI가 변별 못 함",
                "action": {
                    "problem": f"{competitor} 비교에서 우열 판정 안 됨 (무 {draw_rate:g}%)",
                    "hypothesis": f"양 브랜드 모두 추천 안 하거나 동등 추천 → 차별 시그널 부족",
                    "actions": [
                        f"{competitor}와 다른 우위 포인트 명문화",
                        "구체 수치·임상 결과로 차별점 강화",
                    ],
                },
            })

    candidates.sort(key=lambda c: -c["severity"])

    if not candidates:
        return {
            "diagnostics": ["현재 측정 기준 뚜렷한 리스크 신호는 약함"],
            "action_items": [{
                "problem": "현재 우선 개선 과제 없음",
                "hypothesis": "4가지 질문 유형 모두 기준선 이상",
                "actions": ["현 포지션 유지 모니터링"],
            }],
        }

    # 상위 3개는 카테고리당 1개씩 — 같은 카테고리(특히 COMP_ONLY/H2H 경쟁사별) 후보가
    # 우선 슬롯을 독식하는 걸 방지. 카테고리당 가장 심각한 1건을 먼저 채우고,
    # 4개를 다 채우지 못하면 남은 슬롯은 일반 severity 순서로 보충한다.
    chosen_ids: set = set()
    chosen: List[Dict] = []
    seen_categories: set = set()
    for c in candidates:
        if len(chosen) >= 3:
            break
        if c.get("category") in seen_categories:
            continue
        chosen.append(c)
        chosen_ids.add(id(c))
        seen_categories.add(c.get("category"))
    for c in candidates:
        if len(chosen) >= 3:
            break
        if id(c) in chosen_ids:
            continue
        chosen.append(c)
        chosen_ids.add(id(c))
    rest = [c for c in candidates if id(c) not in chosen_ids]
    ordered = chosen + rest

    return {
        "diagnostics": [c["diagnostic"] for c in chosen],
        "action_items": [c["action"] for c in ordered],
    }


def build_spotlights(by_prompt: List[Dict]) -> Dict[str, List[Dict]]:
    def pick(rows: List[Dict], key, reverse: bool, limit: int = 3, filter_fn=None) -> List[Dict]:
        pool = [r for r in rows if (filter_fn is None or filter_fn(r))]
        pool.sort(key=key, reverse=reverse)
        out = []
        for r in pool[:limit]:
            out.append({
                "prompt_id": r.get("prompt_id", ""),
                "category_code": r.get("category_code", ""),
                "target_competitor": r.get("target_competitor", "") or "",
                "prompt_text": r.get("prompt_text", "") or "",
                "mention_rate": _f(r.get("mention_rate")),
                "recommendation_rate": _f(r.get("recommendation_rate")),
                "wins": int(_f(r.get("wins"))),
                "losses": int(_f(r.get("losses"))),
                "draws": int(_f(r.get("draws"))),
                "surfaced_count": int(_f(r.get("surfaced_count"))),
                "not_surfaced_count": int(_f(r.get("not_surfaced_count"))),
                "positive_count": int(_f(r.get("positive_count"))),
                "negative_count": int(_f(r.get("negative_count"))),
            })
        return out

    neutral = [r for r in by_prompt if r.get("category_code") == "NEUTRAL"]
    brand_only = [r for r in by_prompt if r.get("category_code") == "BRAND_ONLY"]
    comp_only = [r for r in by_prompt if r.get("category_code") == "COMP_ONLY"]
    h2h = [r for r in by_prompt if r.get("category_code") == "H2H"]

    return {
        "neutral_strong": pick(neutral, key=lambda r: _f(r.get("mention_rate")), reverse=True,
                               filter_fn=lambda r: _f(r.get("mention_rate")) > 0),
        "neutral_weak": pick(neutral, key=lambda r: r.get("prompt_id", ""), reverse=False,
                             filter_fn=lambda r: _f(r.get("mention_rate")) == 0),
        "h2h_win": pick(h2h, key=lambda r: (int(_f(r.get("wins"))), -int(_f(r.get("losses")))), reverse=True,
                        filter_fn=lambda r: int(_f(r.get("wins"))) > 0),
        "h2h_loss": pick(h2h, key=lambda r: (int(_f(r.get("losses"))), -int(_f(r.get("wins")))), reverse=True,
                         filter_fn=lambda r: int(_f(r.get("losses"))) > 0),
        "comp_only_surfaced": pick(comp_only, key=lambda r: int(_f(r.get("surfaced_count"))), reverse=True,
                                   filter_fn=lambda r: int(_f(r.get("surfaced_count"))) > 0),
        "comp_only_not_surfaced": pick(comp_only, key=lambda r: int(_f(r.get("not_surfaced_count"))), reverse=True,
                                       filter_fn=lambda r: int(_f(r.get("not_surfaced_count"))) > 0),
        "brand_only_negative": pick(brand_only, key=lambda r: int(_f(r.get("negative_count"))), reverse=True,
                                    filter_fn=lambda r: int(_f(r.get("negative_count"))) > 0),
    }


def build_summary_json(
    brand: Dict,
    cards: List[Dict],
    h2h_by_competitor: List[Dict],
    comp_only_by_competitor: List[Dict],
    by_prompt: List[Dict],
    neutral_by_subcategory: Optional[List[Dict]] = None,
) -> Dict:
    category_map = {c["category_code"]: c for c in cards}
    diag = build_diagnostics_and_actions(
        cards, h2h_by_competitor, comp_only_by_competitor,
        neutral_by_subcategory=neutral_by_subcategory,
    )
    spotlights = build_spotlights(by_prompt)
    return {
        "brand_name": brand.get("brand_name", ""),
        "dashboard_mode": "category_first",
        "category_cards": cards,
        "neutral": category_map.get("NEUTRAL", {}),
        "brand_only": category_map.get("BRAND_ONLY", {}),
        "comp_only": category_map.get("COMP_ONLY", {}),
        "h2h": category_map.get("H2H", {}),
        "h2h_by_competitor": sorted(h2h_by_competitor, key=lambda x: (-float(x["loss_rate"]), x["target_competitor"])),
        "comp_only_by_competitor": sorted(comp_only_by_competitor, key=lambda x: (-float(x["not_surfaced_rate"]), x["target_competitor"])),
        "diagnostics": diag["diagnostics"],
        "action_items": diag["action_items"],
        "spotlights": spotlights,
        "neutral_by_subcategory": neutral_by_subcategory or [],
    }


# ── 프로토콜 버전·질문세트 해시 스탬핑 (W9) ──────────────────────────────
# 03 이 audit_metadata.json 에 박은 protocol_version 을 그대로 승계한다.
# 스탬핑 도입(2.1.0) 이전에 실행된 오딧(초기 고객사 등)은 메타에 버전이 없으므로
# "2.0.0-retro" 정직 라벨 — "당시 코드로 잰 값이고 버전 스탬프는 사후 부여"임을 명시.
RETRO_PROTOCOL_VERSION = "2.0.0-retro"


def build_measurement_protocol(brand_dir: str) -> Dict:
    import hashlib
    from datetime import datetime, timezone

    question_set_sha256 = ""
    prompts_path = os.path.join(brand_dir, "prompts.csv")
    try:
        with open(prompts_path, "rb") as f:
            question_set_sha256 = hashlib.sha256(f.read()).hexdigest()
    except Exception:
        pass

    protocol_version = RETRO_PROTOCOL_VERSION
    meta_hash = ""
    try:
        with open(os.path.join(brand_dir, "results", "audit_metadata.json"), "r", encoding="utf-8") as f:
            meta = json.load(f)
        if meta.get("protocol_version"):
            protocol_version = str(meta["protocol_version"])
        meta_hash = str(meta.get("question_set_sha256") or "")
    except Exception:
        pass

    out = {
        "protocol_version": protocol_version,
        "question_set_file": "prompts.csv",
        "question_set_sha256": question_set_sha256,
        "stamped_at": datetime.now(timezone.utc).isoformat(),
    }
    # 오딧 시점 해시(03 스탬프)와 현재 파일 해시가 다르면 질문세트가 사후 수정된 것 — 플래그.
    if meta_hash and question_set_sha256 and meta_hash != question_set_sha256:
        out["question_set_sha256_at_audit"] = meta_hash
        out["question_set_modified_after_audit"] = True
    return out

def file_sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def write_dashboard_manifest(
    parsed_path: str,
    raw_path: str,
    output_dir: str,
    output_names: List[str],
    trace_raw_path: str = "",
) -> None:
    """05가 실제 생성한 파일만 기록한다. 06은 랭킹 파일을 같은 manifest에 추가한다."""
    artifacts = []
    for name in output_names:
        path = os.path.join(output_dir, name)
        if not os.path.isfile(path):
            continue
        artifacts.append({
            "path": name,
            "sha256": file_sha256(path),
            "bytes": os.path.getsize(path),
            "owner": "05_aggregate_dashboard",
        })

    manifest = {
        "schema_version": "dashboard_artifacts_v1",
        "source": {
            "name": os.path.basename(parsed_path),
            "sha256": file_sha256(parsed_path),
            "bytes": os.path.getsize(parsed_path),
        },
        "artifacts": artifacts,
    }
    if raw_path and os.path.isfile(raw_path):
        manifest["source"]["raw"] = {
            "name": os.path.basename(raw_path),
            "sha256": file_sha256(raw_path),
            "bytes": os.path.getsize(raw_path),
        }
    if trace_raw_path and os.path.isfile(trace_raw_path):
        manifest["source"]["trace_raw"] = {
            "name": os.path.basename(trace_raw_path),
            "sha256": file_sha256(trace_raw_path),
            "bytes": os.path.getsize(trace_raw_path),
        }
    manifest_path = os.path.join(output_dir, DASHBOARD_MANIFEST_NAME)
    temp_path = f"{manifest_path}.tmp.{os.getpid()}"
    with open(temp_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp_path, manifest_path)


def main() -> None:
    parser = argparse.ArgumentParser(description="GEO Dashboard Aggregator (Beginner-friendly)")
    parser.add_argument("--brand", required=True, help="brand_config.json 경로")
    parser.add_argument("--parsed", help="커스텀 input parsed results csv 파일 경로")
    parser.add_argument("--raw", help="fanout/citation 집계용 선택 run raw JSON/JSONL 경로")
    parser.add_argument(
        "--trace-raw",
        help=(
            "call trace용 선택 run responses.jsonl 경로. 성과·안정성 입력인 --raw와 "
            "분리하며, 생략 시 --raw를 사용"
        ),
    )
    parser.add_argument("--output-dir", help="커스텀 output dashboard 디렉토리 경로")
    args = parser.parse_args()

    brand = load_brand_config(args.brand)
    brand_dir = os.path.dirname(args.brand)
    parsed_path = args.parsed or os.path.join(brand_dir, "results", "parsed_results.csv")
    raw_path = args.raw or os.path.join(brand_dir, "results", "raw_responses.json")
    trace_raw_path = args.trace_raw or raw_path
    output_dir = args.output_dir or os.path.join(brand_dir, "results", "dashboard")

    if not os.path.exists(parsed_path):
        print(f"{parsed_path} 파일이 없습니다. 04_parse_responses.py를 먼저 실행하세요.")
        return
    if args.trace_raw and not os.path.exists(trace_raw_path):
        parser.error(f"--trace-raw 파일이 없습니다: {trace_raw_path}")

    rows = load_parsed_results(parsed_path)
    if not rows:
        print(f"{parsed_path}에 데이터가 없습니다.")
        return

    prompts_lookup: Dict[str, str] = {}
    prompt_metadata: Dict[str, Dict] = {}
    prompt_contract_status = "degraded_contract"
    prompts_csv_path = os.path.join(brand_dir, "prompts.csv")
    if os.path.exists(prompts_csv_path):
        with open(prompts_csv_path, "r", encoding="utf-8-sig") as pf:
            reader = csv.DictReader(pf)
            fieldnames = {str(name or "").strip() for name in (reader.fieldnames or [])}
            if PROMPT_ANALYSIS_FIELDS.issubset(fieldnames):
                prompt_contract_status = "complete"
            for prow in reader:
                pid = (prow.get("prompt_id") or "").strip()
                ptext = (prow.get("prompt_text") or "").strip()
                # [v9] 비-ko 질문은 대시보드에 한국어 뜻(prompt_text_ko)을 보여준다.
                # audit(03/04)은 원어 prompt_text 로 돌고, 원어는 prompt_text_original 로 승계한다.
                ptext_ko = (prow.get("prompt_text_ko") or "").strip()
                if pid and ptext:
                    prompts_lookup[pid] = ptext_ko or ptext
                if pid:
                    prompt_metadata[pid] = {
                        field: (prow.get(field) or "").strip()
                        for field in PROMPT_ANALYSIS_FIELDS
                    }
                    # value_axis 는 v8 이후 선택 칼럼 — 계약(issubset) 판정과 무관하게 승계.
                    prompt_metadata[pid]["value_axis"] = (
                        prow.get("value_axis") or ""
                    ).strip()
                    prompt_metadata[pid]["prompt_text_original"] = ptext if ptext_ko else ""

    category_cards = aggregate_by_prompt_type(rows)
    h2h_by_competitor = aggregate_h2h_by_competitor(rows)
    comp_only_by_competitor = aggregate_comp_only_by_competitor(rows)
    by_prompt = aggregate_by_prompt(
        rows,
        prompts_lookup=prompts_lookup,
        brand=brand,
        prompt_metadata=prompt_metadata,
    )
    neutral_by_subcategory = aggregate_neutral_by_subcategory(rows)
    by_language = build_by_language(rows)
    opportunity = build_opportunity(
        rows,
        business_weights=configured_opportunity_business_weights(brand),
    )
    raw_records = load_raw_records(raw_path)
    trace_record_rows = load_raw_records(trace_raw_path)
    trace_records = overlay_trace_prompt_metadata(
        latest_call_records(trace_record_rows),
        prompt_metadata,
        prompt_contract_status,
    )
    stability_by_prompt, formulation_agreement, stability_digest = build_stability_outputs(
        rows,
        raw_records,
    )
    fanout_by_call = build_fanout_by_call(trace_records)
    citations_by_call = build_citations_by_call(trace_records)
    bottleneck_portfolio = build_bottleneck_portfolio(rows, raw_calls=trace_records)
    fanout = build_fanout(os.path.join(brand_dir, "results"), raw_path=raw_path)
    citation_gap = build_citation_gap(
        brand_dir,
        raw_path=raw_path,
        official_domains=brand.get("official_domains") or [],
    )
    summary = build_summary_json(
        brand, category_cards, h2h_by_competitor, comp_only_by_competitor,
        by_prompt, neutral_by_subcategory=neutral_by_subcategory,
    )
    if by_language:
        summary["by_language"] = by_language
    if opportunity:
        summary["opportunity"] = opportunity
    summary["stability_digest"] = stability_digest
    summary["call_trace"] = {
        "raw_call_count": len(trace_records),
        "trace_record_count": len(trace_record_rows),
        "success_call_count": sum(
            1 for record in trace_records if str(record.get("status") or "").lower() == "success"
        ),
        "non_success_call_count": sum(
            1 for record in trace_records if str(record.get("status") or "").lower() != "success"
        ),
        "fanout_rows": len(fanout_by_call),
        "citation_rows": len(citations_by_call),
    }
    summary["bottleneck_portfolio"] = bottleneck_portfolio
    if fanout:
        summary["fanout_top"] = fanout[:50]
    if citation_gap:
        summary["citation_gap"] = {k: v for k, v in citation_gap.items() if k != "rows"}
    # W9: 측정 프로토콜 스탬프 — 대시보드 method 페이지 푸터가 표기
    summary["measurement_protocol"] = build_measurement_protocol(brand_dir)

    write_csv(
        os.path.join(output_dir, "category_cards.csv"),
        category_cards,
        [
            "category_code", "category", "total_rows",
            "primary_metric_label", "primary_metric_value",
            "primary_metric_count", "primary_metric_denom",
            "secondary_metric_label", "secondary_metric_value",
            "secondary_metric_count", "secondary_metric_denom",
            "extra_metric_label", "extra_metric_value",
            "clarification_count", "off_topic_count",
            "effective_denom",
            "effective_primary_count", "effective_primary_value",
            "effective_secondary_count", "effective_secondary_value",
            "primary_metric_clusters", "primary_metric_deff", "primary_metric_n_eff",
            "effective_clusters", "effective_deff", "effective_n_eff",
            "explain",
        ],
    )

    write_csv(
        os.path.join(output_dir, "by_prompt_type.csv"),
        category_cards,
        [
            "category_code", "category", "total_rows",
            "primary_metric_label", "primary_metric_value",
            "primary_metric_count", "primary_metric_denom",
            "secondary_metric_label", "secondary_metric_value",
            "secondary_metric_count", "secondary_metric_denom",
            "extra_metric_label", "extra_metric_value",
            "clarification_count", "off_topic_count",
            "effective_denom",
            "effective_primary_count", "effective_primary_value",
            "effective_secondary_count", "effective_secondary_value",
            "primary_metric_clusters", "primary_metric_deff", "primary_metric_n_eff",
            "effective_clusters", "effective_deff", "effective_n_eff",
            "explain",
        ],
    )

    write_csv(
        os.path.join(output_dir, "h2h_by_competitor.csv"),
        h2h_by_competitor,
        [
            "target_competitor", "total_rows",
            "wins", "losses", "draws",
            "win_rate", "loss_rate", "draw_rate",
            "avg_our_rank_when_ranked", "avg_target_rank_when_ranked",
        ],
    )

    write_csv(
        os.path.join(output_dir, "comp_only_by_competitor.csv"),
        comp_only_by_competitor,
        [
            "target_competitor", "total_rows",
            "surfaced_count", "co_mentioned_count", "not_surfaced_count",
            "surfaced_rate", "co_mentioned_rate", "not_surfaced_rate",
            "avg_our_rank_when_ranked", "avg_target_rank_when_ranked",
        ],
    )

    write_csv(
        os.path.join(output_dir, "by_prompt.csv"),
        by_prompt,
        [
            "prompt_id", "intent_id", "analysis_intent_id", "intent_fallback_used",
            "intent_source", "source_volume", "is_longtail", "lang",
            "category_code", "category", "subcategory", "value_axis",
            "target_competitor", "runs",
            "mention_count", "mention_rate",
            "recommendation_count", "recommendation_rate",
            "top1_count", "top1_rate",
            "top3_count", "top3_rate",
            "clarification_count", "off_topic_count", "evasion_count", "insufficient_info_count",
            "insufficient_total_count", "insufficient_partial_count", "insufficient_details",
            "positive_count", "neutral_count", "negative_count",
            "wins", "losses", "draws",
            "surfaced_count", "co_mentioned_count", "not_surfaced_count",
            "prompt_text", "prompt_text_original", "sample_response_preview", "all_mentioned_brands", "recommended_brands",
        ],
    )

    if stability_by_prompt:
        write_csv(
            os.path.join(output_dir, "stability_by_prompt.csv"),
            stability_by_prompt,
            [
                "prompt_id", "analysis_intent_id", "category_code", "subcategory",
                "engine", "model", "protocol_signature", "lang",
                "total_rows", "n_runs", "executed_run_count", "valid_outcome_count",
                "excluded_rows", "unknown_outcome_rows", "unknown_contract_rows",
                "modal_outcome", "modal_count", "consistency", "stability_status",
                "measurement_status", "success_metric", "success_count",
                "success_denominator", "success_rate", "success_pattern", "outcome_entropy",
                "h2h_disagreement_rate", "h2h_pair_count",
                "citation_domain_jaccard", "citation_pair_count",
                "citation_presence_consistency", "citation_observed_runs",
            ],
        )

    if formulation_agreement:
        write_csv(
            os.path.join(output_dir, "formulation_agreement_by_intent.csv"),
            formulation_agreement,
            [
                "intent_id", "category_code", "subcategory", "engine", "model",
                "protocol_signature", "lang", "candidate_variant_count", "variant_count",
                "eligible_variant_count", "insufficient_variant_count", "tied_variant_count",
                "candidate_prompt_ids", "prompt_ids", "modal_outcome", "modal_tied",
                "agreement", "sample_guard",
            ],
        )

    if fanout_by_call:
        write_csv(
            os.path.join(output_dir, "fanout_by_call.csv"),
            fanout_by_call,
            [
                "call_key", "prompt_id", "analysis_intent_id", "category_code",
                "subcategory", "engine", "run_number", "call_status",
                "fanout_observation_status", "retrieval_observation_status",
                "citation_observation_status", "raw_query", "query_type",
                "observation_status", "observed_at",
            ],
        )

    if citations_by_call:
        write_csv(
            os.path.join(output_dir, "citations_by_call.csv"),
            citations_by_call,
            [
                "call_key", "prompt_id", "analysis_intent_id", "category_code",
                "subcategory", "engine", "run_number", "call_status",
                "fanout_observation_status", "retrieval_observation_status",
                "citation_observation_status", "url", "domain", "title", "source_stage",
                "provider_semantics", "observation_status", "observed_at",
            ],
        )

    if neutral_by_subcategory:
        write_csv(
            os.path.join(output_dir, "neutral_by_subcategory.csv"),
            neutral_by_subcategory,
            [
                "subcategory", "subcategory_label", "total_rows",
                "mention_count", "mention_rate",
                "recommendation_count", "recommendation_rate",
                "top1_count", "top1_rate",
                "raw_total_rows", "effective_total_rows",
                "valid_calls", "effective_n", "duplicate_call_rows",
                "conflicting_call_count", "conflicting_call_rows", "missing_identity_rows",
                "effective_mention_count", "effective_mention_rate",
                "independent_mention_rate",
                "effective_recommendation_count", "effective_recommendation_rate",
                "effective_top1_count", "effective_top1_rate",
            ],
        )

    if by_language:
        write_csv(
            os.path.join(output_dir, "by_language.csv"),
            by_language,
            [
                "lang", "lang_label", "neutral_rows",
                "mention_count", "mention_rate",
                "effective_denom", "effective_mention_count", "effective_mention_rate",
            ],
        )

    if opportunity:
        write_csv(
            os.path.join(output_dir, "opportunity.csv"),
            opportunity,
            [
                "subcategory", "subcategory_label",
                "sample_rows", "valid_calls", "effective_n", "n_runs", "n_engines",
                "duplicate_call_rows", "conflicting_call_count", "conflicting_call_rows",
                "missing_identity_rows", "visibility", "avg_rank", "gap_vs_portfolio",
                "gap_band", "confidence", "market_importance", "business_weight",
                "priority_basis", "data_quality_warning",
                "questions", "analyzed_rows", "opportunity_band", "priority", "action_hint",
            ],
        )

    if fanout:
        write_csv(
            os.path.join(output_dir, "fanout_prompts.csv"),
            fanout,
            ["fanout_query", "count", "last_seen"],
        )

    if citation_gap:
        write_csv(
            os.path.join(output_dir, "owned_citation_gap.csv"),
            citation_gap["rows"],
            ["url", "path", "status", "citation_count"],
        )

    with open(os.path.join(output_dir, "summary.json"), "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)

    output_names = [
        "category_cards.csv",
        "by_prompt.csv",
        "by_prompt_type.csv",
        "h2h_by_competitor.csv",
        "comp_only_by_competitor.csv",
        "summary.json",
    ]
    if neutral_by_subcategory:
        output_names.append("neutral_by_subcategory.csv")
    if by_language:
        output_names.append("by_language.csv")
    if opportunity:
        output_names.append("opportunity.csv")
    if stability_by_prompt:
        output_names.append("stability_by_prompt.csv")
    if formulation_agreement:
        output_names.append("formulation_agreement_by_intent.csv")
    if fanout_by_call:
        output_names.append("fanout_by_call.csv")
    if citations_by_call:
        output_names.append("citations_by_call.csv")
    if fanout:
        output_names.append("fanout_prompts.csv")
    if citation_gap:
        output_names.append("owned_citation_gap.csv")
    write_dashboard_manifest(
        parsed_path,
        raw_path,
        output_dir,
        output_names,
        trace_raw_path=trace_raw_path,
    )
    print(f"카테고리 중심 대시보드 집계 완료 → {output_dir}")


if __name__ == "__main__":
    main()
