"""promptgen.language — 언어 테이블·언어 혼합/셀 배분기·언어별 규칙/표기 힌트·다국어 태그 정규화·언어 인지 품질 필터(길이/의문형/말투).

02_generate_prompts.py 에서 분리(동작 불변). 엔트리포인트·main 은 02 에 남아 있다.
"""

import re
from collections import defaultdict
from typing import Any, Dict, List, Tuple

from common.registry import LANG_TAGS as _REGISTRY_LANG_TAGS, LANGS as _REGISTRY_LANGS

from .settings import ALLOWED_TAIL_TOKENS, FORMAL_TOKENS, LENGTH_MAX, LENGTH_MIN, pick_personas
from .runtime import GenerationCompletenessError


# ──────────────────────────────────────────────────────────────────────
# [v9] 언어별 출력 규칙 — 언어 혼합 네이티브 생성(audit_settings.language_mix)
#   번역 매트릭스(languages)가 "같은 의도를 다른 언어로" 라면, language_mix 는
#   "언어권마다 실제로 다른 질문을 묻는다"는 전제로 셀 단위 언어를 배분한다.
# ──────────────────────────────────────────────────────────────────────

LANGUAGE_AUDIENCE = {"ko": "한국", "ja": "일본", "en": "영어권", "zh": "중국어권", "es": "스페인어권"}


LANGUAGE_RULES = {
    "ko": (
        "- 각 질문은 25~120자 정도의 자연스러운 한국어 구어체일 것 (페르소나·조건 박으면 길어진다)\n"
        "- 반말 또는 친근한 톤, 존댓말 금지"
    ),
    "ja": (
        "- 출력은 반드시 **일본어**. 위 예시·지시문이 한국어여도 질문 자체는 전부 일본어로 쓸 것\n"
        "- 일본 소비자가 ChatGPT에 실제로 치는 말투: です・ます체와 캐주얼체를 섞되 과도한 경어(〜いただけますでしょうか)는 금지, "
        "20~90자\n"
        "- 화자 설정(페르소나)의 거주지·상황을 그대로 유지할 것 — 일본 거주 여행자를 한국 거주 직장인처럼 바꾸지 말 것\n"
        "- 한국 방문 맥락(旅行, 滞在日数, 日本語対応, 予約, 料金表, ダウンタイム 등)이 자연스럽게 드러나게\n"
        "- 시술명·병원명은 일본어권에서 통용되는 표기(ウルセラ, サーマクール, ポテンツァ, XERF 등)를 쓸 것"
    ),
    "en": (
        "- Output must be in **English** only, even though the examples and instructions above are in Korean\n"
        "- Casual, first-person phrasing a real person types into ChatGPT (contractions OK), 12~45 words\n"
        "- Keep the persona's residence and situation as given (an overseas visitor stays an overseas visitor)\n"
        "- Make the Korea-visit context natural (trip length, English-speaking staff, booking from abroad, price list, downtime)\n"
        "- Use the treatment/clinic names as English speakers actually write them (Ultherapy, Thermage, Potenza, Rejuran, XERF)"
    ),
    "zh": (
        "- 输出必须是**简体中文**，即使上面的示例和说明是韩文\n"
        "- 口语化、第一人称，像真实用户在 ChatGPT 里提问，20~80 字"
    ),
    "es": (
        "- La salida debe estar **solo en español**, aunque los ejemplos e instrucciones de arriba estén en coreano\n"
        "- Frases coloquiales en primera persona, como las que una persona real escribe en ChatGPT, 12~45 palabras\n"
        "- Mantén la residencia y la situación de la persona tal como se indican\n"
        "- Usa los nombres de productos/servicios/marcas como los escriben realmente los hispanohablantes"
    ),
}


# 언어별 길이 하한/상한(공백 제거 글자 수). ko 는 기존 LENGTH_MIN/MAX 와 동일.
# es 는 en 과 같은 라틴 문자·단어 길이대라 en 과 같은 범위.
LANGUAGE_LENGTH_BOUNDS = {"ko": (20, 130), "ja": (15, 160), "en": (35, 300), "zh": (12, 130), "es": (35, 300)}


JA_QUESTION_TAILS = ["か", "かな", "教えて", "ください", "ますか", "でしょうか", "たい", "ほしい", "ですか", "ありますか"]

EN_QUESTION_HEADS = (
    "what", "which", "where", "how", "is ", "are ", "can ", "should", "any ", "do ", "does ",
    "looking for", "i'm ", "im ", "i am", "i want", "i need", "recommend", "thinking",
)


def get_language_mix(settings: Dict) -> Dict[str, float]:
    """audit_settings.language_mix → {lang: weight}. 미설정이면 {"ko": 1.0} (현 동작 불변).

    허용 언어는 normalize_generation_languages 와 동일(common/registry.json LANGS). 가중치는 양수.
    `languages`(번역 매트릭스)와 동시에 비-ko 를 지정하면 상호배타 오류.
    """
    raw = settings.get("language_mix")
    if not raw:
        return {"ko": 1.0}
    if not isinstance(raw, dict):
        raise GenerationCompletenessError("audit_settings.language_mix must be an object {lang: weight}")
    mix: Dict[str, float] = {}
    for lang, weight in raw.items():
        lang_key = str(lang).strip().lower()
        if lang_key not in LANG_TAGS:
            raise GenerationCompletenessError(
                f"unsupported language_mix language {lang_key!r}; allowed: {sorted(LANG_TAGS)}"
            )
        try:
            w = float(weight)
        except Exception:
            raise GenerationCompletenessError(f"language_mix weight for {lang_key!r} must be numeric")
        if w <= 0:
            continue
        mix[lang_key] = w
    if not mix:
        return {"ko": 1.0}
    localization = [
        l for l in normalize_generation_languages(settings.get("languages") or ["ko"]) if l != "ko"
    ]
    if localization and any(l != "ko" for l in mix):
        raise GenerationCompletenessError(
            "audit_settings.language_mix (네이티브 혼합) 와 languages (번역 매트릭스) 는 동시에 쓸 수 없다"
        )
    return mix


def language_mix_for_category(settings: Dict, category_code: str, default_mix: Dict[str, float]) -> Dict[str, float]:
    """카테고리별 오버라이드(audit_settings.language_mix_by_category.{H2H:{...}}). 없으면 default."""
    raw = settings.get("language_mix_by_category")
    if not isinstance(raw, dict):
        return default_mix
    override = raw.get(category_code)
    if not isinstance(override, dict) or not override:
        return default_mix
    out: Dict[str, float] = {}
    for lang, weight in override.items():
        lang_key = str(lang).strip().lower()
        if lang_key not in LANG_TAGS:
            raise GenerationCompletenessError(
                f"language_mix_by_category.{category_code}: unsupported language {lang_key!r}"
            )
        try:
            w = float(weight)
        except Exception:
            raise GenerationCompletenessError(
                f"language_mix_by_category.{category_code}: weight for {lang_key!r} must be numeric"
            )
        if w > 0:
            out[lang_key] = w
    return out or default_mix


class LanguageAllocator:
    """가중 라운드로빈 — 카테고리 단위로 누적 배분 편차를 최소화하며 슬롯마다 언어를 고른다.

    셀(count=1~5)이 작아 셀 단위 비례배분은 반올림 손실이 크다. 대신 카테고리 전체에서
    '가장 덜 채워진 언어(served/weight 최소)'를 슬롯마다 고르면 총량이 가중치에 수렴한다.
    """

    def __init__(self, mix: Dict[str, float]):
        total = sum(mix.values()) or 1.0
        self.weights = {k: v / total for k, v in mix.items()}
        self.served: Dict[str, int] = {k: 0 for k in mix}
        self.order = list(mix.keys())

    def take(self, count: int) -> Dict[str, int]:
        """count 개 슬롯을 언어별로 나눠 {lang: n} 반환(0 인 언어는 생략)."""
        out: Dict[str, int] = defaultdict(int)
        for _ in range(max(0, int(count))):
            lang = min(
                self.order,
                key=lambda l: ((self.served[l] + 1) / self.weights[l], self.order.index(l)),
            )
            self.served[lang] += 1
            out[lang] += 1
        return dict(out)


class CellAllocator:
    """셀(count=n) 슬롯을 '페르소나 → 언어' 순으로 배분한다.

    - 페르소나에 langs 가 하나라도 있으면 **페르소나 모드**: weight 가중 라운드로빈으로 화자를 고르고,
      언어는 그 화자의 langs[0]. 일본 거주 여행자 페르소나면 일본어, 한국 직장인이면 한국어 — 언어가
      화자와 어긋나는(한국 야근 직장인이 일본어로 묻는) 질문이 구조적으로 안 나온다.
    - 아니면 **언어 혼합 모드**(language_mix)로 언어를 배분하고 페르소나는 기존 라운드로빈(pick_personas).
    반환: [(lang, count, persona_block)] — 같은 셀에서 언어마다 generate_batch 를 따로 부른다.
    """

    def __init__(self, personas: List[Dict], mix: Dict[str, float]):
        self.personas = personas or []
        self.persona_mode = any(p.get("langs") for p in self.personas)
        self.lang_alloc = LanguageAllocator(mix)
        self.persona_cursor = 0
        self.served = [0] * len(self.personas)
        self.weights = [float(p.get("weight", 1) or 1) for p in self.personas]

    def take(self, count: int) -> List[Tuple[str, int, str]]:
        count = max(0, int(count))
        if not self.persona_mode:
            block = pick_personas(self.personas, self.persona_cursor)
            self.persona_cursor += 3
            return [(lang, n, block) for lang, n in self.lang_alloc.take(count).items()]
        chosen: List[int] = []
        for _ in range(count):
            i = min(range(len(self.personas)), key=lambda i: ((self.served[i] + 1) / self.weights[i], i))
            self.served[i] += 1
            chosen.append(i)
        by_lang: Dict[str, List[int]] = defaultdict(list)
        for i in chosen:
            langs = self.personas[i].get("langs") or ["ko"]
            by_lang[langs[0]].append(i)
        out: List[Tuple[str, int, str]] = []
        for lang, idxs in by_lang.items():
            descs = list(dict.fromkeys(self.personas[i]["desc"] for i in idxs))[:3]
            if len(descs) == 1:
                block = descs[0]
            else:
                block = "아래 페르소나들을 질문마다 골고루 번갈아 사용 (한 페르소나에 몰지 말 것):\n" + "\n".join(
                    f"  {k+1}) {d}" for k, d in enumerate(descs)
                )
            out.append((lang, len(idxs), block))
        return out


def language_rules_for(lang: str) -> str:
    return LANGUAGE_RULES.get(lang, LANGUAGE_RULES["ko"])


def language_name_hint(brand: Dict, lang: str) -> str:
    """비-ko 언어에서 자사명 표기 힌트. brand_name_<lang>(ja/en/zh/es …)을 쓴다."""
    if lang == "ko":
        return ""
    key = f"brand_name_{lang}" if lang in LANG_TAGS else None
    name = str(brand.get(key) or "").strip() if key else ""
    if not name:
        return ""
    return f" (이 언어에서는 '{name}' 표기를 그대로 쓸 것)"


def _script_matches(text: str, lang: str) -> bool:
    if lang == "ja":
        return bool(re.search(r"[\u3040-\u30ff\u4e00-\u9fff]", text))
    if lang == "en":
        return bool(re.search(r"[A-Za-z]", text)) and not re.search(r"[\uac00-\ud7a3\u3040-\u30ff]", text)
    if lang == "zh":
        return bool(re.search(r"[\u4e00-\u9fff]", text))
    if lang == "es":
        return bool(re.search(r"[A-Za-zÁÉÍÓÚÑÜáéíóúñü]", text)) and not re.search(r"[\uac00-\ud7a3\u3040-\u30ff]", text)
    return True


def _alias_hint_for_lang(aliases: List[str], lang: str) -> str:
    """언어권에 맞는 별칭을 앞세워 힌트를 만든다(일본어 셀엔 카타카나 별칭, 영어 셀엔 로마자)."""
    if lang == "ko" or not aliases:
        return _alias_hint(aliases)
    # 비-ko 셀은 브랜드룰 필터가 정확한 표기 일치로 동작하므로 '반드시 이 표기 중 하나'로 강제한다.
    preferred = [a for a in aliases if a and _script_matches(a, lang)][:3]
    if not preferred:
        return _alias_hint(aliases)
    quoted = " / ".join(f"'{a}'" for a in preferred)
    return f" (이 언어에서는 반드시 {quoted} 중 하나의 표기를 글자 그대로 쓸 것 — 다른 표기·번역 금지)"


# ──────────────────────────────────────────────────────────────────────
# 다국어 매트릭스 (gpto 갭 #6) — ko 기준 행을 대상 언어로 현지화.
#   언어는 prompt_id 접미사(-EN/-JA/-ZH/-ES …)에 인코딩 → 03·04 무변경으로 체인을 타고,
#   05 가 접미사로 언어별 집계. intent_id 는 언어 간 동일(의도 추적). 기본 ["ko"]=무동작.
# ──────────────────────────────────────────────────────────────────────

# 언어 코드·접미사 태그 정본: common/registry.json
LANG_TAGS = dict(_REGISTRY_LANG_TAGS)

LANG_NAMES = {
    "en": "영어(English)",
    "ja": "일본어(日本語)",
    "zh": "중국어 간체(简体中文)",
    "es": "스페인어(Español)",
}


def normalize_generation_languages(value: Any) -> List[str]:
    """Return canonical, de-duplicated language codes from brand settings."""
    if value in (None, ""):
        return ["ko"]
    raw = [value] if isinstance(value, str) else value
    if not isinstance(raw, list):
        raise GenerationCompletenessError("audit_settings.languages must be a string or list")
    languages: List[str] = []
    for item in raw:
        lang = str(item or "").strip().lower()
        if not re.fullmatch(r"[a-z]{2,3}(?:-[a-z0-9]{2,8})?", lang):
            raise GenerationCompletenessError(f"invalid localization language: {item!r}")
        if lang not in LANG_TAGS:
            raise GenerationCompletenessError(
                f"unsupported localization language {lang!r}; allowed: {', '.join(_REGISTRY_LANGS)}"
            )
        if lang not in languages:
            languages.append(lang)
    return languages or ["ko"]


def localized_prompt_id(base_prompt_id: str, language: str) -> str:
    tag = LANG_TAGS.get(language, language.upper()[:2])
    return f"{base_prompt_id}-{tag}"


# ──────────────────────────────────────────────────────────────────────
# 품질 필터
# ──────────────────────────────────────────────────────────────────────

def ends_with_allowed_tail(text: str) -> bool:
    compact = re.sub(r"[\s!\.\?]+$", "", text).strip()
    for token in ALLOWED_TAIL_TOKENS:
        if compact.endswith(token):
            return True
    return False


def passes_length(text: str, lang: str = "ko") -> bool:
    compact = re.sub(r"\s+", "", text)
    if lang == "ko":
        return LENGTH_MIN <= len(compact) <= LENGTH_MAX
    lo, hi = LANGUAGE_LENGTH_BOUNDS.get(lang, (LENGTH_MIN, LENGTH_MAX))
    return lo <= len(compact) <= hi


def passes_question_form(text: str, lang: str = "ko") -> bool:
    if "?" in text or "？" in text:
        return True
    if lang == "ko":
        return ends_with_allowed_tail(text)
    stripped = re.sub(r"[\s!\.。]+$", "", text).strip()
    if lang == "ja":
        return any(stripped.endswith(t) for t in JA_QUESTION_TAILS)
    if lang == "en":
        low = stripped.lower()
        return any(low.startswith(h) for h in EN_QUESTION_HEADS)
    return True


def passes_formality(text: str, lang: str = "ko") -> bool:
    if lang != "ko":
        # 비-ko 는 언어 자체 규칙(LANGUAGE_RULES)에 맡긴다 — 일본어 です・ます 는 정상 말투.
        return _script_matches(text, lang)
    for token in FORMAL_TOKENS:
        if token in text:
            return False
    return True


# 별칭 힌트 — mention_rules_for(generation)·_alias_hint_for_lang 공용
def _alias_hint(aliases: List[str]) -> str:
    """별칭이 있으면 LLM에 짧게 써도 된다고 안내."""
    short = [a for a in aliases if a][:3]
    if not short:
        return ""
    return f" (짧게 '{short[0]}'" + (f" 또는 '{short[1]}'" if len(short) > 1 else "") + " 같은 형태로 써도 OK)"

