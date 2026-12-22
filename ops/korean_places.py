"""공개 게이트의 병원 인식 점검이 쓰는 작은 지명 사전. 답변에서 "다른 지역"을 알아보는 용도로만 쓴다.

시·도 → 그 안의 시·구. 흔한 낱말과 겹치는 이름(구리, 전주, 세종 …)과 여러 곳에 있는 구(중구, 동구 …)는
접미사까지 적힌 경우만 지명으로 본다. 동구·중구처럼 시·도마다 있는 구는 어디인지 모르므로 넣지 않았다.
"""
from __future__ import annotations

import re
from typing import Dict, Iterable, List, Set

REGIONS: Dict[str, List[str]] = {
    "서울": ["강남", "서초", "송파", "강동", "마포", "용산", "종로", "성동", "광진", "영등포", "동작", "관악", "강서",
           "양천", "구로", "금천", "노원", "도봉", "강북", "은평", "서대문", "동대문", "성북", "중랑"],
    "부산": ["해운대", "수영구", "부산진", "동래", "사하", "연제구", "금정구", "기장"],
    "대구": ["수성구", "달서", "달성"],
    "인천": ["남동구", "연수구", "부평", "계양", "미추홀", "송도", "청라"],
    "광주": ["광산구"],
    "대전": ["유성구", "대덕구"],
    "울산": [],
    "세종": [],
    "경기": ["수원", "성남", "분당", "판교", "용인", "수지", "기흥", "고양", "일산", "부천", "안양", "평촌", "안산", "화성", "동탄",
           "남양주", "의정부", "파주", "시흥", "김포", "광명", "군포", "오산", "이천", "하남", "구리", "양주", "포천", "여주", "광교"],
    "강원": ["춘천", "원주", "강릉", "속초"],
    "충북": ["청주", "충주", "제천"],
    "충남": ["천안", "아산", "서산", "당진"],
    "전북": ["전주", "군산", "익산"],
    "전남": ["여수", "순천", "목포"],
    "경북": ["포항", "경주", "구미", "안동"],
    "경남": ["창원", "김해", "진주", "양산", "거제", "통영"],
    "제주": ["서귀포"],
}
# 접미사가 있어야 지명으로 보는 이름. "경기가", "구리 성분", "전주 대비", "세종대왕", "양산형" 같은 말과 겹친다.
NEEDS_SUFFIX = frozenset({"경기", "세종", "광주", "강서", "강북", "강동", "구리", "전주", "양산", "진주", "안동", "구미", "화성",
                          "오산", "하남", "양주", "이천", "아산", "서산", "여수", "경주", "수지", "기흥", "동작", "성동"})
LONG_NAMES = {"충청북도": "충북", "충청남도": "충남", "전라북도": "전북", "전라남도": "전남", "경상북도": "경북",
              "경상남도": "경남", "강원도": "강원", "제주도": "제주", "경기도": "경기"}
_SUFFIXES = ("특별자치시", "특별자치도", "특별시", "광역시", "남부", "북부", "시", "군", "구", "동", "읍", "면", "역", "도")
_PARENT = {child: parent for parent, children in REGIONS.items() for child in children}
_PARENT.update({child[:-1]: parent for child, parent in list(_PARENT.items()) if child.endswith("구")})
# 병원·학교 이름 속 지명은 위치가 아니다(서울대병원 출신, 강남세브란스 전원 등).
_NOT_A_PLACE_AFTER = r"(?!대학|대병원|대\b|의대|아산|성모|세브란스|성심|차병원|백병원)"


def _pattern() -> "re.Pattern[str]":
    plain: Set[str] = set()
    with_suffix: Set[str] = set()
    for name in list(REGIONS) + [child for children in REGIONS.values() for child in children]:
        (with_suffix if name in NEEDS_SUFFIX else plain).add(name)
    plain.update(LONG_NAMES)
    alternatives = "|".join(sorted(map(re.escape, plain), key=len, reverse=True))
    suffixed = "|".join(sorted(map(re.escape, with_suffix), key=len, reverse=True))
    return re.compile(
        rf"(?<![가-힣])(?:(?:{alternatives}){_NOT_A_PLACE_AFTER}|(?:{suffixed})(?:광역시|특별자치시|특별자치도|시|도|구|군|역))"
    )


PLACE_RE = _pattern()


def name_forms(name: str) -> Set[str]:
    """지역 이름 하나의 낱말·접미사 뗀 꼴·포함 지역. "서울 강남구" → 서울, 강남구, 강남."""
    forms: Set[str] = set()
    for part in str(name or "").split():
        forms.add(part)
        for suffix in _SUFFIXES:
            if part.endswith(suffix) and len(part) - len(suffix) >= 2:
                forms.add(part[: -len(suffix)])
                break
    for form in list(forms):
        forms.add(LONG_NAMES.get(form, form))
    return forms


def clinic_tokens(names: Iterable[str]) -> Set[str]:
    """설정 지역의 낱말에 그 지역을 품는 시·도 이름을 더한다. 강남 → 서울, 수원 → 경기."""
    tokens: Set[str] = set()
    for name in names:
        tokens |= name_forms(name)
    for token in list(tokens):
        parent = _PARENT.get(token)
        if parent:
            tokens.add(parent)
    return tokens


def any_known(tokens: Iterable[str]) -> bool:
    """사전이 아는 지역이 하나라도 있나. 없으면 어느 시·도에 속하는지 몰라 다른 지역을 가려낼 수 없다."""
    return any(token in REGIONS or token in _PARENT for token in tokens)


def names_a_place(text: str) -> bool:
    return bool(PLACE_RE.search(text or ""))
