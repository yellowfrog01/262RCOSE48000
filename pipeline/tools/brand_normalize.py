"""Brand-name normalization shared by parser and aggregation steps."""

from __future__ import annotations

import re
from typing import Dict, Iterable, List, Tuple


def norm_key(value: str) -> str:
    """Canonical comparison key: case-folded with spacing/punctuation removed."""
    return re.sub(r"[\s\-_·.,/()[\]\{\}'\"“”‘’:+&]+", "", (value or "").lower())


def clean_brand_name(value: str) -> str:
    value = re.sub(r"^\s*\d+\s*[\.)]\s*", "", value or "").strip()
    value = value.strip(" -*•·:'\"“”‘’「」『』")
    value = re.sub(r"\s+", " ", value)
    return value.strip()


def split_brand_list(value: str) -> List[str]:
    out: List[str] = []
    seen = set()
    for item in (value or "").split(";"):
        name = clean_brand_name(item)
        key = norm_key(name)
        if not name or not key or key in seen:
            continue
        seen.add(key)
        out.append(name)
    return out


def _expand_alias(value: str) -> List[str]:
    raw = clean_brand_name(value)
    if not raw:
        return []
    out = {raw}
    no_paren = re.sub(r"\s*\([^\)]*\)", "", raw).strip()
    if no_paren:
        out.add(no_paren)
    for part in re.findall(r"\(([^\)]*)\)", raw):
        part = clean_brand_name(part)
        if part:
            out.add(part)
    compact = re.sub(r"[\s\-_/\.]+", "", raw)
    if compact:
        out.add(compact)
    return sorted(out)


def _brand_entries(brand_cfg: Dict) -> List[Tuple[str, str, List[str]]]:
    """Return (kind, canonical, aliases), ordered by matching priority."""
    entries: List[Tuple[str, str, List[str]]] = []
    brand_name = clean_brand_name(brand_cfg.get("brand_name") or "")
    if brand_name:
        aliases: List[str] = []
        for item in [
            brand_cfg.get("brand_name") or "",
            brand_cfg.get("brand_name_en") or "",
            *(brand_cfg.get("brand_keywords") or []),
        ]:
            for alias in _expand_alias(str(item)):
                if alias and alias not in aliases:
                    aliases.append(alias)
        entries.append(("ours", brand_name, aliases or [brand_name]))

    for comp in brand_cfg.get("competitors") or []:
        if not isinstance(comp, dict):
            continue
        canonical = clean_brand_name(comp.get("name") or "")
        if not canonical:
            continue
        aliases = []
        for item in [canonical, *(comp.get("keywords") or [])]:
            for alias in _expand_alias(str(item)):
                if alias and alias not in aliases:
                    aliases.append(alias)
        entries.append(("competitor", canonical, aliases or [canonical]))
    return entries


DEFAULT_NON_BRAND_TERMS = {
    # Platforms, channels, marketplaces.
    "amazon", "아마존", "sephora", "세포라", "olive young", "올리브영",
    "google", "구글", "youtube", "유튜브", "instagram", "인스타그램",
    "facebook", "페이스북", "naver", "네이버", "smartstore", "스마트스토어",
    "chatgpt", "openai",
    # Recurrent feature/course labels observed as false brand candidates.
    "ai learning assistant", "guided projects", "learning assistant",
    "project based learning", "hands on projects", "career path",
    "ai builder", "beginner level", "ai & iot", "intermediate level", "advanced level",
    "부트캠프", "국비지원", "온라인 강의", "노코드", "커리큘럼", "포트폴리오",
    "k-digital training", "kdt", "고용24", "내일배움카드",
    # Education-domain descriptors that frequently appear in markdown headings.
    "b2b", "업무에 바로 적용", "실습 중심 프로젝트", "특정 직무 특화",
    "매주 멘토링 시간", "스터디 모임", "강의형으로 따라가고 싶음",
    "웹개발 기초", "짧게 손맛 먼저", "3개만 골라서 비교", "교육 과정",
    "비전공자용", "실전형 커리큘럼", "직무 맞춤형 탐색", "트렌디한 실무 주제",
    "회사 업무", "기업 교육", "팀 단위", "실무형", "완전 초보", "백엔드",
    "프론트엔드", "웹개발", "데이터", "취업지원", "취업 준비", "로드맵",
    "업무", "3개만 골라서",
    "비전공자 기준", "개발자 취업용", "취업 준비형 구조", "비전공자 친화적",
    "제 결론", "ai 팀 프로젝트", "백엔드 팀 프로젝트", "교육비 지원금",
    "내 수준", "목표 직무", "비전공자 지원 가능", "선발 기준", "수업 방식",
    "실전 프로젝트 중심", "채용 연계 혜택", "프로젝트 중심", "혼합형",
    "국민내일배움카드 보유 여부",
    # Generic commerce/certification labels.
    "official store", "find a store", "free returns", "b corp",
    "certified b corporation", "peta", "vegan", "cruelty free",
}

GENERIC_SUFFIX_RE = re.compile(
    r"(assistant|assistants|builder|builders|level|levels|course|courses|class|classes|"
    r"tutorial|tutorials|guide|guides|program|programs|bootcamp|bootcamps|"
    r"review|reviews|pricing|price|store|shop|platform|platforms|"
    r"제품|브랜드|추천|후기|리뷰|가격|효과|기능|프로그램|강의|수업|과정|플랫폼)$",
    re.I,
)

# Parser ``all_mentioned_brands`` is intentionally open-ended so it can discover
# unregistered brands.  In practice, structured models occasionally return a
# feature/material/section heading instead of a proper name.  Keep this list
# category-agnostic and high precision: configured brands are matched before this
# filter, while unknown names are rejected only when every meaningful token is a
# common descriptor (or the whole value is an obvious sentence/price/rank label).
GENERIC_ENTITY_TERMS = {
    # Response structure / decision language.
    "결론", "요약", "한줄", "팁", "추천", "선택", "후보", "우선", "마지막",
    "단계", "순위", "옵션", "기준", "방법", "과정", "프로세스", "서비스",
    "자료", "소개", "위치", "매장", "스토어", "상담", "예약", "확인",
    # Product/component/material/fit language seen across commerce categories.
    "제품", "브랜드", "안경", "안경테", "안경점", "안경원", "프레임", "렌즈",
    "브리지", "브릿지", "코받침", "템플", "티타늄", "메탈", "소재", "재질",
    "무게", "크기", "사이즈", "핏", "피팅", "조정", "구조", "처방", "코팅",
    "검사", "검안", "측정", "스캔", "설계", "제작", "맞춤", "기간", "도구",
    "기능", "효과", "가격", "후기", "리뷰", "플랫폼", "컬렉션", "아이웨어",
    # Attributes / use cases rather than entities.
    "가벼운", "경량", "정확한", "정밀한", "조절식", "조절", "가능", "개선",
    "방지", "해결", "중심", "굴절", "고굴절", "누진", "누진다초점", "난시",
    "근시", "근거리", "중간거리", "일상용", "작업용", "오피스용", "얼굴",
    "저브릿지", "블루라이트", "반사방지", "스크래치", "흘러내림", "압박감",
    "개인", "맞춤형", "방문", "축", "차단", "형태", "귀", "부분", "너무",
    "큰", "작은", "노안", "적당한", "종일", "착용", "중간", "최소화", "코",
    "눌림", "다리", "벌어짐", "고도근시", "한국", "접근성", "문제", "단초점",
    "이중초점", "가공", "검안사", "조언", "곡선형", "국내", "근용", "원용",
    "기본", "시력", "김서림", "대응", "길이", "휘어짐", "대형마트", "정확성",
    "동공거리", "두께", "왜곡", "포함", "총무게", "피팅형", "베타티타늄",
    "피팅감", "세련되고", "부드러운", "인상", "소모품", "성격", "수동", "수백",
    "달러대", "소요", "시간", "스타일", "우선순위", "스테인리스", "정밀함",
    "고정액", "스트랩", "컨설팅", "받기", "안과", "종합검사", "안정감", "균형",
    "양안", "여러", "시착", "예산", "배분", "상황", "오래", "앉아서", "일함",
    "완전", "주문제작", "운전", "대중교통", "이동", "원통", "읽기용", "재조정",
    "저브릿지용", "전문", "계측", "보정", "조금", "움직여", "보고", "조절형",
    "직접", "전화", "착용감", "압박", "줄이기", "각도", "간격", "타당한", "수준",
    "토릭", "콘택트렌즈", "패턴", "무늬", "풀림", "모양", "현재", "재고", "힌지",
    "가볍고", "빠른", "구체적인", "플래그십", "당신", "빨리", "받고", "싶다",
    "일반", "가상착용", "주요", "경쟁사", "대안들", "특징", "중요", "체크",
    "한다고", "안내합니다", "또한", "해외", "유명한", "쪽", "현실적인", "환불", "정책",
    "도수", "살리기", "pd", "작고", "안정적인", "가능성", "정밀", "선택지", "비교",
    "custom", "customized", "tailored", "adjustable", "virtual", "try", "on",
    "fit", "fitting", "bridge", "low", "nose", "pad", "pads", "frame", "frames",
    "lens", "lenses", "eyewear", "scan", "scanning", "facial", "face", "printed",
    "printing", "material", "weight", "option", "options", "choice", "service",
    "store", "shop", "review", "reviews", "price", "pricing", "guide", "summary",
    "step", "priority", "collection", "standard", "one", "of", "ear", "to", "3d", "d",
    "infrared",
    "스탠다드",
}

GENERIC_ENTITY_EXACT = {
    "axis", "cyl", "pd", "tr", "you", "있습니다", "가볍다", "짧거나",
    "맞춤안경", "맞춤제작", "제작기간", "렌즈선택", "렌즈옵션", "프레임무게",
    "무게중심", "한줄요약", "한줄결론", "한줄팁", "가장먼저", "가장우선",
    "lowbridgefit", "adjustablenosepads", "adjustablefit", "asianfit",
}

SENTENCE_FRAGMENT_RE = re.compile(
    r"(?:습니다|합니다|됩니다|입니다|있습니다|없습니다|안내합니다|"
    r"된다|한다|않는다|입니다|인지|되는지|있는지|하거나|하거나요|지만|는데)$"
)
MEASUREMENT_OR_RANK_RE = re.compile(
    r"(?:[$￦₩]|\d\s*(?:만\s*원|원|달러|%|mm|cm|kg|g|일|개\s*매장)|"
    r"^\s*\d+\s*(?:순위|순번|단계|순위)|\b(?:first|second|third)\b)",
    re.I,
)


def _entity_tokens(value: str) -> List[str]:
    return re.findall(r"[a-z]+|[가-힣]+|\d+", (value or "").lower())


def _generic_entity_token(value: str) -> bool:
    token = (value or "").lower().strip()
    if not token or token.isdigit():
        return True
    if token in GENERIC_ENTITY_TERMS:
        return True
    # Particle/ending removal is used only for token-level generic detection;
    # the original candidate remains untouched for configured-name matching.
    if re.search(r"[가-힣]", token):
        stem = re.sub(
            r"(?:에서는|에서|으로|에게|까지|부터|처럼|보다|으로|와|과|의|을|를|은|는|이|가|에|도|만|이나|나)$",
            "",
            token,
        )
        if stem in GENERIC_ENTITY_TERMS:
            return True
        for descriptor in (
            "안경테", "프레임", "렌즈", "코받침", "시력검사", "굴절검사",
            "스캔", "피팅", "맞춤", "제작", "조절", "검사", "코팅",
        ):
            if stem.startswith(descriptor):
                remainder = stem[len(descriptor):]
                if not remainder or remainder in GENERIC_ENTITY_TERMS:
                    return True
            if stem.endswith(descriptor):
                remainder = stem[:-len(descriptor)]
                if not remainder or remainder in GENERIC_ENTITY_TERMS:
                    return True
        # A distinctive prefix is meaningful evidence: 호야렌즈/니콘렌즈 are
        # entities, while 안경렌즈/맞춤렌즈 are generic compounds.
        return False
    return False


def _looks_like_generic_entity(value: str) -> bool:
    name = clean_brand_name(value)
    key = norm_key(name)
    if key in GENERIC_ENTITY_EXACT:
        return True
    if SENTENCE_FRAGMENT_RE.search(name.rstrip(" .!?)】」』\"'")):
        return True
    if MEASUREMENT_OR_RANK_RE.search(name):
        return True
    if re.search(r"https?://|www\.|@", name, re.I):
        return True
    # A slash normally joins multiple products/technologies, not one canonical
    # entity.  Registered aliases have already matched before this guard.
    if re.search(r"\S\s*/\s*\S", name):
        return True

    tokens = _entity_tokens(name)
    if not tokens:
        return True

    # Repeated title-style phrases can be legitimate marks ("One Of One").
    # Preserve that narrow shape before evaluating its common-word tokens.
    repeated_mark = bool(
        re.search(r"\b([A-Z][a-z]{2,})\s+(?:Of|And|&)\s+\1(?:\s|$)", name)
    )
    generic_flags = [_generic_entity_token(token) for token in tokens]
    if all(generic_flags) and not repeated_mark:
        return True

    hangul_tokens = re.findall(r"[가-힣]+", name)
    if hangul_tokens and len(tokens) >= 2:
        generic_count = sum(generic_flags)
        # Mixed descriptive labels such as "가벼운 Featherlite 프레임" are
        # product copy, even though one token looks like a proper noun.
        if generic_count / len(tokens) >= 2 / 3:
            return True
        if re.search(
            r"\s(?:연동|서비스|자료|도구|방식|위치|옵션|선택|해결|설정|조정|"
            r"안내|우선|후보|경험|과정|프로세스|소재|무게|스캔|검사|피팅)$",
            name,
        ):
            return True
    return False


def _configured_non_brand_terms(brand_cfg: Dict) -> set:
    terms = {norm_key(x) for x in DEFAULT_NON_BRAND_TERMS}
    for item in brand_cfg.get("non_brand_terms") or []:
        key = norm_key(str(item))
        if key:
            terms.add(key)
    return terms


def is_non_brand_term(value: str, brand_cfg: Dict | None = None) -> bool:
    name = clean_brand_name(value)
    key = norm_key(name)
    if not name or not key:
        return True
    brand_cfg = brand_cfg or {}
    if key in _configured_non_brand_terms(brand_cfg):
        return True
    if re.fullmatch(r"[\d\s%$.,~+\-]+", name):
        return True
    if len(name) <= 1:
        return True
    if GENERIC_SUFFIX_RE.search(name):
        return True
    if re.fullmatch(r"(?:[A-Z]{1,4}\s*)?(?:AI|SW|IT|B2B|B2C|GPTs?)", name, re.I):
        return True
    if _looks_like_generic_entity(name):
        return True
    return False


def is_plausible_brand_name(value: str, brand_cfg: Dict | None = None) -> bool:
    """High-precision entity gate for rankings and dashboard tracking.

    Configured owned/competitor aliases are authoritative and therefore always
    survive.  Unregistered candidates must pass the deterministic generic-label
    filter; this intentionally favors a smaller auditable ranking over promoting
    response prose to a brand.
    """
    name = clean_brand_name(value)
    key = norm_key(name)
    if not name or not key:
        return False
    cfg = brand_cfg or {}
    for _kind, _canonical, aliases in _brand_entries(cfg):
        if any(_matches(key, norm_key(alias)) for alias in aliases):
            return True
    return not is_non_brand_term(name, cfg)


def _matches(candidate_key: str, alias_key: str) -> bool:
    if not candidate_key or not alias_key:
        return False
    if candidate_key == alias_key:
        return True
    # Accept "Sparta Coding Club" vs "Sparta" style variants, but avoid
    # broad one/two-letter alias collisions.
    return len(candidate_key) >= 3 and len(alias_key) >= 3 and (
        candidate_key in alias_key or alias_key in candidate_key
    )


def canonicalize_brand_name(
    value: str,
    brand_cfg: Dict,
    *,
    drop_non_brand_terms: bool = True,
) -> Tuple[str, str]:
    """Return (canonical_name, kind), where kind is ours/competitor/other/empty."""
    name = clean_brand_name(value)
    key = norm_key(name)
    if not name or not key:
        return "", "empty"

    for kind, canonical, aliases in _brand_entries(brand_cfg):
        for alias in aliases:
            if _matches(key, norm_key(alias)):
                return canonical, kind

    if drop_non_brand_terms and is_non_brand_term(name, brand_cfg):
        return "", "empty"
    return name, "other"


def canonicalize_brand_list(
    values: Iterable[str],
    brand_cfg: Dict,
    *,
    drop_non_brand_terms: bool = True,
    include_ours: bool = True,
) -> List[str]:
    """Clean, canonicalize, and de-duplicate a list of brand-like names."""
    out: List[str] = []
    seen = set()
    for value in values:
        canonical, kind = canonicalize_brand_name(
            str(value),
            brand_cfg,
            drop_non_brand_terms=drop_non_brand_terms,
        )
        if not canonical or (kind == "ours" and not include_ours):
            continue
        key = norm_key(canonical)
        if key in seen:
            continue
        seen.add(key)
        out.append(canonical)
    return out
