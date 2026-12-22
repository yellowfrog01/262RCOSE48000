"""promptgen.signals — Stage 1 신호 추출 — keywords/리뷰/문의/실수요/전환/소셜 의도 로드, 수요·구매근접 가중.

02_generate_prompts.py 에서 분리(동작 불변). 엔트리포인트·main 은 02 에 남아 있다.
"""

import csv
import json
import math
import re
import subprocess
import sys
from datetime import date, datetime
from pathlib import Path
from typing import Dict, List, Optional

from value_axes import match_axis_id

from .settings import PIPELINE_DIR
from .brand_inputs import (
    flatten_tokens,
    get_brand_name_tokens,
    get_competitors,
    normalize_for_match,
)


# ──────────────────────────────────────────────────────────────────────
# Stage 1 — 신호 추출 골격 (spec v4 §2). 소스별 독립·결손 허용(§1-1).
#   각 함수는 데이터가 없으면 빈 결과를 반환해 나머지로 degrade 없이 동작한다.
#   ※ 네이버 API·형태소 분석은 Phase 1 범위 밖 — 후속 Phase에서 채운다.
# ──────────────────────────────────────────────────────────────────────

def is_longtail_phrase(phrase: str) -> bool:
    """롱테일 판정 휴리스틱: 조건(공백 구분 토큰)이 2개 이상이면 롱테일로 본다.

    스펙(§1-2 (b))상 롱테일=구체 조건이 붙은 표현. 형태소 분석 없이 토큰 수로 근사.
    """
    return len([t for t in re.split(r"\s+", phrase.strip()) if t]) >= 2


def load_intent_pool(brand_dir: Path, max_intents: int) -> List[Dict]:
    """keywords.json 을 intent_pool 대체로 읽는다(§2 STAGE 1, opt-in 경로).

    keywords.json 은 {군집코드: [키워드,...]} 형태(수동 큐레이션). 네이버 API가
    아니므로 검색량(source_volume)은 없다 → None. 각 군집을 의도 후보 1개로 본다.
    롱테일(조건 다수) 군집을 우선 채택하고 상위 max_intents 개만 남긴다.

    반환: [{intent_key, label, keywords, source_volume(None), is_longtail, intent_source}]
    데이터 없으면 [].
    """
    path = brand_dir / "keywords.json"
    if not path.exists():
        return []
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except Exception:
        return []
    if not isinstance(raw, dict):
        return []

    pool: List[Dict] = []
    for key, kws in raw.items():
        if not isinstance(kws, list):
            continue
        keywords = [str(k).strip() for k in kws if str(k).strip()]
        if not keywords:
            continue
        longtail = sum(1 for k in keywords if is_longtail_phrase(k)) >= max(1, len(keywords) // 2)
        pool.append({
            "intent_key": str(key),
            "label": str(key),
            "keywords": keywords,
            "source_volume": None,   # keywords.json 엔 볼륨 없음
            "is_longtail": longtail,
            "intent_source": "KEYWORD",
        })
    # 롱테일 우선(§5 2) → 키워드 많은 순 보조 정렬, 상위 max_intents 채택(§2-1 채택 상한)
    pool.sort(key=lambda d: (not d["is_longtail"], -len(d["keywords"])))
    return pool[: max(0, int(max_intents))]


def attach_keyword_demand(intent_pool: List[Dict], mined_intents: List[Dict]) -> List[Dict]:
    """#2: keywords.json 군집(볼륨 없음)에 실검색 수요(mined_intents)를 접지한다.

    각 mined 의도를 키워드가 가장 많이 겹치는 군집 1개에 귀속시켜 수요를 합산 →
    군집이 '존재'가 아니라 '수요 랭킹'을 갖게 되고, 이후 가중 배분이 가능해진다.
    매칭이 하나도 없거나 mined 데이터가 없으면 source_volume 을 건드리지 않는다
    (→ allocate_targets_weighted 가 균등으로 degrade, 현 동작 불변). 미매칭 군집은
    None 으로 남아 _coerce_int 에서 floor=1 이 되므로 배분에서 제외되지 않는다.
    """
    if not intent_pool or not mined_intents:
        return intent_pool
    norm_kws: List[set] = []
    for c in intent_pool:
        kws = {normalize_for_match(k) for k in c.get("keywords", [])}
        norm_kws.append({k for k in kws if len(k) >= 2})
    demand = [0] * len(intent_pool)
    for it in mined_intents:
        vol = int(it.get("source_volume") or 0)
        if vol <= 0:
            continue
        text = normalize_for_match(
            " ".join([str(it.get("label", ""))] + [str(s) for s in it.get("snippets", [])])
        )
        if not text:
            continue
        best_i, best_score = -1, 0
        for i, kws in enumerate(norm_kws):
            score = sum(1 for k in kws if k in text)
            if score > best_score:
                best_score, best_i = score, i
        if best_i >= 0:
            demand[best_i] += vol
    if not any(demand):
        return intent_pool  # 매칭 0 → 볼륨 미부여(균등 유지)
    for c, d in zip(intent_pool, demand):
        if d > 0:
            c["source_volume"] = d
    return intent_pool


def keyword_demand_weight(source_volume) -> int:
    """#2: 키워드 배분용 템퍼링 가중치. 원 수요(source_volume)는 보존하되,
    배분은 sqrt 압축(1 + isqrt)으로 '랭킹'만 반영해 승자독식·군집 기아를 막는다.
    큐레이션된 버킷(CAT/SYM/OBJ/SAF/BUY/ALT/CMP …)의 커버리지를 지키면서 실수요로 tilt.
    None(미접지)·0 → 1(균등 폴백). 예: 52→8, 9→4, 4→3, 1→2.
    """
    return 1 + math.isqrt(int(source_volume or 0))


def ground_axis_weights_with_demand(
    axes: List[Dict],
    signal_intents: List[Dict],
    explicit_axis_ids: Optional[set] = None,
) -> Dict[str, int]:
    """(#2 이식) 가치 축 weight 실측 접지 — 부스트 온리.

    keywords.json 군집·실수요(mined)·소셜 intent 를 match_axis_id 로 축에 귀속해
    축별 수요 점수(sqrt 템퍼링 합)를 만들고, 수요 상위 1/3 축의 weight 를 3 으로
    올린다. 내리지는 않는다 — 증거 없음 ≠ 수요 없음(미매칭 축은 기본 2 유지).
    brand_config.value_axis_weights 로 명시된 축은 건드리지 않는다(사람 판단 우선).
    수요 데이터가 없으면 빈 dict 반환, axes 불변(현 동작 그대로).

    이 weight 는 build_axis_cell_plan 의 priority 정렬로 들어가 ① 잔여 문항 배분과
    ② 경쟁 축 커버리지 선정(comp_axes 축소 시 어느 축이 살아남나)을 실측 수요로 정한다.
    """
    explicit = explicit_axis_ids or set()
    demand: Dict[str, int] = {}
    for it in signal_intents:
        text = " ".join([
            str(it.get("label") or ""),
            *[str(k) for k in (it.get("keywords") or [])[:5]],
            *[str(s) for s in (it.get("snippets") or [])[:2]],
        ])
        matched = match_axis_id(text, axes)
        if matched:
            demand[matched] = demand.get(matched, 0) + keyword_demand_weight(it.get("source_volume"))
    if not demand:
        return {}
    ranked = sorted(demand, key=lambda a: -demand[a])
    top = max(1, (len(axes) + 2) // 3)  # 축 수 기준 상위 1/3 만 부스트
    boosted = set(ranked[:top]) - explicit
    for axis in axes:
        if axis["id"] in boosted:
            axis["weight"] = 3
    return demand


# ── #4 구매근접(funnel/value_score) — 배분 가중 + prompts 메타 활성화 ──
# value_score 규약(예시 코퍼스 코퍼스): 1=정보탐색 … 5=구매직전. funnel_stage: EXPLORE/COMPARE/VERIFY/PURCHASE.
FUNNEL_PROXIMITY = {"EXPLORE": 0.8, "COMPARE": 1.0, "VERIFY": 1.15, "PURCHASE": 1.4}

# NEUTRAL subcategory / keywords 군집코드 → (funnel_stage, value_score) 근사(명시값 없을 때).
SUBCAT_FUNNEL = {
    "DEC": ("PURCHASE", 5), "PRC": ("PURCHASE", 4), "BUY": ("PURCHASE", 5),
    "TRUST": ("VERIFY", 4), "OBJ": ("VERIFY", 4), "SAF": ("VERIFY", 4), "BRD": ("VERIFY", 4),
    "ATTR": ("COMPARE", 3), "USE": ("COMPARE", 3), "ALT": ("COMPARE", 3),
    "CMP": ("COMPARE", 3), "COM": ("COMPARE", 3),
    "CAT": ("EXPLORE", 2), "SYM": ("EXPLORE", 2), "TREND": ("EXPLORE", 2), "GEN": ("EXPLORE", 1),
}


def _value_score_to_proximity(v) -> Optional[float]:
    try:
        if v in (None, ""):
            return None
        x = max(1.0, min(5.0, float(v)))
        return 0.7 + 0.15 * (x - 1)   # 1→0.7 … 5→1.3
    except Exception:
        return None


def purchase_proximity(intent: Dict) -> float:
    """구매근접 배수(#4). 명시 value_score → funnel_stage → subcategory/군집코드 순으로
    결정하고, 아무 근거도 없으면 1.0(중립·비파괴). 구매에 가까운 의도일수록 가중↑."""
    p = _value_score_to_proximity(intent.get("value_score"))
    if p is not None:
        return p
    fs = str(intent.get("funnel_stage") or intent.get("purchase_stage") or "").upper()
    if fs in FUNNEL_PROXIMITY:
        return FUNNEL_PROXIMITY[fs]
    code = str(intent.get("subcategory") or intent.get("intent_key") or "").upper()
    fv = SUBCAT_FUNNEL.get(code)
    return FUNNEL_PROXIMITY[fv[0]] if fv else 1.0


def infer_funnel_meta(subcategory: str, intent: Optional[Dict] = None):
    """prompts.csv 메타용 (funnel_stage, value_score). 명시값 우선, 없으면 subcategory 근사.
    미상이면 ('', '') → 빈칸(비파괴). '스키마엔 있으나 미사용'이던 필드를 실제로 채운다."""
    if intent:
        vs = intent.get("value_score")
        fs = str(intent.get("funnel_stage") or intent.get("purchase_stage") or "").upper()
        if fs in FUNNEL_PROXIMITY and vs not in (None, ""):
            return fs, str(vs)
    fv = SUBCAT_FUNNEL.get(str(subcategory or "").upper())
    return (fv[0], str(fv[1])) if fv else ("", "")


def demand_proximity_items(intents: List[Dict], key_field: str = "intent_key") -> List[Dict]:
    """demand × 구매근접(#4) × 신선도(recency) × 추세(trend) 를 정수 가중으로 결합.
    allocate_targets_weighted 용 items 반환. ×100 으로 소수 해상도 보존.

    네 축이 각각 다른 질문에 답한다:
      demand   (source_volume) — 얼마나 많이 찾는가        [실검색 수요 마이닝]
      proximity(funnel/value)  — 구매에 얼마나 가까운가     [#4]
      recency  (published_at)  — 얼마나 최근에 언급됐는가   [소셜 마이닝, 반감기 감쇠]
      trend    (momentum)      — 수요가 느는 중인가         [네이버 데이터랩 추세]
    미상 축은 배수 1.0 → 해당 축이 없을 때 동작 불변(비파괴)."""
    out: List[Dict] = []
    for it in intents:
        demand = max(1, _coerce_int(it.get("source_volume"), 1))
        recency = float(it.get("recency") or 1.0)
        trend = float(it.get("trend") or 1.0)
        weight = max(1, int(round(demand * purchase_proximity(it) * recency * trend * 100)))
        out.append({key_field: it[key_field], "weight": weight})
    return out


SIGNAL_TEXT_FIELDS = [
    "text", "content", "body", "review", "review_text", "question", "inquiry",
    "message", "comment", "summary", "title", "answer",
]

SIGNAL_TOPIC_FIELDS = ["topic", "type", "category", "subcategory", "label", "tag", "intent", "barrier"]

SIGNAL_PRODUCT_FIELDS = ["product", "product_name", "sku", "item", "line"]

SIGNAL_VOLUME_FIELDS = ["volume", "count", "source_volume", "frequency", "freq", "n"]


def _first_nonempty(row: Dict, fields: List[str]) -> str:
    for f in fields:
        v = row.get(f)
        if v not in (None, ""):
            return str(v).strip()
    return ""


def _coerce_int(value, default: int = 1) -> int:
    try:
        if value in (None, ""):
            return default
        return max(1, int(float(str(value).replace(",", ""))))
    except Exception:
        return default


def _row_text(row: Dict) -> str:
    parts = []
    for f in SIGNAL_TEXT_FIELDS:
        v = row.get(f)
        if v not in (None, ""):
            parts.append(str(v).strip())
    if not parts:
        # 알 수 없는 스키마여도 문자열 값 중 긴 값들을 최대 3개까지 합쳐 사용.
        values = [str(v).strip() for v in row.values() if isinstance(v, str) and str(v).strip()]
        values.sort(key=len, reverse=True)
        parts = values[:3]
    text = " / ".join(dict.fromkeys(p for p in parts if p))
    text = re.sub(r"https?://\S+", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text[:500]


def _load_signal_rows_from_json(path: Path) -> List[Dict]:
    try:
        raw = json.load(open(path, "r", encoding="utf-8"))
    except Exception:
        return []
    if isinstance(raw, list):
        items = raw
    elif isinstance(raw, dict):
        # {"reviews": [...]} / {"items": [...]} 형태 우선, 아니면 value list를 펼친다.
        items = []
        for key in ("reviews", "inquiries", "items", "data", "rows"):
            if isinstance(raw.get(key), list):
                items = raw[key]
                break
        if not items:
            for k, v in raw.items():
                if isinstance(v, list):
                    for item in v:
                        if isinstance(item, dict):
                            item = {**item, "topic": item.get("topic") or k}
                        items.append(item)
    else:
        return []

    rows: List[Dict] = []
    for item in items:
        if isinstance(item, dict):
            rows.append(item)
        elif isinstance(item, str) and item.strip():
            rows.append({"text": item.strip()})
    return rows


def load_signal_rows(brand_dir: Path, filenames: List[str]) -> List[Dict]:
    rows: List[Dict] = []
    for name in filenames:
        path = brand_dir / name
        if not path.exists():
            continue
        if path.suffix.lower() == ".csv":
            try:
                with open(path, "r", encoding="utf-8-sig", newline="") as f:
                    rows.extend(dict(r) for r in csv.DictReader(f))
            except Exception:
                continue
        elif path.suffix.lower() == ".json":
            rows.extend(_load_signal_rows_from_json(path))
    return rows


def auto_build_customer_signal_csvs(brand_path: Path, brand_dir: Path) -> None:
    """Refresh reviews.csv/inquiries.csv from raw customer exports when present."""
    raw_dir = brand_dir / "customer_signals"
    raw_names = ("raw_reviews.csv", "raw_reviews.json", "raw_inquiries.csv", "raw_inquiries.json")
    if not any((raw_dir / name).exists() for name in raw_names):
        return

    script = PIPELINE_DIR / "tools" / "build_customer_signals.py"
    if not script.exists():
        print(f"  ⚠️ 고객신호 전처리 스크립트 없음: {script}")
        return

    print("\n[Customer Signals] raw 리뷰/문의 → reviews.csv/inquiries.csv 갱신", flush=True)
    try:
        subprocess.run(
            [sys.executable, str(script), "--brand", str(brand_path)],
            check=True,
        )
    except Exception as exc:
        print(f"  ⚠️ 고객신호 전처리 실패 — 기존 reviews.csv/inquiries.csv 사용: {exc}")


def strip_mention_terms(text: str, terms: List[str]) -> str:
    out = text
    for term in sorted({t for t in terms if t}, key=len, reverse=True):
        if len(term) < 2:
            continue
        out = re.sub(re.escape(term), "", out, flags=re.IGNORECASE)
    out = re.sub(r"\s+", " ", out).strip(" ,./-")
    return out


def infer_signal_subcategory(text: str, source: str = "REVIEW") -> str:
    t = text.lower()
    if any(k in t for k in ["가격", "비싸", "저렴", "가성비", "할인", "만원", "원대", "price"]):
        return "PRC"
    if any(k in t for k in ["출근", "여행", "선물", "회사", "운동", "휴대", "가족", "아침", "저녁"]):
        return "USE"
    if any(k in t for k in ["하나만", "딱 하나", "베스트", "고른다면", "입문"]):
        return "DEC"
    if any(k in t for k in ["홍조", "건조", "각질", "자극", "따가", "눈 시림", "트러블", "민감"]):
        return "SYM"
    if any(k in t for k in ["요즘", "인기", "많이", "틱톡", "인스타", "트렌드", "최근"]):
        return "TREND"
    if any(k in t for k in ["백탁", "색", "컬러", "향", "끈적", "보습", "성분", "제형", "발림", "흡수"]):
        return "ATTR"
    if any(k in t for k in ["인증", "정품", "재구매", "실패", "믿", "후회", "만족"]):
        return "TRUST"
    return "TRUST" if source == "REVIEW" else "ATTR"


def infer_inquiry_barrier(text: str) -> str:
    t = text.lower()
    if any(k in t for k in ["배송", "발송", "도착", "며칠", "언제 와", "delivery"]):
        return "DELIVERY"
    if any(k in t for k in ["교환", "반품", "환불", "취소", "return", "refund"]):
        return "RETURN"
    if any(k in t for k in ["정품", "가품", "공식", "어디서", "구매처", "authentic"]):
        return "AUTHENTIC"
    if any(k in t for k in ["사용기한", "유통기한", "개봉", "보관", "storage"]):
        return "CARE"
    if any(k in t for k in ["자극", "민감", "알러지", "알레르기", "눈 시림", "따가"]):
        return "SENSITIVITY"
    if any(k in t for k in ["색상", "컬러", "호수", "톤", "shade"]):
        return "SHADE"
    if any(k in t for k in ["인증", "비건", "크루얼티", "b corp", "peta"]):
        return "CERTIFICATION"
    return "QUESTION"


# 고객 문의에서 온 글이 전화번호·주민번호·이메일을 품고 있으면 질문 힌트로 쓰지 않는다.
# 문의 요약(ops/inquiry_summary.py)은 이미 걸러서 쓰지만, 2차 방어로 여기서도 건너뛴다.
_PERSONAL_PATTERN_RE = re.compile(
    r"(?<!\d)(?:\+82[-.\s]?0?1[016789]|01[016789])[-.\s]?\d{3,4}[-.\s]?\d{4}(?!\d)"
    r"|(?<!\d)0(?:2|[3-6][1-5]|70)[-.)\s]\s?\d{3,4}[-.\s]\d{4}(?!\d)"
    r"|(?<!\d)\d{6}(?:\s*[-–—]\s*|\s+)[1-8][\d*]{6}(?![\d*])"
    r"|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"
)


def looks_personal(text: str) -> bool:
    return bool(_PERSONAL_PATTERN_RE.search(text or ""))


def load_signal_intents(
    brand_dir: Path,
    brand: Dict,
    source: str,
    max_intents: int,
    competitors: Optional[List[Dict]] = None,
) -> List[Dict]:
    filenames = ["reviews.json", "reviews.csv"] if source == "REVIEW" else [
        "inquiries.json", "inquiries.csv", "customer_inquiries.json", "customer_inquiries.csv"
    ]
    rows = load_signal_rows(brand_dir, filenames)
    if not rows:
        return []

    competitors = competitors or get_competitors(brand)
    blocked_terms = get_brand_name_tokens(brand) + flatten_tokens(competitors)
    grouped: Dict[str, Dict] = {}
    for idx, row in enumerate(rows):
        text_raw = _row_text(row)
        if not text_raw:
            continue
        if source == "INQUIRY" and looks_personal(text_raw):
            continue
        neutral_text = strip_mention_terms(text_raw, blocked_terms)
        if len(neutral_text) < 6:
            neutral_text = text_raw
        topic = _first_nonempty(row, SIGNAL_TOPIC_FIELDS)
        product = _first_nonempty(row, SIGNAL_PRODUCT_FIELDS)
        volume = _coerce_int(_first_nonempty(row, SIGNAL_VOLUME_FIELDS), 1)
        subcategory = infer_signal_subcategory(neutral_text, source)
        barrier = infer_inquiry_barrier(neutral_text) if source == "INQUIRY" else ""
        key = normalize_for_match(topic or barrier or product or subcategory or f"{source}-{idx+1}")
        if not key:
            key = f"{source}-{idx+1}"
        if key not in grouped:
            grouped[key] = {
                "intent_key": key,
                "label": topic or barrier or product or subcategory,
                "snippets": [],
                "source_volume": 0,
                "is_longtail": False,
                "intent_source": source,
                "subcategory": subcategory,
                "barrier_key": barrier,
            }
        g = grouped[key]
        g["source_volume"] += volume
        if neutral_text and neutral_text not in g["snippets"]:
            g["snippets"].append(neutral_text[:220])
        if is_longtail_phrase(neutral_text):
            g["is_longtail"] = True

    intents = [g for g in grouped.values() if g["snippets"]]
    intents.sort(key=lambda d: (-int(d.get("source_volume") or 0), d.get("label", "")))
    return intents[: max(0, int(max_intents))]


def load_mined_intents(
    brand_dir: Path,
    brand: Dict,
    max_intents: int,
    competitors: Optional[List[Dict]] = None,
) -> List[Dict]:
    """mined_intents.json (intent_mining 산출물, opt-in) 을 신호 intent 형태로 로드.

    실제 웹 검색·질문에서 채굴한 실수요 의도. member_count 를 source_volume(수요 가중)으로
    쓴다. 파일이 없으면 [] → 현 동작 불변(폴백). load_signal_intents 와 동일한 반환 형태라
    축 스니펫 귀속(snippets_by_axis)이 수요순으로 소비한다. 브랜드·경쟁사명은 스트립(중립 불변식).

    생성(무 API 정상경로 밖, opt-in): `pipeline/tools/mine_intents_to_brand.py <brand_dir> --yes`.
    """
    path = brand_dir / "mined_intents.json"
    if not path.exists():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return []
    raw = data.get("intents", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
    competitors = competitors or get_competitors(brand)
    blocked_terms = get_brand_name_tokens(brand) + flatten_tokens(competitors)
    grouped: Dict[str, Dict] = {}
    for idx, it in enumerate(raw):
        if not isinstance(it, dict):
            continue
        canonical = str(it.get("canonical") or "").strip()
        example = str(it.get("example") or canonical).strip()
        base_text = example or canonical
        if not base_text:
            continue
        neutral_text = strip_mention_terms(base_text, blocked_terms)
        if len(neutral_text) < 6:
            neutral_text = base_text
        volume = _coerce_int(it.get("member_count"), 1)
        key = normalize_for_match(canonical or example) or f"MINED-{idx + 1}"
        if key not in grouped:
            grouped[key] = {
                "intent_key": key,
                "label": canonical or example,
                "snippets": [],
                "source_volume": 0,
                "is_longtail": False,
                "intent_source": "MINED",
                # #4: 문구별 subcategory 추론(가격·구매 문구가 구매근접 가중을 받게). 미상 폴백 CAT.
                "subcategory": infer_signal_subcategory(neutral_text, "MINED") or "CAT",
                "barrier_key": "",
            }
        g = grouped[key]
        g["source_volume"] += volume
        if neutral_text and neutral_text not in g["snippets"]:
            g["snippets"].append(neutral_text[:220])
        if is_longtail_phrase(neutral_text):
            g["is_longtail"] = True
    intents = [g for g in grouped.values() if g["snippets"]]
    intents.sort(key=lambda d: (-int(d.get("source_volume") or 0), d.get("label", "")))
    return intents[: max(0, int(max_intents))]


def load_switch_intents(
    brand_dir: Path,
    brand: Dict,
    max_intents: int,
    competitors: Optional[List[Dict]] = None,
) -> List[Dict]:
    """switch_language.json(경쟁 비교·전환 언어 마이닝 산출물, opt-in) → 전환 트리거 intent(#5).

    실제 소비자가 경쟁 제품을 비교/대안 탐색/전환할 때 든 진짜 이유(가격·소음·효과·편의 등).
    파일이 없으면 [] → 현 동작 불변(정적 few-shot). mined_intents.json 과 동형 스키마.
    브랜드·경쟁사명은 스트립 — '이유'만 남겨 어느 대상 경쟁사 배치에도 재사용 가능하게.

    생성(무 API 정상경로 밖, opt-in):
        `pipeline/tools/mine_switch_language_to_brand.py <brand_dir> --yes`
    """
    path = brand_dir / "switch_language.json"
    if not path.exists():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return []
    raw = data.get("intents", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
    competitors = competitors or get_competitors(brand)
    blocked = get_brand_name_tokens(brand) + flatten_tokens(competitors)
    out: List[Dict] = []
    for idx, it in enumerate(raw):
        if not isinstance(it, dict):
            continue
        base = str(it.get("example") or it.get("canonical") or "").strip()
        if not base:
            continue
        reason = strip_mention_terms(base, blocked)
        if len(reason) < 4:
            reason = base
        out.append({
            "intent_key": normalize_for_match(str(it.get("canonical") or base)) or f"SWITCH-{idx + 1}",
            "label": str(it.get("canonical") or base),
            "snippets": [reason[:160]],
            "source_volume": _coerce_int(it.get("member_count"), 1),
            "intent_source": "SWITCH",
        })
    out.sort(key=lambda d: -int(d.get("source_volume") or 0))
    return out[: max(0, int(max_intents))]


def _parse_date(v):
    if not v:
        return None
    try:
        return datetime.strptime(str(v).strip()[:10], "%Y-%m-%d").date()
    except Exception:
        return None


def recency_weight(published_at, asof=None, half_life_days: float = 14.0) -> float:
    """게시일 → 신선도 배수(0<w≤1). 반감기 지수감쇠(기본 14일: 2주면 절반). 소셜·최신 신호가
    최근일수록 질문·콘텐츠에서 위로 오르게. 파싱 실패/미상이면 1.0(비파괴)."""
    pub = _parse_date(published_at)
    if pub is None:
        return 1.0
    ref = asof if isinstance(asof, date) else datetime.now().date()
    days = max(0.0, float((ref - pub).days))
    return float(0.5 ** (days / max(1e-6, half_life_days)))


def load_social_intents(
    brand_dir: Path,
    brand: Dict,
    max_intents: int,
    competitors: Optional[List[Dict]] = None,
    asof=None,
    half_life_days: float = 14.0,
) -> List[Dict]:
    """social_intents.json(소셜·최신 신호 마이닝 산출물, opt-in) → 신선도 가중 intent.

    유튜브 자막·네이버(블로그·카페·지식iN)·SNS 등에서 캔 최신 소셜 언어. 없으면 [](폴백).
    member_count=수요, published_at→신선도(recency, 반감기 감쇠). 브랜드·경쟁사명 스트립(중립 불변식).
    demand_proximity_items 가 recency 를 곱해 '최근·파급력 큰' 신호를 자동으로 위로 올린다(교수 요구=최신성).
    mined/switch 와 동형 스키마라 축 스니펫 귀속(snippets_by_axis)이 그대로 소비.

    생성(무 API 정상경로 밖, opt-in):
        `pipeline/tools/mine_social_to_brand.py <brand_dir> --yes`  (네이버 키·유튜브 자막)
    """
    path = brand_dir / "social_intents.json"
    if not path.exists():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return []
    raw = data.get("intents", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
    competitors = competitors or get_competitors(brand)
    blocked = get_brand_name_tokens(brand) + flatten_tokens(competitors)
    out: List[Dict] = []
    for idx, it in enumerate(raw):
        if not isinstance(it, dict):
            continue
        base = str(it.get("canonical") or it.get("text") or it.get("example") or "").strip()
        if not base:
            continue
        neutral = strip_mention_terms(base, blocked)
        if len(neutral) < 4:
            neutral = base
        out.append({
            "intent_key": normalize_for_match(base) or f"SOCIAL-{idx + 1}",
            "label": base,
            "snippets": [neutral[:200]],
            "source_volume": _coerce_int(it.get("member_count"), 1),
            "is_longtail": is_longtail_phrase(neutral),
            "intent_source": "SOCIAL",
            "subcategory": infer_signal_subcategory(neutral, "SOCIAL"),
            "recency": recency_weight(it.get("published_at"), asof, half_life_days),
            "platform": str(it.get("platform") or ""),
        })
    # 수요 × 신선도 순(최근·파급력 큰 것 우선)
    out.sort(key=lambda d: -(int(d.get("source_volume") or 1) * float(d.get("recency") or 1.0)))
    return out[: max(0, int(max_intents))]

