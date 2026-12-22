"""promptgen.trend_vocab — 검색어 추세·실검색량 접지, 가중 배분, 결정 장벽(barrier), 리뷰 어휘 뱅크, 불만/전환 힌트 블록.

02_generate_prompts.py 에서 분리(동작 불변). 엔트리포인트·main 은 02 에 남아 있다.
"""

import csv
import json
import math
import re
from collections import Counter
from datetime import date, datetime
from pathlib import Path
from typing import Dict, List, Optional

from .fewshots import GENERIC_BARRIER_TEMPLATES
from .clinic import CLINIC_BARRIER_TEMPLATES, is_clinic
from .brand_inputs import allocate_targets_to, normalize_for_match
from .signals import _coerce_int, _parse_date, keyword_demand_weight, load_signal_intents


# ── 네이버 검색어 추세(모멘텀) — '지금 뜨는' 의도에 배분 가중 ──────────────────
# recency 와 혼동 금지: recency 는 "언제 쓰인 말인가"(글의 게시일), trend 는 "수요가
# 느는 중인가"(검색량 추세). 최근에 한 번 언급됐지만 수요는 꺼지는 중인 말과, 조용히
# 계속 늘고 있는 말을 구분하려면 두 축이 다 필요하다.
TREND_MIN_MULTIPLIER = 0.6   # 하락 키워드도 완전히 죽이진 않는다(커버리지 보호)

TREND_MAX_MULTIPLIER = 1.6   # 상승 키워드 승자독식 방지

TREND_MAX_AGE_DAYS = 45      # 이보다 오래된 추세 파일은 '최신'이 아니므로 쓰지 않는다


def trend_multiplier(momentum) -> float:
    """모멘텀(최근/기준 비) → 배분 배수. sqrt 압축 후 클램프.

    keyword_demand_weight 의 sqrt 템퍼링과 같은 철학 — 순위는 반영하되 배수는 눌러서
    한 키워드가 배분을 독식하거나 하락 키워드가 0 이 되는 걸 막는다.
    예: 2.0→1.41, 1.5→1.22, 1.0→1.0, 0.5→0.71, 0.25→0.6(하한).
    미상/이상치는 1.0(비파괴)."""
    try:
        m = float(momentum)
    except (TypeError, ValueError):
        return 1.0
    if not (m > 0) or m != m or m in (float("inf"), float("-inf")):
        return 1.0
    return max(TREND_MIN_MULTIPLIER, min(TREND_MAX_MULTIPLIER, math.sqrt(m)))


def load_trend_signals(brand_dir: Path, asof=None, max_age_days: int = TREND_MAX_AGE_DAYS) -> Dict[str, float]:
    """trend_signals.json(네이버 데이터랩 추세, opt-in) → {정규화 키워드: 배수}.

    없거나 파싱 실패면 {}(폴백 → 현 동작 불변). 파일이 max_age_days 보다 오래되면
    **쓰지 않는다** — 석 달 전 추세로 '최신 수요'를 주장하는 게 더 나쁜 거짓이라서다.

    생성(무 API 정상경로 밖, opt-in):
        `pipeline/tools/mine_trends_to_brand.py <brand_dir> --yes`  (네이버 키)
    """
    path = brand_dir / "trend_signals.json"
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    ref = asof if isinstance(asof, date) else datetime.now().date()
    stamped = _parse_date(data.get("asof"))
    if stamped is not None and (ref - stamped).days > max(1, int(max_age_days)):
        print(f"  ⚠️  trend_signals.json 이 {(ref - stamped).days}일 전 — 추세 가중 건너뜀"
              f" (재수집: pipeline/tools/mine_trends_to_brand.py)")
        return {}
    out: Dict[str, float] = {}
    for t in (data.get("trends") or []):
        if not isinstance(t, dict):
            continue
        key = normalize_for_match(str(t.get("keyword") or ""))
        if len(key) >= 2:
            out[key] = trend_multiplier(t.get("momentum"))
    return out


def load_keyword_volumes(brand_dir: Path, asof=None, max_age_days: int = 60) -> Dict[str, int]:
    """keyword_volumes.json(검색광고 키워드도구, opt-in) → {정규화 키워드: 월간 검색수}.

    데이터랩과 달리 **절대 검색수**다(PC+모바일 합). 없거나 60일 넘게 묵으면 {}(비파괴).
    검색량은 월 단위로 갱신되므로 신선도 창을 추세(45일)보다 넉넉히 잡는다.

    생성(무 API 정상경로 밖, opt-in):
        `pipeline/tools/mine_keyword_volume_to_brand.py <brand_dir> --yes`
    """
    path = brand_dir / "keyword_volumes.json"
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    ref = asof if isinstance(asof, date) else datetime.now().date()
    stamped = _parse_date(data.get("asof"))
    if stamped is not None and (ref - stamped).days > max(1, int(max_age_days)):
        print(f"  ⚠️  keyword_volumes.json 이 {(ref - stamped).days}일 전 — 검색량 접지 건너뜀")
        return {}
    out: Dict[str, int] = {}
    for k in (data.get("keywords") or []):
        if not isinstance(k, dict):
            continue
        key = normalize_for_match(str(k.get("keyword") or ""))
        vol = _coerce_int(k.get("total"), 0)
        if len(key) >= 2 and vol > 0:
            out[key] = max(out.get(key, 0), vol)
    return out


def attach_search_volume(intents: List[Dict], volume_map: Dict[str, int]) -> List[Dict]:
    """의도에 실검색량을 접지한다.

    매칭 규칙이 두 갈래인 이유(실측에서 드러난 함정):
      · keywords 목록을 가진 의도(keywords.json 군집)는 **정확 일치**로만 맞춘다.
        부분문자열로 맞추면 '케겔운동' 같은 고볼륨 일반어가 CAT·GEN·ALT·CMP·COM 에
        전부 걸려 모든 군집이 같은 볼륨을 받고 군집 구분력이 사라진다(실측 확인).
      · 자유 텍스트 의도(mined/social — label·snippets)는 키워드 목록이 없으므로
        부분문자열로 맞춘다. 대신 2글자짜리 과대매칭을 막으려 4자 이상만 본다.

    · search_volume: 실측 그대로 보존(리포트에 원 수치를 쓰기 위해).
    · source_volume: keyword_demand_weight 로 sqrt 압축. 실볼륨(예 19,770)을 배분에
      날것으로 넣으면 한 군집이 독식하고 나머지가 굶는다(19,770→141, 100→11).
    · **미접지 의도는 접지된 것들의 중앙값**을 받는다. 볼륨을 모른다는 건 수요가 0 이라는
      뜻이 아닌데, 1 로 두면 96배 격차가 나 그 군집은 질문을 사실상 못 받는다(실측 확인).
      모르면 중간 — 가정이 가장 적은 선택. 접지가 하나도 없으면 전부 손대지 않는다(비파괴).
    """
    if not intents or not volume_map:
        return intents
    grounded: List[Dict] = []
    for it in intents:
        own_kws = [normalize_for_match(str(k)) for k in (it.get("keywords") or [])]
        own_kws = [k for k in own_kws if len(k) >= 2]
        if own_kws:
            hits = [volume_map[k] for k in own_kws if k in volume_map]
        else:
            text = normalize_for_match(" ".join(
                [str(it.get("label", ""))] + [str(s) for s in (it.get("snippets") or [])]
            ))
            hits = [v for kw, v in volume_map.items() if len(kw) >= 4 and kw in text] if text else []
        if hits:
            vol = max(hits)
            it["search_volume"] = vol
            it["source_volume"] = keyword_demand_weight(vol)
            grounded.append(it)
    if not grounded:
        return intents
    tempered = sorted(int(g["source_volume"]) for g in grounded)
    n = len(tempered)
    # 짝수개일 때 위쪽 값을 집으면 미접지가 접지 다수보다 후해진다 → 정식 중앙값(두 중앙의 평균).
    median = tempered[n // 2] if n % 2 else (tempered[n // 2 - 1] + tempered[n // 2]) // 2
    for it in intents:
        # "이 호출에서 직접 매칭 안 됨" ≠ "수요 정보가 아예 없음" — mined/social 은
        # member_count, intent_pool 은 attach_keyword_demand 로 이미 실측 source_volume 을
        # 받아둔 경우가 흔하다. 그런 값을 이 함수만의 중앙값으로 덮으면(회귀 확인:
        # keyword_volumes.json 미커버 시 실측 신호가 무관한 중앙값에 지워짐) 앞 단계
        # 접지가 무의미해진다. 진짜 미접지(source_volume 자체가 없음)만 중간값으로 채운다.
        if not it.get("source_volume"):
            it["source_volume"] = median          # 모르면 중간(기아 방지)
            it["volume_source"] = "median_fallback"
    return intents


def attach_trend_momentum(intents: List[Dict], trend_map: Dict[str, float]) -> List[Dict]:
    """의도에 추세 배수를 붙인다 — 의도 텍스트에 등장하는 추세 키워드들의 최대 배수.

    최대(평균 아님): 한 의도가 여러 키워드를 담을 때 '가장 뜨는 키워드 하나'가 그 의도를
    끌어올리게 한다. 평균은 함께 묶인 미지근한 키워드가 신호를 희석한다.
    매칭 0 이면 trend 를 붙이지 않는다 → demand_proximity_items 에서 1.0(비파괴).
    """
    if not intents or not trend_map:
        return intents
    for it in intents:
        text = normalize_for_match(" ".join(
            [str(it.get("label", ""))]
            + [str(s) for s in (it.get("snippets") or [])]
            + [str(k) for k in (it.get("keywords") or [])]
        ))
        if not text:
            continue
        hits = [mult for kw, mult in trend_map.items() if kw in text]
        if hits:
            it["trend"] = max(hits)
    return intents


def allocate_targets_weighted(
    total: int,
    items: List[Dict],
    *,
    key_field: str = "intent_key",
    weight_field: str = "source_volume",
) -> Dict[str, int]:
    if total <= 0 or not items:
        return {}
    weights = [max(0, _coerce_int(item.get(weight_field), 1)) for item in items]
    if sum(weights) <= 0:
        return allocate_targets_to(total, [str(item[key_field]) for item in items])
    raw = [total * w / sum(weights) for w in weights]
    alloc = [math.floor(v) for v in raw]
    remainder = total - sum(alloc)
    order = sorted(range(len(items)), key=lambda i: (raw[i] - alloc[i]), reverse=True)
    for i in order[:remainder]:
        alloc[i] += 1
    return {str(item[key_field]): n for item, n in zip(items, alloc)}


def source_prompt_count(settings: Dict, key: str, intents: List[Dict], total: int, default_ratio: float) -> int:
    if not intents or total <= 0:
        return 0
    if key in settings:
        return max(0, min(total, int(settings.get(key) or 0)))
    return max(1, min(total, round(total * default_ratio)))


def load_barriers(brand: Dict, brand_dir: Optional[Path] = None) -> List[Dict]:
    """REASSURANCE 원료(barrier_set, §4-3). 우선순위로 소스 선택:

      1) inquiries.csv/json (실제 문의 기반) → INQUIRY
      2) brand_config.reassurance_barriers / inquiry_barriers → INQUIRY
      3) 없으면 범용 템플릿 폴백 → TEMPLATE

    반환: [{barrier_key, example, source}]
    """
    if brand_dir:
        inquiry_intents = load_signal_intents(brand_dir, brand, "INQUIRY", 24)
        out_from_file = []
        for i, it in enumerate(inquiry_intents):
            key = it.get("barrier_key") or it.get("label") or f"B{i+1}"
            example = "; ".join(it.get("snippets", [])[:3])
            if example:
                out_from_file.append({
                    "barrier_key": str(key),
                    "example": example,
                    "source": "INQUIRY",
                    "source_volume": it.get("source_volume"),
                    "is_longtail": it.get("is_longtail", False),
                })
        if out_from_file:
            return out_from_file

    raw = brand.get("reassurance_barriers")
    if not raw:
        raw = brand.get("inquiry_barriers")
    out: List[Dict] = []
    if isinstance(raw, list) and raw:
        for i, b in enumerate(raw):
            if isinstance(b, dict):
                key = str(b.get("type") or b.get("key") or f"B{i+1}").strip()
                example = str(b.get("example") or b.get("desc") or b.get("text") or "").strip()
            else:
                key = f"B{i+1}"
                example = str(b).strip()
            if example:
                out.append({"barrier_key": key, "example": example, "source": "INQUIRY"})
        if out:
            return out
    # 폴백 — 병원은 쇼핑 장벽(배송·AS·정품) 대신 병원 장벽(예약·비용 안내·상담·사후 관리·위치)
    templates = CLINIC_BARRIER_TEMPLATES if is_clinic(brand) else GENERIC_BARRIER_TEMPLATES
    return [
        {"barrier_key": k, "example": ex, "source": "TEMPLATE"}
        for k, ex in templates
    ]


# 리뷰 어휘를 축(axis)으로 버킷하는 시드. 매칭 안 되는 어휘는 "전체"에만 쌓인다.
# "전체"는 산업 무관 빈도 랭킹이라 어떤 브랜드에도 동작(축 버킷은 보너스).
VOCAB_AXIS_SEEDS: Dict[str, List[str]] = {
    "소재": ["소재", "원단", "라텍스", "메모리폼", "폼", "면", "코튼", "극세사", "텐셀",
             "구스", "거위털", "스프링", "가죽", "실리콘", "성분"],
    "핏":   ["핏", "사이즈", "두께", "높이", "탄성", "쿠션", "무게", "두툼", "얇", "탄탄"],
    "기능": ["통풍", "항균", "온도", "냉감", "흡수", "세탁", "관리", "내구", "지지",
             "교정", "자세", "수면", "숙면", "보습", "진정"],
    "만족": ["만족", "추천", "가성비", "품질", "편안", "불편", "후회", "재구매", "배송", "가격"],
}


# 형태소 근사 폴백에서 떼어낼 흔한 조사/어미(1회 적용, §2 형태소 분석 부재 시).
_TRAILING_JOSA = (
    "으로", "처럼", "보다", "에서", "한테", "에게", "까지", "부터", "이라", "라고",
    "은", "는", "이", "가", "을", "를", "에", "의", "도", "로", "과", "와", "만", "랑", "야",
)


def _strip_josa(token: str) -> str:
    for j in _TRAILING_JOSA:
        if len(token) > len(j) + 1 and token.endswith(j):
            return token[: -len(j)]
    return token


def _read_review_texts(brand_dir: Path) -> List[str]:
    """reviews.json / reviews.csv 에서 리뷰 본문 문자열 리스트를 뽑는다. 결손 허용."""
    texts: List[str] = []
    pj = brand_dir / "reviews.json"
    if pj.exists():
        try:
            with open(pj, "r", encoding="utf-8") as f:
                raw = json.load(f)
            items = raw if isinstance(raw, list) else raw.get("reviews", []) if isinstance(raw, dict) else []
            for it in items:
                if isinstance(it, str):
                    texts.append(it)
                elif isinstance(it, dict):
                    for k in ("text", "content", "review", "body", "comment"):
                        if it.get(k):
                            texts.append(str(it[k]))
                            break
        except Exception:
            pass
    pc = brand_dir / "reviews.csv"
    if pc.exists():
        try:
            with open(pc, "r", encoding="utf-8") as f:
                reader = csv.DictReader(f)
                cols = reader.fieldnames or []
                pref = [c for c in cols if c.lower() in ("text", "content", "review", "body", "comment")]
                for r in reader:
                    if pref:
                        texts.append(str(r.get(pref[0], "")))
                    elif cols:
                        texts.append(str(r.get(cols[0], "")))
        except Exception:
            pass
    return [t for t in texts if t and t.strip()]


def _content_words(texts: List[str]) -> "Counter":
    """리뷰 본문 → 내용어 빈도. kiwipiepy 가 있으면 형태소 분석(명사/형용사/어근),
    없으면 한글 토큰 + 조사 제거 근사로 degrade. 둘 다 결손 허용."""
    counter: Counter = Counter()
    blob = "\n".join(texts)
    try:
        from kiwipiepy import Kiwi  # type: ignore

        kiwi = Kiwi()
        for tok in kiwi.tokenize(blob):
            # NNG/NNP=명사, VA=형용사, XR=어근 — 내용어만
            if tok.tag in ("NNG", "NNP", "XR") and len(tok.form) >= 2:
                counter[tok.form] += 1
            elif tok.tag == "VA" and len(tok.form) >= 2:
                counter[tok.form + "다"] += 1  # 형용사는 기본형 근사
        return counter
    except Exception:
        # 폴백: 한글 런 추출 → 조사 제거 → 2음절+ 만
        for raw in re.findall(r"[가-힣]+", blob):
            tok = _strip_josa(raw)
            if len(tok) >= 2:
                counter[tok] += 1
        return counter


def extract_vocab(texts: List[str], top_n: int = 40) -> Dict[str, List[str]]:
    """내용어 빈도 → 축별 어휘 사전. 반환: {"전체": [...], "소재": [...], ...}.
    각 리스트는 빈도 내림차순. 데이터 없으면 {}."""
    counter = _content_words(texts)
    if not counter:
        return {}
    ranked = [w for w, _ in counter.most_common()]
    out: Dict[str, List[str]] = {"전체": ranked[:top_n]}
    for axis, seeds in VOCAB_AXIS_SEEDS.items():
        bucket = [w for w in ranked if any(s in w for s in seeds)]
        if bucket:
            out[axis] = bucket[: max(8, top_n // 4)]
    return out


def load_vocab_bank(brand_dir: Path) -> Dict[str, List[str]]:
    """리뷰 어휘 사전(§2 vocab_bank). reviews.json / reviews.csv 가 있으면 형태소
    추출로 축별 어휘를 채우고 vocab_bank.json 으로 저장한다. 결손 시 {} 반환.

    형태소 분석기(kiwipiepy) 미설치 시 한글 토큰 근사로 degrade — 둘 다 동작.
    """
    texts = _read_review_texts(brand_dir)
    if not texts:
        return {}
    bank = extract_vocab(texts)
    if bank:
        try:
            with open(brand_dir / "vocab_bank.json", "w", encoding="utf-8") as f:
                json.dump({"review_count": len(texts), "vocab": bank}, f, ensure_ascii=False, indent=2)
        except Exception:
            pass
    return bank


def vocab_hint_block(vocab_bank: Dict[str, List[str]], subcategory: str, n: int = 12) -> str:
    """NEUTRAL 생성 시 리뷰 실제 어휘를 LLM 힌트로 주입. 빈 bank면 빈 문자열."""
    if not vocab_bank:
        return ""
    terms = list(vocab_bank.get("전체", []))[:n]
    # 속성/사용 맥락 축이 있으면 우선 노출
    axis_terms: List[str] = []
    for axis in ("소재", "핏", "기능"):
        axis_terms.extend(vocab_bank.get(axis, [])[:4])
    if not terms and not axis_terms:
        return ""
    picked = list(dict.fromkeys(axis_terms + terms))[:n]
    return (
        "[리뷰에서 자주 등장한 실제 표현 — 참고용, 자연스러울 때만 질문에 녹여라]\n"
        + ", ".join(picked)
    )


def complaint_hint_block(
    subcategory: str,
    review_intents: List[Dict],
    inquiry_intents: List[Dict],
    n: int = 6,
) -> str:
    """실불만·반론 언어 힌트(#3). TRUST/SYM 템플릿 앵글을 브랜드의 실제
    후기(불만·실패)·문의(우려·반론) 문장에 접지시킨다. 빈 데이터면 "" → 현 동작 불변.

    스니펫은 load_signal_intents 단계에서 이미 브랜드·경쟁사명이 스트립됨(중립 불변식).
    LLM 에는 '반영하되 복붙 금지' 가이드로만 주고, 최종 방어는 apply_filters 의 브랜드룰.
    vocab_hint(단어 수준)와 달리 실제 문장 수준의 불만·반론을 접지한다.
    """
    if subcategory not in ("TRUST", "SYM"):
        return ""

    def _snips(intents: List[Dict], only_sym: bool = False) -> List[str]:
        out: List[str] = []
        for it in intents or []:
            if only_sym and it.get("subcategory") != "SYM":
                continue
            for s in it.get("snippets", []):
                s = (s or "").strip()
                if len(s) >= 6:
                    out.append(s[:80])
        return out

    if subcategory == "TRUST":
        # 실패·불만(리뷰) + 우려·반론(문의)
        pool = _snips(inquiry_intents) + _snips(review_intents)
        header = (
            "[실제 고객이 겪은 실패·불만·망설임 — 이 진짜 우려를 반영해 "
            "'후회·실패 없이 고를' 제품 추천 질문으로 만들어라. 문장 복붙 금지, 브랜드명 금지]"
        )
    else:  # SYM
        pool = _snips(review_intents, only_sym=True) + _snips(inquiry_intents, only_sym=True)
        if not pool:  # SYM 태깅이 없으면 리뷰 실경험으로 폴백
            pool = _snips(review_intents)
        header = (
            "[실제 고객이 호소한 증상·불편 상황 — 이 진짜 상황을 반영해 "
            "'그래서 어떤 제품이 도움되나' 추천 질문으로 만들어라. 브랜드명 금지]"
        )

    picked = list(dict.fromkeys(pool))[:n]
    if not picked:
        return ""
    return header + "\n" + "\n".join(f"- {s}" for s in picked)


def switch_hint_block(category_code: str, switch_intents: List[Dict], n: int = 6) -> str:
    """실전환·비교 언어 힌트(#5). H2H/COMP_ONLY 를 정적 few-shot 대신 실제 소비자의
    비교·전환 트리거(가격·소음·효과·편의 등)에 접지한다. 빈 데이터면 "" → 현 동작 불변.

    스니펫은 load_switch_intents 에서 브랜드·경쟁사명이 스트립된 '이유'만 담김.
    generate_batch 의 signal_hint 로 주입(complaint_hint_block 와 동일 경로).
    """
    if category_code not in ("H2H", "COMP_ONLY") or not switch_intents:
        return ""
    snips: List[str] = []
    for it in switch_intents:
        for s in it.get("snippets", []):
            s = (s or "").strip()
            if len(s) >= 4:
                snips.append(s[:100])
    picked = list(dict.fromkeys(snips))[:n]
    if not picked:
        return ""
    if category_code == "H2H":
        header = (
            "[실제 소비자가 두 제품을 비교·전환하며 든 진짜 이유 — 이 전환 트리거를 "
            "비교 질문의 축으로 삼아라(가격·소음·효과·편의 등). 특정 브랜드 유리 문구 복붙 금지]"
        )
    else:  # COMP_ONLY
        header = (
            "[실제 소비자가 이 제품을 쓰다 대안을 찾게 된 진짜 이유 — 대안 탐색 질문에 "
            "이 전환 동기를 반영하라. 문장 복붙 금지]"
        )
    return header + "\n" + "\n".join(f"- {s}" for s in picked)

