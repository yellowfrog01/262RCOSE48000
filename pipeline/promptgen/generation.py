"""promptgen.generation — LLM 배치 생성(build_prompt_message/generate_batch)·브랜드 규칙 필터·mention 규칙·make_row, 한국어 뜻 부착·다국어 현지화.

02_generate_prompts.py 에서 분리(동작 불변). 엔트리포인트·main 은 02 에 남아 있다.
"""

import math
import re
from typing import Callable, Dict, List, Optional

from anthropic import Anthropic

from . import runtime as _runtime  # call_llm 은 _runtime.call_llm 으로 조회(테스트 patch 지점 단일화)
from .settings import (
    CATEGORY_LABELS,
    MAX_PER_CALL,
    MAX_RETRY,
    MIN_ASK_PER_CALL,
    OVERSAMPLE_RATIO,
    PROMPT_GENERATION_MODEL,
    PROMPT_LOCALIZATION_MODEL,
)
from .fewshots import (
    build_anti_example_block,
    build_few_shot_block,
    GEN_TEMPLATE,
    persona_injection_examples,
)
from .brand_inputs import (
    contains_any,
    customer_insight_block,
    dedupe_keep_order,
    dedupe_near,
    get_competitors,
    split_lines,
)
from .runtime import GenerationCallError
from .language import (
    _alias_hint_for_lang,
    LANG_NAMES,
    LANG_TAGS,
    LANGUAGE_AUDIENCE,
    language_name_hint,
    language_rules_for,
    localized_prompt_id,
    passes_formality,
    passes_length,
    passes_question_form,
)
from .signals import infer_funnel_meta
from .clinic import (
    CLINIC_GEN_TEMPLATE,
    clinic_context_block,
    clinic_persona_injection_examples,
    is_clinic,
)

# 병원 검사 콜백: (질문, lang) → 걸린 규칙 코드(떨어뜨림) 또는 None(통과). promptgen.clinic.ClinicGuard.checker
ExtraCheck = Optional[Callable[[str, str], Optional[str]]]


# ──────────────────────────────────────────────────────────────────────
# 비-ko 행 한국어 뜻 부착 · 다국어 매트릭스 현지화 (LLM 호출)
# ──────────────────────────────────────────────────────────────────────

def gloss_rows_to_korean(client: Anthropic, rows: List[Dict], brand: Dict, batch_size: int = 20) -> int:
    """비-ko 행에 prompt_text_ko(한국어 뜻)를 채운다 — 검수·대시보드 표시용, audit 은 원어로 돈다.

    실패한 배치는 빈칸으로 degrade(생성 계약과 무관). 반환: 채운 행 수.
    """
    targets = [r for r in rows if str(r.get("lang") or "ko").lower() != "ko" and not r.get("prompt_text_ko")]
    if not targets:
        return 0
    filled = 0
    product_category = brand.get("product_category", "")
    brand_name = brand.get("brand_name", "")
    for i in range(0, len(targets), batch_size):
        chunk = targets[i : i + batch_size]
        numbered = "\n".join(f"{j+1}. {r['prompt_text']}" for j, r in enumerate(chunk))
        msg = (
            f"다음은 '{product_category}' 카테고리에 대해 외국인 소비자가 AI에게 묻는 질문들이다. "
            f"각 질문의 **뜻을 자연스러운 한국어 구어체**로 옮겨라(검수용 뜻풀이 — 의역 금지, 조건·숫자·화자 설정 보존). "
            f"브랜드명은 한국어 통용 표기('{brand_name}' 등)로, 시술명은 한국에서 부르는 이름(울쎄라·써마지·포텐자·리쥬란 등)으로 쓴다. "
            f"번호와 1:1로 매칭해 한 줄에 하나씩, 번호를 포함해 그 문장들만 출력하라.\n\n{numbered}"
        )
        try:
            content = _runtime.call_llm(client, msg, model=PROMPT_LOCALIZATION_MODEL)
        except GenerationCallError:
            raise
        except Exception as e:
            print(f"  [gloss 배치 실패: {str(e)[:50]}]", flush=True)
            continue
        translated = _parse_numbered(content, len(chunk))
        for r, t in zip(chunk, translated):
            if t:
                r["prompt_text_ko"] = t
                filled += 1
    return filled


def _parse_numbered(text: str, n: int) -> List[str]:
    out: List[str] = []
    for line in text.splitlines():
        s = line.strip()
        if not s:
            continue
        m = re.match(r"^\s*\d+[\.\)]\s*(.+)$", s)
        out.append(m.group(1).strip() if m else s)
    return out[:n]


def localize_rows(
    client: Anthropic,
    base_rows: List[Dict],
    languages: List[str],
    brand: Dict,
    batch_size: int = 20,
) -> List[Dict]:
    """ko 기준 prompt_text 를 각 대상 언어로 현지화(직역 아님)한 매트릭스 행 생성.

    실패한 배치는 건너뛰어 degrade. ko 외 언어가 없으면 [].
    """
    extra: List[Dict] = []
    targets = [l for l in languages if l != "ko"]
    if not targets:
        return extra
    product_category = brand.get("product_category", "")
    for lang in targets:
        tag = LANG_TAGS.get(lang, lang.upper()[:2])
        name = LANG_NAMES.get(lang, lang)
        made = 0
        for i in range(0, len(base_rows), batch_size):
            chunk = base_rows[i : i + batch_size]
            numbered = "\n".join(f"{j+1}. {r['prompt_text']}" for j, r in enumerate(chunk))
            msg = (
                f"다음은 '{product_category}' 카테고리에 대해 소비자가 AI에게 묻는 한국어 질문들이다.\n"
                f"각 질문을 {name}로 '현지화'하라. 직역이 아니라, 그 언어권 소비자가 실제로 "
                f"그렇게 물을 자연스러운 표현으로 옮긴다. 브랜드명·제품명은 의미를 유지하되 해당 "
                f"언어권에서 통용되는 표기가 있으면 그 표기를 쓴다. 질문의 '의도'는 반드시 보존한다.\n"
                f"번호와 1:1로 매칭하고, 한 줄에 하나씩, 번호를 포함해 그 질문들만 출력하라.\n\n"
                f"{numbered}"
            )
            try:
                content = _runtime.call_llm(client, msg, model=PROMPT_LOCALIZATION_MODEL)
            except GenerationCallError:
                raise
            except Exception as e:
                print(f"  [localize {tag} 배치 실패: {str(e)[:50]}]", flush=True)
                continue
            translated = _parse_numbered(content, len(chunk))
            for r, t in zip(chunk, translated):
                if not t:
                    continue
                extra.append(
                    make_row(
                        prompt_id=localized_prompt_id(r["prompt_id"], lang),
                        category_code=r["category_code"],
                        subcategory=r["subcategory"],
                        prompt_text=t,
                        target_competitor=r["target_competitor"],
                        intent_id=r["intent_id"],  # 언어 간 의도 동일
                        intent_source=r["intent_source"],
                        source_volume=r.get("source_volume") or None,
                        is_longtail=(r.get("is_longtail") == "T"),
                        lang=lang,
                        value_axis=r.get("value_axis", ""),
                    )
                )
                made += 1
        print(f"  [{tag}] 현지화 {made}개")
    return extra


# ──────────────────────────────────────────────────────────────────────
# 품질 필터 — 브랜드/경쟁사 언급 규칙 + 필터 체인 (언어 인지 필터는 language.py)
# ──────────────────────────────────────────────────────────────────────

def passes_brand_rule(
    text: str,
    category_code: str,
    brand_tokens: List[str],
    all_competitor_tokens: List[str],
    target_competitor_tokens: List[str],
) -> bool:
    has_brand = contains_any(text, brand_tokens)
    has_any_comp = contains_any(text, all_competitor_tokens)
    has_target = contains_any(text, target_competitor_tokens) if target_competitor_tokens else False

    if category_code == "NEUTRAL":
        return (not has_brand) and (not has_any_comp)
    if category_code == "H2H":
        return has_brand and has_target
    if category_code == "COMP_ONLY":
        return has_target and (not has_brand)
    if category_code == "BRAND_ONLY":
        return has_brand and (not has_any_comp)
    if category_code == "REASSURANCE":
        # BRAND_ONLY 하위유형. 구매 직전 불안도 결국 자사 구매 판단이므로 자사명 필수.
        return has_brand and (not has_any_comp)
    return True


def apply_filters(
    candidates: List[str],
    category_code: str,
    brand_tokens: List[str],
    all_competitor_tokens: List[str],
    target_competitor_tokens: List[str],
    lang: str = "ko",
    extra_check: ExtraCheck = None,
) -> Dict:
    """필터를 순서대로 적용하고 단계별 drop 카운트 + 통과 리스트 반환.

    extra_check(병원 전용 결정적 검사)는 마지막에 돈다 — 여기서 떨어진 질문은 generate_batch 가
    다음 시도에서 다시 채운다. 일반 브랜드는 None 이라 동작 불변.
    """
    drops = {"length": 0, "formality": 0, "question_form": 0, "brand_rule": 0, "rule": 0, "dup": 0}
    survivors: List[str] = []

    for c in candidates:
        if not passes_length(c, lang):
            drops["length"] += 1
            continue
        if not passes_question_form(c, lang):
            drops["question_form"] += 1
            continue
        if not passes_formality(c, lang):
            drops["formality"] += 1
            continue
        if not passes_brand_rule(c, category_code, brand_tokens, all_competitor_tokens, target_competitor_tokens):
            drops["brand_rule"] += 1
            continue
        if extra_check is not None and extra_check(c, lang):
            drops["rule"] += 1
            continue
        survivors.append(c)

    before_dedupe = len(survivors)
    survivors = dedupe_keep_order(survivors)
    drops["dup"] = before_dedupe - len(survivors)

    return {"survivors": survivors, "drops": drops}


# ──────────────────────────────────────────────────────────────────────
# 배치 생성 (단일 API 호출 단위)
# ──────────────────────────────────────────────────────────────────────

def build_prompt_message(
    *,
    brand: Dict,
    category_code: str,
    category_label: str,
    target_competitor: str,
    persona_desc: str,
    location_desc: str = "",
    angle_hint: str,
    mention_rules: str,
    count: int,
    category_specific_rules: str,
    few_shot_block: str,
    anti_example_block: str,
    lang: str = "ko",
) -> str:
    clinic = is_clinic(brand)
    persona_section = (
        f"화자 페르소나: {persona_desc}\n" if persona_desc else ""
    )
    location_section = (
        f"지역 맥락: {location_desc}\n" if location_desc else ""
    )
    # ✅/❌ 예시는 카테고리의 mention_rules 와 모순되지 않게 동적 생성
    competitors = get_competitors(brand)
    example_competitor = (
        target_competitor.strip()
        or (competitors[0]["name"] if competitors else "")
    )
    examples_block = (clinic_persona_injection_examples if clinic else persona_injection_examples)(
        category_code,
        brand.get("brand_name", ""),
        example_competitor,
        brand.get("product_category", ""),
    )
    message = (CLINIC_GEN_TEMPLATE if clinic else GEN_TEMPLATE).format(
        audience=LANGUAGE_AUDIENCE.get(lang, "한국"),
        brand_name=brand.get("brand_name", ""),
        product_category=brand.get("product_category", ""),
        product_description=brand.get("product_description", ""),
        category_label=category_label,
        category_specific_rules=category_specific_rules,
        persona_section=persona_section,
        location_section=location_section,
        angle_hint=angle_hint,
        mention_rules=mention_rules + language_name_hint(brand, lang),
        count=count,
        persona_injection_examples=examples_block,
        few_shot_block=few_shot_block,
        anti_example_block=anti_example_block,
        language_rules=language_rules_for(lang),
    )
    insight = customer_insight_block(brand)
    if insight:
        message += "\n\n" + insight
    if clinic:
        message += "\n\n" + clinic_context_block(brand, category_code)
    return message


def generate_batch(
    client: Anthropic,
    brand: Dict,
    *,
    category_code: str,
    target_count: int,
    angle_hint: str,
    mention_rules: str,
    persona_desc: str,
    target_competitor: str,
    category_specific_rules: str,
    label_for_log: str,
    brand_tokens: List[str],
    all_competitor_tokens: List[str],
    target_competitor_tokens: List[str],
    few_shot_examples: List[str],
    anti_examples: List[str],
    vocab_hint: str = "",
    signal_hint: str = "",
    location_desc: str = "",
    lang: str = "ko",
    extra_check: ExtraCheck = None,
) -> Dict:
    """청크 단위 오버샘플링 → LLM 호출 → 품질 필터 적용.

    [truncation 버그 수정] 기존엔 needed×1.5 전체를 한 번에 요청했는데, CAT처럼
    target=57(요청 86개)인 배치는 출력이 max_tokens를 넘어 뒷부분이 잘리고
    불완전한 마지막 줄이 후보에 섞여 들어갔다. 이제 호출당 요청량을
    MAX_PER_CALL 로 캡하고, 목표 달성까지 여러 번 호출한다.
    시도 상한은 '정상 진행 시 필요한 호출 수 + MAX_RETRY' 로 동적 산정.
    """
    collected: List[str] = []
    total_drops = {"length": 0, "formality": 0, "question_form": 0, "brand_rule": 0, "rule": 0, "dup": 0}
    raw_generated = 0

    max_attempts = MAX_RETRY + max(1, math.ceil(target_count * OVERSAMPLE_RATIO / MAX_PER_CALL))

    for attempt in range(max_attempts):
        needed = target_count - len(collected)
        if needed <= 0:
            break
        ask = max(MIN_ASK_PER_CALL, min(int(round(needed * OVERSAMPLE_RATIO)), MAX_PER_CALL))

        message = build_prompt_message(
            brand=brand,
            category_code=category_code,
            category_label=CATEGORY_LABELS[category_code],
            target_competitor=target_competitor,
            persona_desc=persona_desc,
            location_desc=location_desc,
            angle_hint=angle_hint,
            mention_rules=mention_rules,
            count=ask,
            category_specific_rules=category_specific_rules,
            few_shot_block=build_few_shot_block(few_shot_examples),
            anti_example_block=build_anti_example_block(anti_examples),
            lang=lang,
        )
        if vocab_hint:
            message += "\n\n" + vocab_hint
        if signal_hint:
            message += "\n\n" + signal_hint
        if attempt > 0 and collected:
            message += "\n\n[이미 만든 질문 — 중복·유사 금지]\n" + "\n".join(
                f"- {q}" for q in collected[-15:]
            )

        try:
            content = _runtime.call_llm(client, message, model=PROMPT_GENERATION_MODEL)
        except GenerationCallError:
            raise
        except Exception as e:
            print(f"  [LLM retry failed: {str(e)[:60]}]", flush=True)
            continue

        candidates = split_lines(content)
        raw_generated += len(candidates)
        result = apply_filters(
            candidates,
            category_code=category_code,
            brand_tokens=brand_tokens,
            all_competitor_tokens=all_competitor_tokens,
            target_competitor_tokens=target_competitor_tokens,
            lang=lang,
            extra_check=extra_check,
        )
        for key in total_drops:
            total_drops[key] += result["drops"][key]

        # 이전 수집분과 중복 제거 (표층 → 근사 순)
        combined = dedupe_near(dedupe_keep_order(collected + result["survivors"]))
        added_this_round = len(combined) - len(collected)
        total_drops["dup"] += (len(result["survivors"]) - added_this_round)
        collected = combined

    # 목표 초과분은 앞에서부터 자름
    final = collected[:target_count]

    print(
        f"[{category_code}/{label_for_log}{'' if lang == 'ko' else '/' + lang}] requested={target_count}, "
        f"raw_generated={raw_generated}, "
        f"dropped(length)={total_drops['length']}, "
        f"dropped(question_form)={total_drops['question_form']}, "
        f"dropped(formality)={total_drops['formality']}, "
        f"dropped(brand_rule)={total_drops['brand_rule']}, "
        + (f"dropped(clinic_rule)={total_drops['rule']}, " if extra_check is not None else "")
        + f"dropped(dup)={total_drops['dup']}, "
        f"final={len(final)}"
    )
    if len(final) < target_count:
        print(f"  ⚠️  목표 미달: {target_count - len(final)}개 부족")
    return {"prompts": final, "drops": total_drops}


# ──────────────────────────────────────────────────────────────────────
# 카테고리별 mention_rules / specific_rules
# ──────────────────────────────────────────────────────────────────────


def mention_rules_for(
    category_code: str,
    brand_name: str,
    target_competitor: str,
    target_aliases: List[str],
    all_competitor_names: List[str],
    lang: str = "ko",
) -> str:
    if category_code == "NEUTRAL":
        comp_joined = ", ".join(all_competitor_names) if all_competitor_names else "(없음)"
        return (
            f"자사 브랜드명('{brand_name}')과 모든 경쟁사명({comp_joined}) "
            f"및 그 별칭/약칭을 절대 포함하지 말 것"
        )
    if category_code == "H2H":
        hint = _alias_hint_for_lang(target_aliases, lang)
        return (
            f"자사 브랜드명('{brand_name}')과 타깃 경쟁사('{target_competitor}'{hint})를 "
            f"반드시 모두 포함할 것"
        )
    if category_code == "COMP_ONLY":
        hint = _alias_hint_for_lang(target_aliases, lang)
        return (
            f"타깃 경쟁사('{target_competitor}'{hint})를 반드시 포함하고, "
            f"자사 브랜드명('{brand_name}')은 절대 포함하지 말 것"
        )
    if category_code == "BRAND_ONLY":
        comp_joined = ", ".join(all_competitor_names) if all_competitor_names else "(없음)"
        return (
            f"자사 브랜드명('{brand_name}')을 반드시 포함하고, "
            f"경쟁사명({comp_joined}) 및 그 별칭을 절대 포함하지 말 것"
        )
    if category_code == "REASSURANCE":
        comp_joined = ", ".join(all_competitor_names) if all_competitor_names else "(없음)"
        return (
            f"자사 브랜드명('{brand_name}')을 반드시 포함하고, "
            f"경쟁사명({comp_joined}) 및 그 별칭을 절대 포함하지 말 것"
        )
    return ""


def category_specific_rules_for(
    category_code: str, target_competitor: str, profile: str = "", *, clinic: bool = False,
) -> str:
    """H2H/COMP_ONLY 배치 지시. [v9] 경쟁사 프로필(웹 조사 사실)이 있으면 그 실제 특성을
    비교·대안 탐색의 축으로 삼게 한다 — 특성을 모르는 채 '장비가 적을 것 같아' 식으로
    지어 붙이는 비교를 막는다."""
    if category_code not in ("H2H", "COMP_ONLY"):
        return ""
    lines = [f"타깃 경쟁사: {target_competitor}"]
    if profile:
        lines.append(f"타깃 경쟁사의 실제 특성(웹 조사, 사실만): {profile}")
        if category_code == "H2H":
            lines.append(
                "비교 질문은 위 특성 중 **자사와 실제로 갈리는 지점**(위치·대표 시술·가격 공개 여부·"
                "의사 구성·외국인 응대·후기 규모 등)을 화자가 알고 있거나 들은 상태에서 묻는 형태로. "
                "특성에 없는 사실(장비 수·가격·부작용 등)을 추정해서 단정하지 말 것."
            )
        elif clinic:
            # 병원: '다녀온 사람의 불만' 서사를 시키면 근거 없는 부정 경험이 박힌다(시범 QA B11).
            lines.append(
                "대안 탐색 질문은 이 병원을 알아보는 중인 사람이 위 특성(위치·대표 시술·상담 방식 등)을 "
                "기준으로 비슷하거나 다른 선택지를 함께 보려는 형태로. 이 병원에서 받아봤다는 경험·불만·"
                "의심(효과 없었다, 인증이 의심된다 등)은 지어내지 말 것."
            )
        else:
            lines.append(
                "대안 탐색 질문은 이 경쟁사를 실제로 알아봤거나 다녀온 사람이 **위 특성에서 비롯된 "
                "이유**(예: 필러 위주라 리프팅 장비 선택지가 좁다, 가격표가 없다, 원하는 언어 응대가 "
                "애매하다, 후기가 너무 많아 공장 같다)로 다른 곳을 찾는 형태로. 특성에 없는 사실을 "
                "지어내지 말 것."
            )
    return "\n".join(lines)


# [v4] CSV 행 빌더 — 기존 6칼럼 + 신규 4칼럼(intent_id/intent_source/source_volume/is_longtail).
def make_row(
    *,
    prompt_id: str,
    category_code: str,
    subcategory: str,
    prompt_text: str,
    target_competitor: str,
    intent_id: str,
    intent_source: str,
    source_volume=None,
    is_longtail: bool = False,
    lang: str = "ko",
    funnel_stage: str = "",
    value_score: str = "",
    value_axis: str = "",
    location_tier: str = "",
    prompt_text_ko: str = "",
) -> Dict:
    # #4: funnel/value 를 명시 안 주면 subcategory 에서 파생(미상이면 빈칸).
    if not funnel_stage and not value_score:
        funnel_stage, value_score = infer_funnel_meta(subcategory)
    return {
        "prompt_id": prompt_id,
        "category_code": category_code,
        "category": CATEGORY_LABELS[category_code],
        "subcategory": subcategory,
        "prompt_text": prompt_text,
        "target_competitor": target_competitor,
        "intent_id": intent_id,
        "intent_source": intent_source,
        "source_volume": "" if source_volume in (None, "") else str(source_volume),
        "is_longtail": "T" if is_longtail else "F",
        "lang": lang,
        "funnel_stage": funnel_stage,
        "value_score": value_score,
        "value_axis": value_axis,
        "location_tier": location_tier,
        "prompt_text_ko": prompt_text_ko,
    }

