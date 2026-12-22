"""항목별 정규화·파서. 기준(병원 정보)과 주장(AI 답변) 양쪽에 같은 함수를 쓴다.

원칙: 해석이 애매하면 추측하지 않는다. 파서는 모르는 것을 None(또는 요일 키 없음)으로 남기고,
호출자는 그것을 '기준 없음'/'확인 필요'로 떨어뜨린다. 틀렸다고 말할 근거는 확실히 읽힌 값뿐이다.

I/O 없음. 표준 라이브러리만 쓴다.
"""
from __future__ import annotations

import re
import unicodedata
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple

DAYS: Tuple[str, ...] = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
HOLIDAY = "holiday"
DAY_KEYS: Tuple[str, ...] = DAYS + (HOLIDAY,)
WEEKDAYS: Tuple[str, ...] = DAYS[:5]
DAY_LABELS = {"mon": "월", "tue": "화", "wed": "수", "thu": "목", "fri": "금", "sat": "토", "sun": "일", HOLIDAY: "공휴일"}


# ── 공통 ─────────────────────────────────────────────────────────────

def nfkc(text: Any) -> str:
    """전각 문자·호환 문자를 펴고 물결·대시를 하나로 모은다."""
    s = unicodedata.normalize("NFKC", str(text or ""))
    s = re.sub(r"[〜∼～]", "~", s)
    s = re.sub(r"[‐‑‒–—―−]", "-", s)
    return s


def compact(text: Any) -> str:
    """공백을 모두 지운 비교용 문자열."""
    return re.sub(r"\s+", "", nfkc(text))


# ── 전화 ─────────────────────────────────────────────────────────────
# ops/inquiry_summary.py 의 마스킹 정규식과 같은 번호 체계(지역번호·휴대폰·070/050·15xx~18xx)를 다룬다.
# 그 모듈은 마스킹용(번호를 지우는 쪽으로 넓게 잡음)이고 import 하면 조사 모듈까지 끌려오므로,
# 여기서는 '번호로 확실한 것만' 잡는 좁은 정규식을 따로 둔다.

_PHONE_CANDIDATE = re.compile(
    r"(?<![\d-])"
    r"(?:\+\s*82[\s.\-)]*(?:\(\s*0\s*\)\s*)?0?|\(?\s*0)"
    r"(\d{1,3})\s*\)?[\s.\-)]*(\d{3,4})[\s.\-]*(\d{4})"
    r"(?![\d-])"
    r"|(?<![\d-])(1[5-8]\d{2})[\s.\-]?(\d{4})(?![\d-])"
)
_VALID_PHONE = re.compile(
    r"^(?:02\d{7,8}|0[3-6][1-5]\d{7,8}|070\d{8}|050\d{8,9}|080\d{7,8}|01[016789]\d{7,8}|1[5-8]\d{6})$"
)


def extract_phones(text: Any) -> List[str]:
    """문자열 속 전화번호(숫자만, +82→0)를 나온 순서대로. 번호 꼴이 아니면 넣지 않는다."""
    out: List[str] = []
    for m in _PHONE_CANDIDATE.finditer(nfkc(text)):
        if m.group(4):
            digits = m.group(4) + m.group(5)
        else:
            digits = "0" + m.group(1) + m.group(2) + m.group(3)
        if _VALID_PHONE.match(digits) and digits not in out:
            out.append(digits)
    return out


def is_virtual_phone(digits: str) -> bool:
    """050x 안심번호(네이버 플레이스 0507 등). 플랫폼이 붙인 중계 번호라 병원 번호와 달라도 틀렸다고 할 수 없다."""
    return digits.startswith("050")


def normalize_phone(text: Any) -> Optional[str]:
    """주장 하나의 전화번호. 번호가 없거나 둘 이상이면 None(어느 쪽을 말한 것인지 모름)."""
    phones = extract_phones(text)
    return phones[0] if len(phones) == 1 else None


# ── 주소 ─────────────────────────────────────────────────────────────

_SIDO: Dict[str, str] = {}
for _short, _longs in {
    "서울": ["서울특별시", "서울시", "서울"],
    "부산": ["부산광역시", "부산시", "부산"],
    "대구": ["대구광역시", "대구시", "대구"],
    "인천": ["인천광역시", "인천시", "인천"],
    "광주": ["광주광역시", "광주"],
    "대전": ["대전광역시", "대전시", "대전"],
    "울산": ["울산광역시", "울산시", "울산"],
    "세종": ["세종특별자치시", "세종시", "세종"],
    "경기": ["경기도", "경기"],
    "강원": ["강원특별자치도", "강원도", "강원"],
    "충북": ["충청북도", "충북"],
    "충남": ["충청남도", "충남"],
    "전북": ["전북특별자치도", "전라북도", "전북"],
    "전남": ["전라남도", "전남"],
    "경북": ["경상북도", "경북"],
    "경남": ["경상남도", "경남"],
    "제주": ["제주특별자치도", "제주도", "제주"],
}.items():
    for _long in _longs:
        _SIDO[_long] = _short
_SIDO_RE = re.compile("^(" + "|".join(sorted(map(re.escape, _SIDO), key=len, reverse=True)) + ")")
_SIGUNGU_TOKEN = re.compile(r"^[가-힣]{1,6}(?:시|군|구)$")
_EUPMYEON_TOKEN = re.compile(r"^[가-힣]{1,6}(?:읍|면)$")
_ROAD_TOKEN = re.compile(r"^(?=[^가-힣]*[가-힣])[가-힣A-Za-z0-9·.]*[가-힣0-9](?:로|길)$")
_ROAD_SUFFIX = re.compile(r"^\d+(?:번)?(?:가)?길$")
_ROAD_WITH_NO = re.compile(r"^(.*[가-힣][가-힣0-9]*(?:로|길))(\d+(?:-\d+)?)(?:번지|번)?$")
_BUILDING_NO = re.compile(r"^(\d+(?:-\d+)?)(?:번지|번)?$")
_DONG_TOKEN = re.compile(r"^([가-힣]+[가-힣0-9]*?)(\d*)(동|리|가)$")
_JIBUN = re.compile(r"^(?:산\s*)?(\d+(?:-\d+)?)(?:번지)?$")
_FLOOR_RE = re.compile(r"(?:(지하|B)\s*(\d{1,2})\s*(?:층|F)?|(?<![\d-])(\d{1,2})\s*(?:층|F\b|f\b))")
_UNIT_RE = re.compile(r"(?<![\d-])(\d{1,5})\s*호(?!선|점|실\b)")


def _sido_of(token: str) -> Tuple[Optional[str], str]:
    m = _SIDO_RE.match(token)
    if not m:
        return None, token
    rest = token[m.end():]
    return _SIDO[m.group(1)], rest


def _clean_dong(name: str, digits: str, suffix: str) -> str:
    # 행정동 번호(역삼1동)는 법정동(역삼동)으로 모은다. '을지로3가' 같은 가는 숫자를 지우지 않는다.
    return f"{name}{suffix}" if suffix == "동" else f"{name}{digits}{suffix}"


def parse_address(text: Any) -> Optional[Dict[str, Optional[str]]]:
    """한국 주소 한 줄 → {sido, sigungu, road, building_no, floor, unit, dong, jibun}. 읽을 것이 없으면 None.

    건물 이름·안내 문구는 버린다. 층·호는 있을 때만 채운다. 지번 주소면 road 가 None 이고 jibun 이 찬다.
    """
    s = nfkc(text)
    if not s.strip():
        return None
    for phone in _PHONE_CANDIDATE.finditer(s):
        s = s.replace(phone.group(0), " ")
    inner = " ".join(re.findall(r"[\(\[]([^\)\]]*)[\)\]]", s))
    main = re.sub(r"[\(\[][^\)\]]*[\)\]]", " ", s)
    floor = unit = None
    fm = _FLOOR_RE.search(main)
    if fm:
        floor = f"B{int(fm.group(2))}" if fm.group(1) else str(int(fm.group(3)))
    um = _UNIT_RE.search(main)
    if um:
        unit = str(int(um.group(1)))
    tokens = [t for t in re.split(r"[\s,/|]+", main) if t]
    out: Dict[str, Optional[str]] = {
        "sido": None, "sigungu": None, "road": None, "building_no": None,
        "floor": floor, "unit": unit, "dong": None, "jibun": None,
    }
    sigungu: List[str] = []
    i = 0
    if tokens and re.fullmatch(r"(?:도로명|지번)?\s*주소\s*[:：]?|위치\s*[:：]?|도로명\s*[:：]?", tokens[0]):
        tokens = tokens[1:]
    if tokens:
        sido, rest = _sido_of(tokens[0])
        if sido:
            out["sido"] = sido
            if rest:
                tokens[0] = rest
            else:
                i = 1
    first = i
    while i < len(tokens):
        tok = tokens[i]
        if (out["road"] is None and out["jibun"] is None and _SIGUNGU_TOKEN.match(tok) and len(sigungu) < 2
                and (i == first or (i > 0 and tokens[i - 1] in sigungu))):
            # 시군구는 주소의 맨 앞(시·도 다음)에서만 읽는다. '3번 출구' 의 출구는 지명이 아니다.
            sigungu.append(tok)
            i += 1
            continue
        if out["road"] is None and _EUPMYEON_TOKEN.match(tok):
            i += 1
            continue
        if out["road"] is None:
            with_no = _ROAD_WITH_NO.match(tok)
            if with_no and not _SIGUNGU_TOKEN.match(with_no.group(1)):
                out["road"] = with_no.group(1)
                out["building_no"] = with_no.group(2)
                i += 1
                continue
            if _ROAD_TOKEN.match(tok) and not _SIGUNGU_TOKEN.match(tok):
                road = tok
                j = i + 1
                if j < len(tokens) and _ROAD_SUFFIX.match(tokens[j]):
                    road += tokens[j]
                    j += 1
                if j < len(tokens):
                    no = _BUILDING_NO.match(tokens[j])
                    if no:
                        out["road"] = road
                        out["building_no"] = no.group(1)
                        i = j + 1
                        continue
                    glued = re.match(r"^(\d+(?:-\d+)?)(?:번지|번)?(?:[,.]|$)", tokens[j])
                    if glued:
                        out["road"] = road
                        out["building_no"] = glued.group(1)
                        i = j + 1
                        continue
                # 건물번호가 없는 도로명은 주소로 확실하지 않다(예: '테헤란로 쪽'). 버린다.
                i = j
                continue
        dm = _DONG_TOKEN.match(tok)
        if dm and out["dong"] is None and not tok.endswith("로가"):
            out["dong"] = _clean_dong(dm.group(1), dm.group(2), dm.group(3))
            if out["road"] is None and i + 1 < len(tokens):
                jm = _JIBUN.match(tokens[i + 1])
                if jm:
                    out["jibun"] = jm.group(1)
                    i += 2
                    continue
        i += 1
    if out["dong"] is None and inner:
        for tok in re.split(r"[\s,/]+", inner):
            dm = _DONG_TOKEN.match(tok)
            if dm and dm.group(3) == "동":
                out["dong"] = _clean_dong(dm.group(1), dm.group(2), dm.group(3))
                break
    out["sigungu"] = " ".join(sigungu) or None
    if not (out["sido"] or out["sigungu"] or out["road"] or out["jibun"]):
        return None
    if not (out["sigungu"] or out["road"] or out["jibun"] or out["dong"]):
        return None  # 시·도만 있는 것은 주소가 아니다
    return out


def sigungu_compatible(a: Optional[str], b: Optional[str]) -> Optional[bool]:
    """시군구 비교. 한쪽이 없으면 None(비교하지 않음). '성남시 분당구' 와 '분당구' 는 같다."""
    if not a or not b:
        return None
    ta, tb = set(a.split()), set(b.split())
    return ta <= tb or tb <= ta


# ── 시각·요일 ────────────────────────────────────────────────────────

_DAY_CHAR = {"월": "mon", "화": "tue", "수": "wed", "목": "thu", "금": "fri", "토": "sat", "일": "sun"}
# 여러 글자 낱말을 한 글자 표지로 먼저 바꾼다. ⓗ 공휴일, ⓦ 평일, ⓢ 주말, ⓐ 매일(7일), ⓨ 연중무휴(7일+공휴일)
_PLACEHOLDER_DAYS = {"ⓗ": (HOLIDAY,), "ⓦ": WEEKDAYS, "ⓢ": ("sat", "sun"), "ⓐ": DAYS, "ⓨ": DAY_KEYS}
_DAY_SYMBOLS = "월화수목금토일ⓗⓦⓢⓐⓨ"
_PARTICLE = r"(?:은|는|엔|에는|에|만|의|도|이|가)?"
_DAY_SEP = r"(?:\s*(?:[·,/、&+]|및|와|과|랑|이랑|~|-|부터|에서)\s*|\s+)"
_DAYS_RE = re.compile(
    rf"(?<![가-힣0-9A-Za-z])([{_DAY_SYMBOLS}](?:{_DAY_SEP}?[{_DAY_SYMBOLS}])*)(?:\s*까지)?{_PARTICLE}(?![가-힣])"
)
_AMPM_PRE = r"(?P<pre>오전|오후|AM|PM|A\.M\.|P\.M\.|낮|밤|저녁|아침|새벽)?\s*"
_AMPM_POST = r"(?:\s*(?P<post>AM|PM|A\.M\.|P\.M\.)(?![A-Za-z]))?"
_TIME_CORE = (
    r"(?:(?P<h>\d{1,2})\s*:\s*(?P<m>\d{2})(?:\s*분)?"
    r"|(?P<h2>\d{1,2})\s*시(?!간)(?:\s*(?P<m2>\d{1,2})\s*분|\s*(?P<half>반))?"
    r"|(?P<noon>정오))"
)
_TIME_RE = re.compile(rf"(?<![\d.:]){_AMPM_PRE}{_TIME_CORE}{_AMPM_POST}(?![\d:])", re.IGNORECASE)
_BARE_HOUR_RE = re.compile(r"(?<![\d.:])(?P<h>\d{1,2})(?=\s*(?:~|-|부터|에서)\s*(?:오전|오후|낮|밤|저녁)?\s*\d{1,2}\s*(?:시|:))")

_KEYWORDS = [
    ("closed_head", r"(?:휴진|휴무|휴원|정기\s*휴)일"),
    ("closed", r"휴진|휴무|휴원|쉼|쉽니다|쉬는\s*날|진료\s*(?:없음|안\s*함|하지\s*않)|문\s*(?:을\s*)?닫"),
    ("lunch", r"점심|휴게|브레이크|lunch|break"),
    ("reception", r"접수|마감"),
    ("night", r"야간"),
    ("halfday", r"(?<![가-힣])(?:오전|오후)(?!\s*\d)"),
    ("uncertain", r"격주|[첫둘셋넷]째|\d\s*째|마지막\s*주|매월|매달|변동|유동|상이|임시|당분간|달라질|바뀔|하절기|동절기|방학|시즌|일부|(?<![가-힣])단\s*[,.]|제외|예외"),
    ("open", r"진료|정상|운영|오픈|영업|시작|open"),
]
_KEYWORD_RE = re.compile("|".join(f"(?P<{name}>{pat})" for name, pat in _KEYWORDS), re.IGNORECASE)


def _prep_hours_text(text: str) -> str:
    s = nfkc(text)
    s = _PHONE_CANDIDATE.sub(" ", s)
    s = re.sub(r"\d{4}\s*[./-]\s*\d{1,2}\s*[./-]\s*\d{1,2}\.?", " ", s)
    s = re.sub(r"\d+\s*년", " ", s)
    s = re.sub(r"\d+\s*월(?!요)", " ", s)
    s = re.sub(r"\d+\s*일(?!요)", " ", s)
    s = re.sub(r"연중\s*무휴|365\s*일|무휴", " ⓨ 진료 ", s)
    s = re.sub(r"법정\s*공휴일|공휴일|국경일|빨간\s*날|공휴", " ⓗ ", s)
    s = re.sub(r"(?:휴진|휴무|휴원|정기\s*휴)일", lambda m: f" {m.group(0).replace('일', '')}일 ", s)
    s = re.sub(r"(?<![가-힣])휴일", " ⓗ ", s)
    s = re.sub(r"평일|주중", " ⓦ ", s)
    s = re.sub(r"주말", " ⓢ ", s)
    s = re.sub(r"매일|날마다|요일\s*무관", " ⓐ ", s)
    s = re.sub(r"([월화수목금토일])요일", r" \1 ", s)
    # 키워드 앞뒤를 띄워 '일휴진'·'토오전' 같은 붙여 쓰기에서도 요일 글자가 홀로 서게 한다.
    s = re.sub(r"(휴진|휴무|휴원|진료|운영|영업|오전|오후|야간|점심|휴게|접수|마감|까지|부터|정상|격주|매주|정기)", r" \1 ", s)
    # '휴진일' 표지를 되살린다(위에서 '휴진 일' 로 벌어졌다).
    s = re.sub(r"(휴진|휴무|휴원|정기)\s+일(?![가-힣])", r"\1일", s)
    return s


def _minutes(h: int, m: int) -> Optional[int]:
    if not (0 <= h <= 24 and 0 <= m < 60) or (h == 24 and m):
        return None
    return h * 60 + m


def _fmt(minutes: int) -> str:
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


def time_to_minutes(value: Optional[str]) -> Optional[int]:
    if not value:
        return None
    m = re.fullmatch(r"(\d{2}):(\d{2})", value)
    return int(m.group(1)) * 60 + int(m.group(2)) if m else None


class _Time:
    __slots__ = ("hour", "minute", "marker", "start", "end")

    def __init__(self, hour: int, minute: int, marker: Optional[str], start: int, end: int) -> None:
        self.hour, self.minute, self.marker, self.start, self.end = hour, minute, marker, start, end


def _read_time(m: "re.Match[str]") -> Optional[_Time]:
    if m.group("noon"):
        return _Time(12, 0, "noon", m.start(), m.end())
    if m.group("h") is not None:
        h, mi = int(m.group("h")), int(m.group("m"))
    else:
        h = int(m.group("h2"))
        mi = 30 if m.group("half") else int(m.group("m2") or 0)
    marker = (m.group("pre") or m.group("post") or "").upper().replace(".", "") or None
    return _Time(h, mi, marker, m.start(), m.end())


def _resolve(t: _Time, *, role: str, ctx: str, ref: Optional[int] = None) -> Optional[int]:
    """시각을 분으로. role=open|close|lunch. 오전/오후 표시가 없고 애매하면 None."""
    h, mi, mk = t.hour, t.minute, t.marker
    if mk == "NOON":
        return 12 * 60
    if mk in ("오후", "PM", "저녁", "밤"):
        if h < 12:
            h += 12
        elif mk == "밤" and h == 12:
            h = 24
        return _minutes(h, mi)
    if mk in ("오전", "AM", "아침", "새벽"):
        if h == 12:
            h = 0
        return _minutes(h, mi) if h <= 12 else None
    if mk == "낮":
        return _minutes(h + 12 if 1 <= h <= 5 else h, mi)
    if h >= 13 or h == 0:
        return _minutes(h, mi)
    # 표시 없는 1~12시
    if role == "lunch":
        return _minutes(h + 12 if 1 <= h <= 5 else h, mi)
    if role == "close":
        if ref is not None:
            base = _minutes(h, mi)
            if base is not None and base <= ref and h < 12:
                return _minutes(h + 12, mi)
            return base
        if 1 <= h <= 8 or ctx == "night":
            return _minutes(h + 12 if h < 12 else h, mi)
        return None  # '11시까지' — 오전인지 밤인지 모른다
    # open
    if 7 <= h <= 12:
        return _minutes(h, mi)
    return None  # '2시부터' — 새벽 2시인지 오후 2시인지 모른다


class _Group:
    def __init__(self, days: Sequence[str], size: int, subgroups: Optional[Dict[str, Tuple[str, ...]]] = None) -> None:
        self.days = tuple(days)
        self.size = size
        # 요일마다 그 요일을 가리킨 표현의 묶음. 하나씩 적은 요일(월·수·금)은 (그 요일,), '평일'·'월~금' 은 묶음 전체.
        self.subgroups = dict(subgroups) if subgroups is not None else {d: tuple(days) for d in days}
        self.used = False
        self.open_word = False
        self.halfday = False
        self.uncertain = False


def _days_of(run: str) -> Optional[Tuple[List[str], int, Dict[str, Tuple[str, ...]]]]:
    """요일 덩어리 문자열 → (요일 목록, 구체성, 요일별 묶음). '월~금' 은 범위, '월·수·금' 은 목록."""
    symbols = [c for c in run if c in _DAY_SYMBOLS]
    if not symbols:
        return None
    parts = re.split(r"\s*(?:~|-|부터|에서)\s*", run)
    expanded: List[List[str]] = [[c for c in seg if c in _DAY_SYMBOLS] for seg in parts]
    seen: List[str] = []
    subs: Dict[str, Tuple[str, ...]] = {}

    def add(days: Sequence[str], group: Tuple[str, ...]) -> None:
        for d in days:
            if d not in seen:
                seen.append(d)
                subs[d] = group

    for idx, chars in enumerate(expanded):
        if not chars:
            return None
        if idx > 0:
            # 범위: 앞 덩어리의 마지막 요일 ~ 이 덩어리의 첫 요일
            a, b = expanded[idx - 1][-1], chars[0]
            if a not in _DAY_CHAR or b not in _DAY_CHAR:
                return None
            ia, ib = DAYS.index(_DAY_CHAR[a]), DAYS.index(_DAY_CHAR[b])
            if ib < ia:
                return None
            span = tuple(DAYS[ia: ib + 1])
            for d in span:
                if d in seen:
                    subs[d] = span
            add(span, span)
            chars = chars[1:]
        for c in chars:
            if c in _DAY_CHAR:
                add([_DAY_CHAR[c]], (_DAY_CHAR[c],))
            elif c == "ⓨ":
                for d in _PLACEHOLDER_DAYS[c]:
                    add([d], (d,))  # 연중무휴는 요일마다 단정한 것
            else:
                group = tuple(_PLACEHOLDER_DAYS[c])
                add(group, group)
    size = 9 if "ⓨ" in symbols else len(seen)
    return seen, size, subs


def _tokenize_hours(text: str) -> List[Tuple[str, int, int, Any]]:
    """(kind, start, end, payload) 토큰을 위치순으로."""
    s = text
    tokens: List[Tuple[str, int, int, Any]] = []
    taken = [False] * (len(s) + 1)

    def free(a: int, b: int) -> bool:
        return not any(taken[a:b])

    def take(a: int, b: int) -> None:
        for k in range(a, b):
            taken[k] = True

    for m in _TIME_RE.finditer(s):
        t = _read_time(m)
        if t and free(m.start(), m.end()):
            tokens.append(("time", m.start(), m.end(), t))
            take(m.start(), m.end())
    for m in _BARE_HOUR_RE.finditer(s):
        if free(m.start(), m.end()):
            tokens.append(("time", m.start(), m.end(), _Time(int(m.group("h")), 0, None, m.start(), m.end())))
            take(m.start(), m.end())
    for m in _DAYS_RE.finditer(s):
        if not free(m.start(1), m.end(1)):
            continue
        run = m.group(1)
        # '수 있다/없다' 의 수는 요일이 아니다.
        if run == "수" and re.match(r"\s*(?:있|없)", s[m.end():]):
            continue
        parsed = _days_of(run)
        if parsed:
            tokens.append(("days", m.start(), m.end(), parsed))
            take(m.start(), m.end())
    for m in _KEYWORD_RE.finditer(s):
        if free(m.start(), m.end()):
            tokens.append((m.lastgroup or "", m.start(), m.end(), m.group(0)))
            take(m.start(), m.end())
    for m in re.finditer(r"[~\-]|부터|까지|[:：]|[\(\)\[\]]|에서", s):
        if free(m.start(), m.end()):
            tokens.append(("punct", m.start(), m.end(), m.group(0)))
    tokens.sort(key=lambda tok: tok[1])
    return tokens


class _Assign:
    __slots__ = ("day", "attr", "value", "size", "group")

    def __init__(self, day: str, attr: str, value: Any, g: "_Group") -> None:
        self.day, self.attr, self.value, self.size = day, attr, value, g.size
        # 이 말이 가리킨 요일 묶음. '연중무휴' 는 묶음 표현이어도 요일마다 단정한 것으로 본다.
        self.group = g.subgroups.get(day, (day,))


def _parse_line(text: str, default_days: Optional[Sequence[str]], assigns: List[_Assign],
                lunches: List[Tuple[int, int]], uncertain_days: Set[str]) -> bool:
    """한 줄을 읽어 assigns 에 더한다. 어느 요일에도 붙지 않는 시각이 남으면 False."""
    tokens = _tokenize_hours(_prep_hours_text(text))
    ok = True
    group: Optional[_Group] = None
    groups: List[_Group] = []
    seen_days = False
    pending_closed = False
    pending_uncertain = False
    ctx_lunch = False
    ctx_reception = False
    ctx_night = False
    i = 0

    def finish(g: Optional[_Group]) -> None:
        if g is None:
            return
        if g.uncertain:
            uncertain_days.update(g.days)
            return
        if not g.used and g.open_word and not g.halfday:
            for d in g.days:
                assigns.append(_Assign(d, "status", "open", g))
        elif not g.used and g.open_word and g.halfday:
            # '토요일 오전 진료' — 여는 날인 것은 확실, 시각은 모른다. 더 넓은 말(평일 10~19)의 시각도 쓰지 않는다.
            for d in g.days:
                assigns.append(_Assign(d, "status", "open", g))
                assigns.append(_Assign(d, "open", _UNKNOWN, g))
                assigns.append(_Assign(d, "close", _UNKNOWN, g))

    def target() -> Optional[_Group]:
        nonlocal group
        if group is not None:
            return group
        if not seen_days and default_days:
            group = _Group(default_days, len(default_days) + 1)  # 요일 없는 시각은 평일로, 명시보다 약하게
            groups.append(group)
            return group
        return None

    def set_range(g: _Group, open_m: Optional[int], close_m: Optional[int]) -> None:
        g.used = True
        if g.uncertain:
            return
        for d in g.days:
            assigns.append(_Assign(d, "status", "open", g))
            if open_m is not None:
                assigns.append(_Assign(d, "open", open_m, g))
            if close_m is not None:
                assigns.append(_Assign(d, "close", close_m, g))

    while i < len(tokens):
        kind, start, end, payload = tokens[i]
        nxt = tokens[i + 1] if i + 1 < len(tokens) else None
        if kind == "days":
            days, size, subs = payload
            if group is not None and not group.used and not group.open_word and tokens[i - 1][0] == "days":
                # 연달아 나온 요일 덩어리는 하나로 합친다.
                merged = list(group.days) + [d for d in days if d not in group.days]
                for d in days:
                    group.subgroups.setdefault(d, subs.get(d, (d,)))
                group.days, group.size = tuple(merged), len(merged)
            else:
                finish(group)
                group = _Group(days, size, subs)
                groups.append(group)
            seen_days = True
            if pending_uncertain:
                group.uncertain = True
                pending_uncertain = False
            if pending_closed:
                group.used = True
                if not group.uncertain:
                    for d in group.days:
                        assigns.append(_Assign(d, "status", "closed", group))
            i += 1
            continue
        if kind == "closed_head":
            pending_closed = True
            finish(group)
            group = None
            i += 1
            continue
        if kind == "closed":
            g = group
            if g is not None and not g.used:
                g.used = True
                if g.halfday:
                    uncertain_days.update(g.days)  # 반나절 휴진 — 시각을 모른다
                elif not g.uncertain:
                    for d in g.days:
                        assigns.append(_Assign(d, "status", "closed", g))
            elif nxt is not None and nxt[0] == "punct" and nxt[3] in (":", "："):
                pending_closed = True
            i += 1
            continue
        if kind == "uncertain":
            if nxt is not None and nxt[0] == "days":
                pending_uncertain = True
            elif group is not None:
                group.uncertain = True
                uncertain_days.update(group.days)
            else:
                pending_uncertain = True
            i += 1
            continue
        if kind == "lunch":
            ctx_lunch = True
            i += 1
            continue
        if kind == "reception":
            ctx_reception = True
            i += 1
            continue
        if kind == "night":
            ctx_night = True
            i += 1
            continue
        if kind == "halfday":
            if group is not None:
                group.halfday = True
            i += 1
            continue
        if kind == "open":
            if group is not None:
                group.open_word = True
            i += 1
            continue
        if kind == "time":
            t: _Time = payload
            # 범위인가: time (punct ~|-|부터|에서) time
            j = i + 1
            sep = None
            while j < len(tokens) and tokens[j][0] == "punct" and tokens[j][3] in ("~", "-", "부터", "에서"):
                sep = tokens[j][3]
                j += 1
            # '10시부터 15시까지' 처럼 사이에 '까지' 가 없어도 된다
            if sep is not None and j < len(tokens) and tokens[j][0] == "time":
                t2: _Time = tokens[j][3]
                end_idx = j + 1
                if end_idx < len(tokens) and tokens[end_idx][0] == "punct" and tokens[end_idx][3] == "까지":
                    end_idx += 1
                followed_by_reception = end_idx < len(tokens) and tokens[end_idx][0] == "reception"
                if ctx_reception or followed_by_reception:
                    ctx_reception = False
                    i = end_idx + (1 if followed_by_reception else 0)
                    continue
                if ctx_lunch:
                    a = _resolve(t, role="lunch", ctx="")
                    b = _resolve(t2, role="lunch", ctx="", ref=a)
                    if a is not None and b is not None and b > a:
                        lunches.append((a, b))
                    else:
                        ok = False
                    ctx_lunch = False
                    i = end_idx
                    continue
                g = target()
                if g is None:
                    ok = False
                    i = end_idx
                    continue
                a = _resolve(t, role="open", ctx="night" if ctx_night else "")
                if a is not None and t.marker in ("오전", "AM") and t2.marker is None and t2.hour < 12:
                    b = _resolve(t2, role="close", ctx="", ref=a)
                else:
                    b = _resolve(t2, role="close", ctx="night" if ctx_night else "", ref=a)
                if a is None or b is None or b <= a:
                    g.used = True
                    uncertain_days.update(g.days)
                else:
                    set_range(g, a, b)
                i = end_idx
                continue
            # 홑 시각
            prev_tok = tokens[i - 1] if i > 0 else None
            after = tokens[i + 1] if i + 1 < len(tokens) else None
            # '6시 마감'(앞에 '접수' 없음)은 진료를 마치는 시각이다. '6시 접수'·'접수 마감 6시'는 진료시간이 아니다.
            closing_word = (after is not None and after[0] == "reception" and after[3] == "마감" and not ctx_reception)
            if (after is not None and after[0] == "reception" and not closing_word) or ctx_reception:
                ctx_reception = False
                i += 2 if (after is not None and after[0] == "reception") else 1
                continue
            role = None
            if closing_word:
                role = "close"
            elif after is not None and after[0] == "punct" and after[3] == "까지":
                role = "close"
            elif prev_tok is not None and prev_tok[0] == "punct" and prev_tok[3] in ("~", "-"):
                role = "close"
            elif after is not None and after[0] == "punct" and after[3] == "부터":
                role = "open"
            elif after is not None and after[0] == "open" and re.match(r"오픈|open|시작", after[3], re.IGNORECASE):
                role = "open"  # '11시 오픈'·'10시 진료 시작'
            elif (after is not None and after[0] == "open" and i + 2 < len(tokens) and tokens[i + 2][0] == "open"
                  and re.match(r"시작", tokens[i + 2][3])):
                role = "open"
            if role is None and group is not None and not ctx_lunch:
                # 여는 시각인지 닫는 시각인지 이 말 안에서 정해지지 않는다('토 14:00', '월요일 오전 10시').
                # 추측하지 않는다 — 그 요일은 '모름'(주장이면 대조기가 인용문의 방향 낱말을 따로 본다).
                group.used = True
                uncertain_days.update(group.days)
                i += 1
                continue
            if role is None or group is None or ctx_lunch:
                ok = False
                i += 1
                continue
            mins = _resolve(t, role=role, ctx="night" if ctx_night else "")
            group.used = True
            if mins is None:
                uncertain_days.update(group.days)
            elif not group.uncertain:
                for d in group.days:
                    assigns.append(_Assign(d, "status", "open", group))
                    assigns.append(_Assign(d, role, mins, group))
            i += 1
            continue
        i += 1
    finish(group)
    return ok


def parse_hours(lines: Iterable[Any], *, default_days: Optional[Sequence[str]] = WEEKDAYS
                ) -> Tuple[str, Optional[Dict[str, Any]]]:
    state, value, _ = parse_hours_detail(lines, default_days=default_days)
    return state, value


def parse_hours_detail(lines: Iterable[Any], *, default_days: Optional[Sequence[str]] = WEEKDAYS
                       ) -> Tuple[str, Optional[Dict[str, Any]], Dict[str, Tuple[str, ...]]]:
    """진료시간 원자료 → (state, value).

    value: {"mon": {"open": "10:00", "close": "19:00"} | None(쉼), …, "holiday": …, "lunch": {...}}.
    언급 없는 요일·애매한 요일은 키가 없다(모름). 여는 날인데 시각을 모르면 open/close 가 None.
    default_days: 요일 없이 적힌 시각을 붙일 요일(기준 원자료는 평일). 주장에는 None 을 줘 추측하지 않는다.
    """
    raw = [str(x) for x in (lines or []) if str(x or "").strip()]
    groups: Dict[str, Tuple[str, ...]] = {}
    if not raw:
        return "missing", None, groups
    assigns: List[_Assign] = []
    lunches: List[Tuple[int, int]] = []
    uncertain: Set[str] = set()
    all_ok = True
    for entry in raw:
        for line in re.split(r"[\n;]+", entry):
            if line.strip():
                all_ok = _parse_line(line, default_days, assigns, lunches, uncertain) and all_ok
    if not all_ok:
        return "unparsed", None, {}
    value: Dict[str, Any] = {}
    for day in DAY_KEYS:
        if day in uncertain:
            continue
        per = [a for a in assigns if a.day == day]
        if not per:
            continue
        status = _pick(per, "status")
        if status is _CONFLICT or status is None:
            continue
        stat = [a for a in per if a.attr == "status"]
        best = min(a.size for a in stat)
        groups[day] = next(a.group for a in stat if a.size == best)
        if status == "closed":
            value[day] = None
            continue
        open_m = _pick(per, "open")
        close_m = _pick(per, "close")
        if open_m is _CONFLICT or close_m is _CONFLICT:
            continue
        # 쉰다는 말이 시각보다 더 구체적이면(목요일 휴진 vs 평일 시각) 위에서 closed 로 끝났다.
        value[day] = {
            "open": _fmt(open_m) if isinstance(open_m, int) else None,
            "close": _fmt(close_m) if isinstance(close_m, int) else None,
        }
    if not value:
        return "unparsed", None, {}
    distinct = sorted(set(lunches))
    if len(distinct) == 1:
        value["lunch"] = {"start": _fmt(distinct[0][0]), "end": _fmt(distinct[0][1])}
    return "ok", value, {d: g for d, g in groups.items() if d in value}


_CONFLICT = object()
_UNKNOWN = "?"  # 여는 날이지만 시각을 모른다고 명시된 것(넓은 말의 시각을 덮는다)


def _pick(assigns: List[_Assign], attr: str) -> Any:
    """가장 구체적인(요일 수가 적은) 말이 이긴다. 같은 구체성에서 값이 다르면 충돌."""
    cands = [a for a in assigns if a.attr == attr]
    if attr != "status":
        # 쉬는 날로 정해진 말보다 덜 구체적인 시각은 버린다.
        pass
    if not cands:
        return None
    best = min(a.size for a in cands)
    values = {a.value for a in cands if a.size == best}
    if len(values) > 1:
        return _CONFLICT
    return values.pop()


def closed_days_from_hours(value: Optional[Dict[str, Any]]) -> List[str]:
    """진료시간 값에서 쉬는 요일(None)만 요일 순서대로."""
    if not value:
        return []
    return [d for d in DAY_KEYS if d in value and value[d] is None]


def parse_day_list(text: Any) -> Optional[List[str]]:
    """'일요일, 공휴일' 처럼 요일만 적힌 문자열 → 요일 목록. 요일 말고 다른 내용이 있으면 None."""
    found = parse_day_list_detail(text)
    return [d for d in DAY_KEYS if d in found] if found else None


def parse_day_list_detail(text: Any) -> Dict[str, Tuple[str, ...]]:
    """parse_day_list 와 같고, 요일마다 그 요일을 가리킨 묶음('주말' → (sat, sun))을 함께 준다. 못 읽으면 {}."""
    s = _prep_hours_text(str(text or ""))
    found: Dict[str, Tuple[str, ...]] = {}
    rest = s
    for m in _DAYS_RE.finditer(s):
        parsed = _days_of(m.group(1))
        if not parsed:
            return {}
        for d in parsed[0]:
            found.setdefault(d, parsed[2].get(d, (d,)))
        rest = rest.replace(m.group(0), " ", 1)
    rest = re.sub(r"[\s,·/、&+]|매주|및|와|과|휴진|휴무|휴원|쉼|정기|입니다|이다|요일", "", rest)
    if not found or rest:
        return {}
    return found


# ── 운영 상태 ────────────────────────────────────────────────────────

# 운영 상태를 직접 말하는 표현. 이 표에 걸리지 않으면 폐업·이전·휴업 '단정'으로 보지 않는다.
# '이전'은 동사꼴(이전했·이전한·이전 개원…)만 — '이전에(예전에)'·'이전 글'·'이전과' 는 다른 뜻이다.
STATUS_EXPRESSIONS: Tuple[Tuple[str, str], ...] = (
    ("closed", r"폐업|폐원|폐점|문\s*을?\s*닫았|문\s*을?\s*닫은\s*상태|영업\s*을?\s*종료|운영\s*을?\s*종료|"
               r"없어졌|사라졌|더\s*이상\s*(?:운영|진료|영업)\s*(?:을|를)?\s*(?:하지|하고\s*있지)\s*않"),
    ("moved", r"(?:확장\s*)?이전(?:했|하였|함|됨|되었|되어|해서|하여|한|된|\s*개원|\s*오픈)|자리\s*를?\s*옮|옮겼|"
              r"옮겨\s*갔|이사했|이사\s*갔"),
    ("suspended", r"휴업|휴원\s*중|임시\s*휴원|임시\s*휴진|장기\s*휴진|휴진\s*중|운영\s*을?\s*중단|"
                  r"진료\s*를?\s*중단|영업\s*을?\s*중단"),
)
STATUS_OPEN_EXPRESSION = r"정상\s*(?:운영|진료|영업)|운영\s*중|영업\s*중|진료\s*중"
# '지금 그 주소에 없다'가 분명한 표현. 이전(moved)을 1단계로 남기는 것은 이 표현이 있는 문장뿐이다(검증 단계).
# '이전하여 현재 위치에서는 진료하지 않습니다' 의 '않' 은 이전을 부정하는 말이 아니므로 부정 검사보다 먼저 본다.
MOVED_NOW_EXPRESSION = (
    r"(?:그|이|기존|해당|현재|원래|옛)\s*(?:자리|주소|위치|장소|건물)\s*(?:에서|에|엔)?\s*(?:는|은)?\s*"
    r"(?:더\s*이상\s*)?(?:없|(?:진료|운영|영업)\s*(?:을|를)?\s*하?지\s*않)"
)
MOVED_NOW_RE = re.compile(MOVED_NOW_EXPRESSION)
# 표현 바로 뒤(같은 문장 16자 안)의 부정: '폐업하지 않았', '이전한 것은 아니', '휴업 중이 아니', '폐업 안 했'
_STATUS_NEG_AFTER = re.compile(r"^[^.!?。\n]{0,16}?(?:지\s*않|않았|않습|않아|않는|아니|아닙|안\s*(?:했|함|합|해))")
_STATUS_RES = [(status, re.compile(pat)) for status, pat in STATUS_EXPRESSIONS]


def detect_status(text: Any) -> Optional[str]:
    """문장 속 운영 상태 표현 → closed|moved|suspended, 부정되었거나 '정상 운영'이면 open, 표현이 없으면 None."""
    s = nfkc(text)
    now_gone = MOVED_NOW_RE.search(s)
    if now_gone:
        return "open" if re.match(r"^[^.!?。\n]{0,12}?(?:아니|아닙)", s[now_gone.end():]) else "moved"
    hits: List[Tuple[int, int, str]] = []
    for status, rx in _STATUS_RES:
        for m in rx.finditer(s):
            hits.append((m.start(), m.end(), status))
    if hits:
        start, end, status = min(hits)
        return "open" if _STATUS_NEG_AFTER.search(s[end:]) else status
    if re.search(STATUS_OPEN_EXPRESSION, s):
        return "open"
    return None


# ── 의료진 ───────────────────────────────────────────────────────────

# 직함 묶음. GENERIC 은 무엇과도 어긋나지 않는다(원장은 개원가에서 의사 누구에게나 쓴다).
TITLE_GROUPS: Dict[str, str] = {
    "대표원장": "head", "공동대표원장": "head", "병원장": "head", "대표의": "head", "대표": "head", "총괄원장": "head",
    "의원장": "head",
    "부원장": "deputy",
    "진료원장": "staff", "전담원장": "staff", "협진원장": "staff", "봉직의": "staff",
    "원장": "generic", "전문의": "generic", "의사": "generic", "선생": "generic", "박사": "generic",
    "교수": "generic", "닥터": "generic", "의료진": "generic",
}
_TITLE_ALT = "|".join(
    sorted((re.sub(r"(대표|총괄|진료|전담|협진|공동대표)(원장)", r"\1\\s?\2", t) for t in TITLE_GROUPS
            if t not in ("대표", "의료진", "의사")), key=len, reverse=True)
)
_NAME = r"[가-힣]{2,4}"
_NAME_STOP = {
    "대표", "공동", "진료", "담당", "총괄", "전문", "의료", "의료진", "병원", "의원", "소속", "출신", "우리", "저희",
    "해당", "모든", "여러", "상담", "협진", "전담", "피부", "성형", "치과", "한의", "현재", "이전", "그리고", "또한",
    "원장", "부원장", "대표원장", "병원장", "선생", "교수", "박사", "의사", "닥터", "에서", "으로", "님과",
}
_STAFF_PATTERNS = [
    re.compile(rf"(?<![가-힣])(?P<name>{_NAME})\s*\(\s*(?P<title>{_TITLE_ALT})\s*님?\s*[,)]"),
    re.compile(rf"(?<![가-힣])(?P<name>{_NAME}?)\s*(?P<title>{_TITLE_ALT})(?:님)?(?![가-힣])"),
    re.compile(rf"(?<![가-힣])(?P<title>{_TITLE_ALT})님?(?:\s*[:：]\s*|\s+)(?P<name>{_NAME})(?![가-힣])"),
]


def normalize_title(title: Any) -> Optional[str]:
    t = compact(title).rstrip("님") if title else ""
    if not t:
        return None
    return t


def title_group(title: Any) -> Optional[str]:
    t = normalize_title(title)
    if not t:
        return None
    return TITLE_GROUPS.get(t)


def titles_compatible(claimed: Any, reference: Any) -> bool:
    """직함 동의어 판정. 한쪽이 없거나 표에 없는 직함이면 어긋난다고 하지 않는다."""
    a, b = title_group(claimed), title_group(reference)
    if a is None or b is None or a == "generic" or b == "generic":
        return True
    return a == b


def normalize_person_name(name: Any) -> str:
    return compact(name).rstrip("님")


def _valid_name(name: str) -> bool:
    if name in _NAME_STOP or len(name) < 2:
        return False
    if re.search(r"(과|원|의|진|학|실|팀|센터|점|병원|의원)$", name):
        return False
    return True


def parse_staff(lines: Iterable[Any]) -> List[Dict[str, Optional[str]]]:
    """'홍길동 대표원장(피부과 전문의)' 같은 줄들 → [{name, title}]. 이름·직함이 붙어 있는 것만 읽는다."""
    out: List[Dict[str, Optional[str]]] = []
    seen: Set[str] = set()
    for line in lines or []:
        s = nfkc(line)
        found: List[Tuple[int, str, str]] = []
        spans: List[Tuple[int, int]] = []
        for pattern in _STAFF_PATTERNS:
            for m in pattern.finditer(s):
                name = normalize_person_name(m.group("name"))
                if not _valid_name(name):
                    continue
                a, b = m.span("name")
                if any(not (b <= x or a >= y) for x, y in spans):
                    continue
                spans.append((a, b))
                found.append((a, name, normalize_title(m.group("title")) or ""))
        for _, name, title in sorted(found):
            if name in seen:
                continue
            seen.add(name)
            out.append({"name": name, "title": title or None})
    return out


def name_similar(a: str, b: str) -> bool:
    """같은 길이에 한 글자만 다른 이름(표기 차이 후보)."""
    if len(a) != len(b) or a == b or len(a) < 2:
        return False
    return sum(x != y for x, y in zip(a, b)) == 1


# ── 가격 ─────────────────────────────────────────────────────────────

_QTY_UNITS = [
    (r"유닛|units?|u(?![a-z])", "유닛"), (r"cc", "cc"), (r"ml", "ml"), (r"샷|shots?", "샷"), (r"회", "회"),
    (r"부위", "부위"), (r"줄", "줄"), (r"앰플", "앰플"), (r"바이알|vial", "바이알"), (r"kj", "kj"), (r"mg", "mg"),
    (r"개월", "개월"), (r"라인", "라인"), (r"개", "개"), (r"병", "병"),
]
_QTY_RE = re.compile(
    r"(?<![\d.])(\d+(?:\.\d+)?)\s*(" + "|".join(p for p, _ in _QTY_UNITS) + r")(?![가-힣a-z])", re.IGNORECASE
)
_AMOUNT_ONE = r"(\d+(?:[.,]\d+)*)\s*(만)?\s*(?:(\d)\s*천)?"
_AMOUNT_RE = re.compile(rf"{_AMOUNT_ONE}\s*(?:원)?\s*(?:~|-)\s*{_AMOUNT_ONE}\s*원|{_AMOUNT_ONE}\s*원")
_ITEM_NOISE = re.compile(r"가격|비용|정가|금액|요금|부가세|vat\s*(?:별도|포함)?|별도|포함|기준|약|[:：()\[\]~\-,./+·]", re.IGNORECASE)


def _amount(num: Optional[str], man: Optional[str], cheon: Optional[str]) -> Optional[int]:
    if not num:
        return None
    try:
        value = float(num.replace(",", "")) if "," in num else float(num)
    except ValueError:
        return None
    if man:
        value = value * 10000 + (int(cheon) * 1000 if cheon else 0)
    elif cheon:
        return None
    return int(round(value))


def _qty_label(num: str, unit: str) -> str:
    for pattern, label in _QTY_UNITS:
        if re.fullmatch(pattern, unit, re.IGNORECASE):
            return f"{num.rstrip('0').rstrip('.') if '.' in num else num}{label}"
    return f"{num}{unit.lower()}"


def normalize_item_name(text: Any) -> str:
    s = _ITEM_NOISE.sub(" ", nfkc(text).lower())
    return re.sub(r"\s+", "", s)


def parse_price(text: Any) -> List[Dict[str, Any]]:
    """'보톡스 100유닛 5만원' → [{item, qty, min, max}]. 시술명이나 금액이 없으면 빈 목록."""
    out: List[Dict[str, Any]] = []
    last_item = ""
    for piece in re.split(r"(?<!\d),|,(?!\d)|[/;\n]|(?<=원)\s+(?=[가-힣A-Za-z])", nfkc(text)):
        m = _AMOUNT_RE.search(piece)
        if not m:
            continue
        g = m.groups()
        if g[0] is not None:
            lo = _amount(g[0], g[1] or g[4], g[2])
            hi = _amount(g[3], g[4], g[5])
        else:
            lo = hi = _amount(g[6], g[7], g[8])
        if lo is None or hi is None or lo <= 0 or hi < lo:
            continue
        head = piece[: m.start()]
        qm = None
        for cand in _QTY_RE.finditer(head):
            qm = cand
        qty = _qty_label(qm.group(1), qm.group(2)) if qm else None
        item_text = _QTY_RE.sub(" ", head)
        item = normalize_item_name(item_text)
        if not item:
            item = last_item
        if not item:
            continue
        last_item = item
        out.append({"item": item, "qty": qty, "min": lo, "max": hi})
    return out


# ── 진료 항목 ────────────────────────────────────────────────────────

def normalize_service(text: Any) -> str:
    return re.sub(r"[\s·,/()\[\]]+", "", nfkc(text).lower())


# ── 상호(지도) ───────────────────────────────────────────────────────

_BRANCH_TAIL = re.compile(r"^(.*?)[\s(\[]+([가-힣A-Za-z0-9]{1,10}(?:본점|지점|점))[)\]]?\s*$")


def split_place_name(name: Any) -> Tuple[str, Optional[str]]:
    """'○○피부과 강남점' → ('○○피부과', '강남점'). 공백·괄호를 지운 상호와 지점명."""
    s = nfkc(name).strip()
    m = _BRANCH_TAIL.match(s)
    branch = None
    if m and m.group(1).strip():
        s, branch = m.group(1), m.group(2)
    base = re.sub(r"[\s()\[\]·]+", "", s)
    return base, branch


# 상호 끝의 법정·일반 접미어(의료법상 명칭 등). 앞이 긴 것부터. (접미어, 바꿀 말) — '치과의원'은 '치과'로 남긴다.
# '피부과'·'치과'·'한의원' 같은 진료 종류 낱말은 지우지 않는다(다른 병원을 같은 병원으로 보지 않게).
PLACE_SUFFIXES: Tuple[Tuple[str, str], ...] = (
    ("치과의원", "치과"), ("치과병원", "치과"), ("의료원", ""), ("클리닉", ""), ("의원", ""),
    ("병원", ""),
)
_KEEP_SUFFIXES = ("한의원", "한방병원", "요양병원")
_LATIN_RE = re.compile(r"[A-Za-z&.'’\-]+")


def strip_place_suffix(base: Any) -> str:
    """정규화한 상호(공백·괄호 없음)에서 영문 병기와 끝의 법정 접미어를 지운다. 남는 것이 2자 미만이면 그대로."""
    s = str(base or "")
    hangul = _LATIN_RE.sub("", s)
    if len(hangul) >= 2:
        s = hangul
    if s.endswith(_KEEP_SUFFIXES):
        return s
    for suffix, repl in PLACE_SUFFIXES:
        if s.endswith(suffix):
            stripped = s[: -len(suffix)] + repl
            return stripped if len(stripped) >= 2 else s
    return s


def normalize_branch(branch: Any) -> Optional[str]:
    b = compact(branch)
    if not b:
        return None
    return b


def branch_stem(branch: Any) -> Optional[str]:
    b = normalize_branch(branch)
    if not b:
        return None
    return re.sub(r"(본점|지점|점)$", "", b) or b
