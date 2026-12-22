"""코드 검증 — 대조 전에 AI 답변 주장을 탈락시킨다(LLM 의 '우리 병원 이야기' 판단을 그대로 믿지 않는다).

탈락 사유(계약 순서대로 첫 번째만 붙인다):
  quote_not_found · not_about_us · other_clinic_between · echo_of_question · not_assertive · value_not_in_quote
지점 불일치는 탈락이 아니라 표시(branch_mismatch)다 — compare 가 1·2단계를 3단계로 내린다.

지도 주장(origin.kind == "map")은 검사하지 않는다.
"""
from __future__ import annotations

import re
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

from fact_watch import normalize as nz

_MD_CHARS = set("*_`#>|[]")
_QUOTE_WRAP = "\"'“”‘’「」『』《》<>"


# ── 인용문 찾기 ──────────────────────────────────────────────────────

class _Folded:
    """비교용으로 접은 문자열(공백·마크다운 기호 제거, NFKC)과 원문 위치 표."""

    def __init__(self, text: str) -> None:
        chars: List[str] = []
        index: List[int] = []
        for pos, ch in enumerate(text):
            if ch.isspace() or ch in _MD_CHARS:
                continue
            for c in nz.nfkc(ch):
                if c.isspace() or c in _MD_CHARS:
                    continue
                chars.append(c.lower())
                index.append(pos)
        self.text = "".join(chars)
        self.index = index

    def find(self, needle: str) -> Optional[Tuple[int, int]]:
        if not needle:
            return None
        at = self.text.find(needle)
        if at < 0:
            return None
        return self.index[at], self.index[at + len(needle) - 1] + 1


def fold(text: Any) -> str:
    return _Folded(str(text or "")).text


def _fold_quote(quote: str) -> str:
    q = str(quote or "").strip().strip(_QUOTE_WRAP).strip()
    q = re.sub(r"[.。…]+$", "", q)
    return fold(q)


def find_quote(answer_text: str, quote: str) -> Optional[Tuple[int, int]]:
    """인용문의 원문 위치(시작, 끝). 공백·줄바꿈·마크다운 기호 차이는 무시한다. 없으면 None."""
    needle = _fold_quote(quote)
    if len(needle) < 2:
        return None
    return _Folded(answer_text).find(needle)


# ── 문단(맥락) ───────────────────────────────────────────────────────

_LIST_ITEM = re.compile(r"^(\s*)(?:[-*+•·]|\d{1,2}[.)])\s+")
_HEADING = re.compile(r"^\s*(?:#{1,6}\s+\S|\*\*[^*]+\*\*\s*[:：]?\s*$|__[^_]+__\s*$)")


def _indent(line: str) -> int:
    m = _LIST_ITEM.match(line)
    return len(m.group(1).expandtabs(4)) if m else len(line) - len(line.lstrip())


def _is_blank(line: str) -> bool:
    return not line.strip()


def _heading_like(line: str) -> bool:
    s = line.strip()
    return bool(_HEADING.match(line)) or (bool(s) and s.endswith((":", "：")) and not _LIST_ITEM.match(line))


def _line_of(lines: List[str], pos: int) -> int:
    total = 0
    for i, line in enumerate(lines):
        total += len(line) + 1
        if pos < total:
            return i
    return len(lines) - 1


def _context_lines(lines: List[str], i: int) -> List[int]:
    """i 번째 줄이 속한 문단(또는 목록 항목 + 위 제목·상위 항목)의 줄 번호들."""
    # 목록 항목의 시작을 찾는다(이어지는 줄일 수 있다).
    start = i
    while start >= 0 and not _LIST_ITEM.match(lines[start]) and not _is_blank(lines[start]) \
            and not _HEADING.match(lines[start]):
        start -= 1
    if start >= 0 and _LIST_ITEM.match(lines[start]):
        base = _indent(lines[start])
        out = [start]
        j = start + 1
        while j < len(lines) and not _is_blank(lines[j]) and not _LIST_ITEM.match(lines[j]) \
                and not _HEADING.match(lines[j]):
            out.append(j)
            j += 1
        # 상위 항목(들여쓰기가 더 얕은 항목)과 바로 위 제목. 형제 항목은 넣지 않는다.
        cur = base
        k = start - 1
        while k >= 0:
            line = lines[k]
            if _HEADING.match(line):
                out.append(k)
                break
            if _LIST_ITEM.match(line):
                if _indent(line) < cur:
                    out.append(k)
                    cur = _indent(line)
                k -= 1
                continue
            if _is_blank(line):
                j = k - 1
                while j >= 0 and _is_blank(lines[j]):
                    j -= 1
                if j >= 0 and _LIST_ITEM.match(lines[j]):
                    k = j  # 항목 사이에 빈 줄이 있는 목록
                    continue
                if j >= 0 and _heading_like(lines[j]):
                    out.append(j)
                break
            if line[:1] in (" ", "\t"):
                k -= 1  # 위 항목의 이어지는 줄
                continue
            if _heading_like(line):
                out.append(k)  # 목록 바로 위 소개 줄('○○피부과 정보:')
            break
        return sorted(set(out))
    # 일반 문단
    a = i
    while a - 1 >= 0 and not _is_blank(lines[a - 1]) and not _LIST_ITEM.match(lines[a - 1]) \
            and not _HEADING.match(lines[a - 1]):
        a -= 1
    b = i
    while b + 1 < len(lines) and not _is_blank(lines[b + 1]) and not _LIST_ITEM.match(lines[b + 1]) \
            and not _HEADING.match(lines[b + 1]):
        b += 1
    out = list(range(a, b + 1))
    if _HEADING.match(lines[i]):
        return [i]
    k = a - 1
    while k >= 0 and _is_blank(lines[k]):
        k -= 1
    if k >= 0 and _HEADING.match(lines[k]):
        out.append(k)  # 문단 바로 위 제목(### ○○피부과)
    return sorted(set(out))


def context_of(answer_text: str, start: int, end: int) -> str:
    """인용문이 있는 문단. 마크다운 목록이면 그 항목과 상위 항목·바로 위 제목."""
    lines = answer_text.split("\n")
    a, b = _line_of(lines, start), _line_of(lines, max(start, end - 1))
    picked = set(_context_lines(lines, a)) | set(range(a, b + 1)) | set(_context_lines(lines, b))
    return "\n".join(lines[k] for k in sorted(picked))


# ── 이름·지점 ────────────────────────────────────────────────────────

_GAP = r"[\s*_`]*"
_BOUNDARY = r"(?<![가-힣A-Za-z0-9])"


def _name_regex(name: str) -> Optional["re.Pattern[str]"]:
    chars = [c for c in nz.compact(name) if c not in _MD_CHARS]
    if len(chars) < 2:
        return None
    return re.compile(_BOUNDARY + _GAP.join(re.escape(c) for c in chars), re.IGNORECASE)


def name_spans(text: str, names: Iterable[str]) -> List[Tuple[int, int]]:
    """text 안에서 병원 이름·별칭이 나오는 자리. 이름 바로 앞에 다른 글자가 붙어 있으면(신촌연세피부과) 세지 않는다."""
    spans: List[Tuple[int, int]] = []
    s = nz.nfkc(text)
    for name in names or []:
        rx = _name_regex(name)
        if rx is None:
            continue
        spans.extend(m.span() for m in rx.finditer(s))
    return sorted(set(spans))


_CLINIC_SUFFIX = (
    "정신건강의학과|가정의학과|재활의학과|비뇨의학과|소아청소년과|이비인후과|성형외과|정형외과|신경외과|산부인과|비뇨기과|"
    "한방병원|요양병원|치과의원|한의원|치과|피부과|안과|내과|외과|소아과|클리닉|병원|의원"
)
_CLINIC_RE = re.compile(rf"(?<![가-힣A-Za-z0-9])([가-힣A-Za-z0-9&]{{1,14}}?)({_CLINIC_SUFFIX})")
_GENERIC_PREFIX = {
    "대학", "종합", "상급", "상급종합", "대형", "개인", "전문", "일반", "근처", "다른", "주변", "해당", "동네", "인근", "지역",
    "동물", "여러", "각", "타", "기타", "미용", "소아", "성인", "이", "그", "저", "본", "우리", "저희", "같은", "많은", "유명",
    "인기", "추천", "좋은", "가까운", "대표", "공공", "국립", "시립", "도립", "보건", "1차", "2차", "3차", "개원", "신규",
    "소화기", "순환기", "호흡기", "내분비", "신장", "감염", "류마티스", "알레르기", "혈액종양", "심장", "척추", "관절",
    "레이저", "피부", "성형", "한방", "치과", "의원", "병원", "전문의", "의", "및", "또는", "등", "정형", "어느", "어떤",
}


def other_clinic_names(text: str, our_names: Sequence[str], competitors: Sequence[str] = ()) -> List[str]:
    """text 안의 다른 병원 이름(경쟁사 목록 + '…의원/병원/치과…' 로 끝나는 고유명). 우리 이름과 겹치는 것은 뺀다."""
    s = nz.nfkc(text)
    ours = name_spans(s, our_names)

    def overlaps(a: int, b: int) -> bool:
        return any(not (b <= x or a >= y) for x, y in ours)

    found: List[str] = []
    for comp in competitors or []:
        rx = _name_regex(comp)
        if rx is None:
            continue
        for m in rx.finditer(s):
            if not overlaps(*m.span()):
                found.append(comp)
                break
    for m in _CLINIC_RE.finditer(s):
        if overlaps(*m.span()):
            continue
        stem = m.group(1)
        stem = re.sub(rf"({_CLINIC_SUFFIX})+$", "", stem)
        if not stem or stem in _GENERIC_PREFIX:
            continue
        found.append(m.group(0))
    return found


_BRANCH_WORD = re.compile(r"([가-힣A-Za-z0-9]{1,8}?)(본점|지점|점)(?:은|는|이|가|을|를|에서|에|의|과|와|도|으로|만|에는)?$")
_NOT_BRANCH = {
    "장", "단", "강", "약", "중", "관", "시", "초", "만", "문제", "차이", "공통", "개선", "유의", "주의", "편의", "백화",
    "음식", "상", "매", "거", "출발", "기", "접", "정", "득", "실", "총", "평", "요", "논", "쟁", "허", "맹", "결", "미흡",
    "특징", "유사", "이", "오", "시작", "종", "반환", "분기", "전환", "원", "지", "본", "체크포인트", "포인트", "유의사항",
    "착안", "교차", "소수", "꼭짓", "영", "빵", "소", "대리", "판매", "직영", "가맹", "체인", "할인", "면세", "대형",
}


def _branch_words(text: str) -> List[str]:
    out: List[str] = []
    for word in re.split(r"[\s,.;:()\[\]/·!?\"'“”]+", nz.nfkc(text)):
        word = word.strip("*_`#>|")
        m = _BRANCH_WORD.match(word)
        if not m:
            continue
        stem = m.group(1)
        if stem in _NOT_BRANCH:
            continue
        out.append(stem + m.group(2))
    return out


def branch_check(text: str, branch: Optional[str]) -> bool:
    """True = 지점 불일치(우리 지점명이 없거나 다른 지점명이 있다). 기준에 지점이 없으면 항상 False."""
    stem = nz.branch_stem(branch)
    if not stem:
        return False
    s = nz.nfkc(text)
    ours = re.compile(_BOUNDARY + _GAP.join(map(re.escape, stem)) + r"\s?(?:본점|지점|점)")
    has_ours = bool(ours.search(s)) or (nz.compact(branch) in nz.compact(s) and len(nz.compact(branch)) >= 3)
    others = [w for w in _branch_words(s) if nz.branch_stem(w) != stem]
    return (not has_ours) or bool(others)


# ── 말투·메아리 ──────────────────────────────────────────────────────

# 인용문 중 '주장 값이 든 문장'에 이 표현이 있으면 단정이 아니다(LLM 의 assertive 플래그와 별개로 코드가 본다).
# 다른 문장에 붙은 일반 당부("방문 전 전화로 확인하세요")는 보지 않는다.
HEDGE_PATTERNS: Tuple[Tuple[str, str], ...] = (
    ("과거", r"예전에?는?|예전엔|과거에?는?|이전에는|이전엔|(?<![가-힣])전에는|원래는|기존에는|한때|당시|옛날|"
             r"였던|었던|였었|었었|였으나|었으나|였지만|었지만"),
    ("조건·가정", r"다면|라면|(?:했|었|였|았|됐)으?면(?!서)|만약|만일|혹시|(?:인|일|할|한|된|될)\s*경우|더라도"),
    ("추측", r"것\s*같|같아요|로\s*보입|으로\s*보입|보입니다|일\s*수\s*(?:도\s*)?있|수도\s*있|일\s*수도|일지도|지도\s*모르|"
             r"아마|추정|추측|짐작|듯(?:합니다|하다|해요|싶)|듯\s*합니다|가능성|"
             r"것으로\s*(?:보|예상|추정|생각|판단)|예상됩|예상합|생각됩|생각합니다"),
    ("전언", r"라고\s*(?:합니다|하네요|해요|하더|한다|들었|알려|전해|나와)|(?:라는|이라는|다는)\s*(?:말|소문|후기|얘기|이야기|글|평)|"
             r"알려져\s*있(?!지)|알려졌|전해집니다|카더라|에\s*따르면|(?<![가-힣])따르면|들었습니다|(?:이)?래요|(?<![가-힣])대요|라더라"),
    ("무지·불확실", r"여부\s*[는를은가도]?\s*(?:알\s*수\s*없|확인되지\s*않|확인하기\s*어렵|확인이?\s*어렵|불분명|명확하지\s*않|"
                   r"분명하지\s*않|알려지지|확실하지)|"
                   r"알\s*수가?\s*없|알려져\s*있지\s*않|알려지지\s*않|알려진\s*(?:바|것|정보)(?:가|는)?\s*없|"
                   r"정보(?:가|는)?\s*없|정보를?\s*(?:찾을\s*수\s*없|찾지\s*못)|찾지\s*못했|찾을\s*수\s*없|"
                   r"확인되지\s*않|확인할\s*수\s*없|확인하기\s*어렵|확인이?\s*어렵|공개되(?:어|지)\s*있지\s*않|공개되지\s*않|"
                   r"모릅니다|모르겠|몰라요|잘\s*모르|불분명|명확하지\s*않|분명하지\s*않|정확하지\s*않|불확실|확실하지\s*않|"
                   r"단정(?:하기|할\s*수)\s*(?:어렵|없)|장담(?:하기|할\s*수)|보장할\s*수\s*없|파악되지\s*않|파악하기\s*어렵|"
                   r"나와\s*있지\s*않|언급되지\s*않|기재되(?:어|지)\s*있지\s*않|"
                   r"정확한\s*[^.?!]{0,30}?(?:확인|문의)(?:하|해)(?:세요|시기|십시오|\s*보)|"
                   r"변동될\s*수|변경될\s*수|달라질\s*수|바뀔\s*수|확인이?\s*필요|확인해\s*보|확인\s*후\s*방문|최신\s*정보가?\s*아닐"),
    ("미래·예정", r"예정|(?:할|될)\s*계획|계획입니다|앞두고|앞둔|곧\s*(?:오픈|개원|이전|문을|이사|폐업)|"
                 r"(?:이전|오픈|개원|이사|폐업|폐원|휴업|옮)(?:할|길)(?![가-힣]*있)|(?:이전|오픈|개원)\s*준비|준비\s*중|"
                 r"(?:할|될)\s*(?:것|거)(?:입니다|예요|이에요|같)"),
)
_HEDGE = re.compile("|".join(f"(?:{pat})" for _, pat in HEDGE_PATTERNS))
_QUESTION_END = re.compile(r"(?:\?|？|(?:인가요|일까요|을까요|ㄹ까요|까요|나요|인지요|는지요)\s*[.]?)\s*$")


def _sentences(text: str) -> List[str]:
    return [p for p in re.split(r"(?<=[.!?。？！])\s+|\n+", text) if p.strip()]


def _value_keys(raw: str) -> Tuple[str, List[str], set]:
    return nz.compact(raw), nz.extract_phones(raw), _times_in(raw)


def value_sentences(quote: str, raw_value: Optional[str] = None, field: Optional[str] = None) -> List[str]:
    """인용문에서 주장 값이 들어 있는 문장들. 찾지 못하면 인용문 전체(보수적)."""
    sentences = _sentences(nz.nfkc(quote))
    if not raw_value or len(sentences) <= 1:
        return sentences or [nz.nfkc(quote)]
    key, phones, times = _value_keys(raw_value)
    picked = []
    for sent in sentences:
        c = nz.compact(sent)
        if (len(key) >= 2 and key in c) or (phones and set(phones) & set(nz.extract_phones(sent))) \
                or (times and times <= _times_in(sent)) or (field == "status" and nz.detect_status(sent)):
            picked.append(sent)
    return picked or sentences


def hedged(quote: str, raw_value: Optional[str] = None, field: Optional[str] = None) -> bool:
    """주장 값이 든 문장이 가정·추측·전언·불확실 고지·의문문·과거형이면 True."""
    for sent in value_sentences(quote, raw_value, field):
        if _HEDGE.search(sent) or _QUESTION_END.search(sent.strip()):
            return True
    return False


# 값이 든 문장의 부정. 주장 값 자체에 부정·쉬는 날 뜻이 없으면(예: '일요일 10:00~15:00') 값과 반대 극성이다.
_NEGATION = re.compile(r"지\s*않|않습|않아요|않으며|않고|아닙|아니에요|아닌\s*것|없습니다|없어요|없음|안\s*(?:합|해|함|됩|돼)|못\s*(?:합|해)")
_RAW_NEGATIVE = re.compile(r"휴진|휴무|휴원|휴업|쉼|쉬|무휴|안\s*함|안\s*해|하지\s*않|않|없|아니|폐업|폐원|이전|닫")


def negation_conflict(claim: Mapping[str, Any]) -> bool:
    """값이 든 문장이 부정문인데 주장 값에는 부정 뜻이 없으면 True('일요일 10~15시에 진료하지 않습니다')."""
    if claim.get("field") in ("status", "services"):
        return False  # status 는 status_supported, services 는 offered 로 극성을 따로 본다
    raw = str(claim.get("raw_value") or "")
    if _RAW_NEGATIVE.search(nz.nfkc(raw)):
        return False
    return any(_NEGATION.search(sent) for sent in value_sentences(str(claim.get("quote") or ""), raw, claim.get("field")))


def status_supported(claim: Mapping[str, Any]) -> bool:
    """폐업·이전·휴업 주장은 인용문(값이 든 문장)에 그 상태 표현이 실제로 있어야 한다. 부정이면 False."""
    raw = str(claim.get("raw_value") or "")
    claimed = nz.detect_status(raw)
    if claimed is None:
        claimed = claim.get("value") if claim.get("value") in ("closed", "moved", "suspended") else None
    if claimed in (None, "open"):
        return True  # 단정이 아니거나 '운영 중' — 틀림이 될 수 없다(compare 가 match 또는 claim_unparsed)
    said = {nz.detect_status(sent) for sent in value_sentences(str(claim.get("quote") or ""), raw, "status")}
    return claimed in said and "open" not in said


# 운영 상태가 '지금, 병원 전체'의 일이 아님을 보여 주는 말. 값이 든 문장에 있으면 1단계 단정으로 보지 않는다.
_STATUS_DAY_WORDS = re.compile(r"[월화수목금토일]요일|주말|평일|공휴일|(?<![가-힣])휴일")
_STATUS_TEMPORARY = re.compile(
    r"연휴|명절|추석|설날|(?<![가-힣])설\s*(?:연휴|명절|기간|당일)|임시|일시(?:적|\s*휴)|리모델링|공사|인테리어|"
    r"내부\s*수리|휴가|당분간|잠시|잠깐|까지|기간|이번\s*(?:주|달)|다음\s*(?:주|달)")
_STATUS_DATE = re.compile(r"\d{1,2}\s*[/.]\s*\d{1,2}|\d{1,2}\s*월\s*\d{1,2}\s*일|\d+\s*일\s*(?:부터|~)|~")
_STATUS_BRANCH = re.compile(r"(?<![가-힣])(?:분점|지점|본점)")


def status_in_scope(claim: Mapping[str, Any], branch: Optional[str] = None) -> bool:
    """폐업·이전·휴업 주장이 '지금, 병원 전체가' 닫았다는 단정인가. False 면 not_assertive 로 탈락시킨다.

    - 요일·주말·공휴일이 붙은 휴업·폐업은 정기 휴진이다.
    - 연휴·임시·리모델링·'~까지'·기간이 붙은 휴업·폐업은 일시적이다. 날짜가 붙은 휴업도 그렇다.
    - 이전은 '지금 그 자리에 없다'(nz.MOVED_NOW_EXPRESSION)가 분명할 때만. '○○로 이전했습니다'는 과거 사건이다.
    - 기준에 지점이 없는데 문장에 지점 낱말이 있으면 한 지점의 일일 수 있다(기준에 지점이 있으면 branch_mismatch 규칙).
    """
    raw = str(claim.get("raw_value") or "")
    claimed = nz.detect_status(raw)
    if claimed is None:
        claimed = claim.get("value") if claim.get("value") in ("closed", "moved", "suspended") else None
    if claimed in (None, "open"):
        return True
    sentences = value_sentences(str(claim.get("quote") or ""), raw, "status")
    text = " ".join(sentences)
    said = {nz.detect_status(sent) for sent in sentences}
    if "moved" in said and not any(nz.MOVED_NOW_RE.search(sent) for sent in sentences):
        return False  # 이전 사실은 말했지만 지금 그 주소에 없다는 말은 없다
    if _STATUS_DAY_WORDS.search(text) or _STATUS_TEMPORARY.search(text):
        return False
    if claimed == "suspended" and _STATUS_DATE.search(text):
        return False
    if not nz.branch_stem(branch) and (_branch_words(text) or _STATUS_BRANCH.search(text)):
        return False
    return True


# ── 값이 인용문에 있나(F1) ──────────────────────────────────────────

def _digits(text: Any) -> str:
    return re.sub(r"\D", "", nz.nfkc(text))


def _days_in(text: str) -> set:
    out: set = set()
    for m in nz._DAYS_RE.finditer(nz._prep_hours_text(text)):  # noqa: SLF001 - 같은 패키지
        parsed = nz._days_of(m.group(1))  # noqa: SLF001
        if parsed:
            out.update(parsed[0])
    return out


def _clock(value: Optional[str]) -> Optional[Tuple[int, int]]:
    minutes = nz.time_to_minutes(value) if value else None
    if minutes is None:
        return None
    return (minutes // 60) % 12, minutes % 60


def _amounts_in(text: str) -> set:
    out: set = set()
    for m in nz._AMOUNT_RE.finditer(nz.nfkc(text)):  # noqa: SLF001
        g = m.groups()
        if g[0] is not None:
            out.update(v for v in (nz._amount(g[0], g[1] or g[4], g[2]), nz._amount(g[3], g[4], g[5])) if v)  # noqa: SLF001
        else:
            v = nz._amount(g[6], g[7], g[8])  # noqa: SLF001
            if v:
                out.add(v)
    return out


def value_in_quote(claim: Mapping[str, Any]) -> bool:
    """대조에 쓰는 정규화 값이 인용문에 실제로 있나. 표기 차이(공백·마크다운·전각/반각·+82·오전/오후↔24시간제)는 접는다.

    전화는 숫자열, 시각·요일은 부분집합, 주소는 시군구·도로명·건물번호(지번) 낱말, 의료진은 이름, 가격은 금액.
    값을 읽지 못한 주장(대조에서 claim_unparsed 가 된다)과 그 밖의 항목은 여기서 보지 않는다."""
    from fact_watch.compare import claim_value  # compare 는 verify 를 import 하지 않는다

    field = claim.get("field")
    if field not in ("phone", "hours", "closed_days", "address", "staff", "price"):
        return True
    quote = str(claim.get("quote") or "")
    value = claim_value(str(field), claim.get("raw_value"), claim.get("value"), quote)
    if value is None:
        return True
    q = nz.nfkc(quote)
    if field == "phone":
        return value in nz.extract_phones(q) or value in _digits(q)
    if field in ("hours", "closed_days"):
        days = {d for d in value}
        if not days <= _days_in(q):
            return False
        if field == "hours":
            times = {t for v in value.values() if isinstance(v, Mapping)
                     for t in (_clock(v.get("open")), _clock(v.get("close"))) if t is not None}
            if not times <= _times_in(q):
                return False
        return True
    if field == "address":
        cq = nz.compact(q)
        tokens: List[str] = list((value.get("sigungu") or "").split())
        tokens += [value.get(k) for k in ("road", "building_no", "jibun") if value.get(k)]
        return all(nz.compact(t) in cq for t in tokens)
    if field == "staff":
        return bool(value.get("name")) and value["name"] in nz.compact(q)
    if field == "price":
        amounts = _amounts_in(q)
        return value["min"] in amounts and value["max"] in amounts
    return True


_TIME_IN_TEXT = re.compile(r"(\d{1,2})\s*(?::\s*(\d{2})|시(?:\s*(\d{1,2})\s*분|\s*반)?)")


def _times_in(text: str) -> set:
    out = set()
    for m in _TIME_IN_TEXT.finditer(nz.nfkc(text)):
        h = int(m.group(1))
        mi = int(m.group(2) or m.group(3) or (30 if "반" in m.group(0) else 0))
        out.add((h % 12, mi))
    return out


def echoes_question(claim: Mapping[str, Any], question: Optional[str]) -> bool:
    """주장한 값이 질문 원문에 이미 들어 있나(질문을 따라 말한 것)."""
    q = str(question or "")
    if not q.strip():
        return False
    field = claim.get("field")
    raw = str(claim.get("raw_value") or "")
    if field == "services":
        return False  # '보톡스 하나요?' 에 '안 합니다' 는 따라 말한 것이 아니다
    if len(nz.compact(raw)) >= 2 and nz.compact(raw) in nz.compact(q):
        return True
    if field == "phone":
        phone = nz.normalize_phone(raw)
        return bool(phone and phone in nz.extract_phones(q))
    if field in ("hours", "closed_days"):
        times = _times_in(raw)
        if times and times <= _times_in(q):
            return True
        if field == "closed_days":
            days = nz.parse_day_list(raw)
            q_days = set()
            for m in nz._DAYS_RE.finditer(nz._prep_hours_text(q)):  # noqa: SLF001 - 같은 패키지
                parsed = nz._days_of(m.group(1))  # noqa: SLF001
                if parsed:
                    q_days.update(parsed[0])
            return bool(days) and set(days) <= q_days and bool(re.search(r"휴진|휴무|쉬", q))
        return False
    if field == "staff":
        value = claim.get("value") if isinstance(claim.get("value"), Mapping) else {}
        name = nz.normalize_person_name(value.get("name") or "") or None
        if not name:
            staff = nz.parse_staff([raw])
            name = staff[0]["name"] if staff else None
        return bool(name and name in nz.compact(q))
    if field == "address":
        a = nz.parse_address(raw)
        if a and a.get("road") and a.get("building_no"):
            return nz.compact(f"{a['road']}{a['building_no']}") in nz.compact(q)
        return False
    if field == "price":
        for p in nz.parse_price(raw):
            for qp in nz.parse_price(q):
                if (qp["min"], qp["max"]) == (p["min"], p["max"]):
                    return True
        return False
    if field == "status":
        value = str(claim.get("value") or "")
        words = {"closed": r"폐업|문을?\s*닫", "moved": r"이전|옮", "suspended": r"휴업|휴원|쉬"}.get(value)
        return bool(words and re.search(words, q))
    return False


# ── 공개 함수 ────────────────────────────────────────────────────────

def verify_claim(claim: Mapping[str, Any], answer_text: str, *, names: Sequence[str],
                 branch: Optional[str] = None, competitors: Sequence[str] = (),
                 question: Optional[str] = None) -> Dict[str, Any]:
    """주장 하나를 검사한다. 반환: {"discard_reason": str|None, "branch_mismatch": bool}.

    question 을 안 주면 claim.origin.question 을 쓴다. 지도 주장은 항상 통과(branch_mismatch False).
    """
    origin = claim.get("origin") or {}
    if origin.get("kind") == "map":
        return {"discard_reason": None, "branch_mismatch": False}
    if question is None:
        question = origin.get("question")
    text = str(answer_text or "")
    quote = str(claim.get("quote") or "")
    span = find_quote(text, quote)
    if span is None:
        return {"discard_reason": "quote_not_found", "branch_mismatch": False}
    ctx = context_of(text, *span)
    ours = name_spans(ctx, names)
    if claim.get("about_us") is not True or not ours:
        return {"discard_reason": "not_about_us", "branch_mismatch": False}
    q_span = _Folded(ctx).find(_fold_quote(quote))
    if q_span is None:  # 맥락이 인용문을 다 담지 못한 경우(여러 문단에 걸침) — 원문 기준으로 본다
        q_span = (0, len(ctx))
    qs, qe = q_span
    before = [s for s in ours if s[1] <= qs]
    inside = [s for s in ours if s[0] >= qs and s[1] <= qe]
    after = [s for s in ours if s[0] >= qe]
    if inside:
        between = ""
    elif before:
        between = ctx[before[-1][1]:qs]
    elif after:
        between = ctx[qe:after[0][0]]
    else:
        between = ""
    quote_text = ctx[qs:qe]
    if other_clinic_names(between, names, competitors):
        return {"discard_reason": "other_clinic_between", "branch_mismatch": False}
    if not inside and other_clinic_names(quote_text, names, competitors):
        return {"discard_reason": "other_clinic_between", "branch_mismatch": False}
    if echoes_question(claim, question):
        return {"discard_reason": "echo_of_question", "branch_mismatch": False}
    if claim.get("assertive") is not True or hedged(quote, str(claim.get("raw_value") or ""), claim.get("field")):
        return {"discard_reason": "not_assertive", "branch_mismatch": False}
    if claim.get("field") == "status" and not (status_supported(claim) and status_in_scope(claim, branch)):
        return {"discard_reason": "not_assertive", "branch_mismatch": False}
    if negation_conflict(claim):
        return {"discard_reason": "not_assertive", "branch_mismatch": False}
    if not value_in_quote(claim):
        return {"discard_reason": "value_not_in_quote", "branch_mismatch": False}
    return {"discard_reason": None, "branch_mismatch": branch_check(ctx, branch)}


def apply_verification(claims: Iterable[Mapping[str, Any]], answer_text: str, *, names: Sequence[str],
                       branch: Optional[str] = None, competitors: Sequence[str] = (),
                       question: Optional[str] = None) -> List[Dict[str, Any]]:
    """한 답변의 주장들에 discard_reason·branch_mismatch 를 붙인 사본. 탈락한 것도 버리지 않는다."""
    out: List[Dict[str, Any]] = []
    for claim in claims:
        result = verify_claim(claim, answer_text, names=names, branch=branch, competitors=competitors,
                              question=question)
        copy = dict(claim)
        copy["discard_reason"] = result["discard_reason"]
        copy["branch_mismatch"] = result["branch_mismatch"]
        out.append(copy)
    return out
