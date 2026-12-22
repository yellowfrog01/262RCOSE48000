"""
GEO 진단셋 생성기 (rev 3 — 브랜드 공통 재사용형 최소 구조)

brand_config.json 만 읽어 다음 4개 상위 카테고리로 프롬프트를 생성한다.

    NEUTRAL     94  (브랜드/경쟁사 모두 비언급)
    H2H         30  (자사 + 경쟁사 동시 지명 비교)
    COMP_ONLY   30  (경쟁사 단독 지명)
    BRAND_ONLY  15  (자사 단독 지명)
    ─────────────
    총         169

경쟁사 정보는 모두 brand_config.json에서 읽어오며 코드에 하드코딩하지 않는다.

[v4 Phase 1 — geo_prompt_spec_v4.md 부분 반영]
스키마·구조 레이어만 도입. 외부 API(네이버 검색광고)·형태소 분석·리뷰/문의 수집은
이번 단계 범위 밖이며, 후속 Phase에서 Stage 1 신호추출 모듈로 확장한다.

이번에 추가된 것:
  · REASSURANCE(확신 형성) — 별도 상위 카테고리가 아니라 BRAND_ONLY 내부
    subcategory 로 생성. 모든 확신 형성 질문은 자사명을 반드시 포함한다.
  · 의도 단위(intent_id) 그룹화 — barrier·키워드 시드 의도는 변형들이 한 intent_id를
    공유, 템플릿 생성분은 프롬프트 1개 = 의도 1개.
  · 신규 칼럼 4종(기존 6칼럼 뒤에 append): intent_id / intent_source /
    source_volume / is_longtail. 04·05는 DictReader라 미사용 칼럼 무시 → 하위호환.
  · keywords.json 을 intent_pool 대체로 읽는 경로(opt-in). 볼륨은 없으므로 하한
    필터가 아니라 존재 여부만 사용. audit_settings.neutral_keyword_prompts > 0 일 때만 동작.
  · 소스 결손 폴백 골격(load_intent_pool / load_barriers / load_vocab_bank) — 데이터가
    없으면 그 소스 기여만 비고 나머지로 degrade 없이 동작.

[최신 수요 반영 — 전부 opt-in, 파일 없으면 동작 불변]
질문 배분 가중은 네 축의 곱이다(demand_proximity_items):
  demand    실검색 수요   keyword_volumes.json  ← tools/mine_keyword_volume_to_brand.py
                          (검색광고 키워드도구의 월간 **절대** 검색수. sqrt 압축해 배분)
                          보조: mined_intents.json ← tools/mine_intents_to_brand.py
  proximity 구매 근접도   funnel_stage/value_score (#4)
  recency   언급 신선도   social_intents.json   ← tools/mine_social_to_brand.py
                          (유튜브 자막·네이버 블로그/카페/지식iN, 반감기 14일 감쇠)
  trend     수요 추세     trend_signals.json    ← mine_keyword_volume_to_brand(스냅샷 차분)
                          또는 mine_trends_to_brand(데이터랩) — 스키마 동일
recency 와 trend 는 다른 질문에 답한다 — "언제 쓰인 말인가" vs "수요가 느는 중인가".
최근에 한 번 튄 말과 조용히 계속 느는 말을 구분하려면 둘 다 필요하다.

※ 데이터랩 검색어트렌드 API 는 신규 등록이 막혀 있다(2026-08-19 확인). 그래서 추세의
  1차 경로는 검색광고 스냅샷 차분이다 — 남의 정규화에 기대지 않고 절대량 이력을 우리가
  쌓는다. 대신 첫 회차에는 추세가 없다(스냅샷 2개 이상 + 간격 필요).

[구조 — 2026-10 모듈 분리]
  이 파일은 CLI 엔트리포인트(main/cli_main)만 담고, 구현은 pipeline/promptgen/ 패키지에
  책임별로 나뉘어 있다(모듈 지도는 promptgen/__init__.py docstring). 여기서 모든 이름을
  재노출하므로 `mod02.<이름>` 접근은 그대로 동작한다. 단 LLM 목킹은 promptgen.runtime.call_llm,
  실행 상태(GEN_BUDGET 등) 쓰기는 promptgen.runtime 에 해야 효력이 있다.

사용법:
  python 02_generate_prompts.py --brand brands/example_clinic/brand_config.json
"""

import argparse
import math
import os
import random
import sys
import time
from collections import defaultdict
from pathlib import Path
from typing import Dict, List

from anthropic import Anthropic

import config  # noqa: F401  (재노출 — 테스트가 mod02.config 를 patch)
from config import ANTHROPIC_API_KEY
from _brandcfg import load_brand_config

_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)
from common.registry import LANGS as _REGISTRY_LANGS, LANG_TAGS as _REGISTRY_LANG_TAGS  # noqa: E402,F401
from value_axes import (  # noqa: E402
    ValueAxisConfigError,
    build_axis_cell_plan,
    bucket_vocab_by_axis,
    load_value_axes,
    match_axis_id,
)

from promptgen import (  # noqa: E402
    artifacts as _artifacts,
    brand_inputs as _brand_inputs,
    fewshots as _fewshots,
    generation as _generation,
    language as _language,
    report as _report,
    runtime as _runtime,
    settings as _settings,
    signals as _signals,
    trend_vocab as _trend_vocab,
)
from promptgen.settings import (  # noqa: E402
    NEUTRAL_ANGLES,
    PROMPT_GENERATION_MODEL,
    PROMPT_GENERATOR_VERSION,
    PROMPT_LOCALIZATION_MODEL,
    PROMPT_OUTPUT_FIELDS,
    get_location_tiers,
    get_personas,
    pick_location,
    pick_personas,
)
from promptgen.fewshots import (  # noqa: E402
    BRAND_ONLY_ANTI,
    COMP_ONLY_ANTI,
    H2H_ANTI,
    NEUTRAL_ANTI,
    NEUTRAL_FEW_SHOTS,
    REASSURANCE_ANTI,
    brand_only_few_shots,
    brand_reassurance_few_shots,
    comp_only_few_shots,
    get_few_shots,
    h2h_few_shots,
)
from promptgen.brand_inputs import (  # noqa: E402
    competitor_profile_for,
    competitors_optional,
    flatten_tokens,
    get_audit_settings,
    get_brand_name_tokens,
    get_category_targets,
    get_competitors,
)
from promptgen.runtime import (  # noqa: E402
    AmbiguousGenerationError,
    GenerationArtifactError,
    GenerationBudget,
    GenerationCallError,
    GenerationCompletenessError,
    _persist_generation_failure,
    _persist_generation_invocation,
)
from promptgen.language import (  # noqa: E402
    CellAllocator,
    get_language_mix,
    language_mix_for_category,
    normalize_generation_languages,
)
from promptgen.signals import (  # noqa: E402
    _coerce_int,
    attach_keyword_demand,
    auto_build_customer_signal_csvs,
    ground_axis_weights_with_demand,
    load_intent_pool,
    load_mined_intents,
    load_signal_intents,
    load_social_intents,
    load_switch_intents,
)
from promptgen.trend_vocab import (  # noqa: E402
    attach_search_volume,
    attach_trend_momentum,
    complaint_hint_block,
    load_barriers,
    load_keyword_volumes,
    load_trend_signals,
    load_vocab_bank,
    switch_hint_block,
)
from promptgen.generation import (  # noqa: E402
    category_specific_rules_for,
    generate_batch,
    gloss_rows_to_korean,
    localize_rows,
    make_row,
    mention_rules_for,
)
from promptgen.report import build_prompt_quality_report  # noqa: E402
from promptgen.clinic import (  # noqa: E402
    CLINIC_NEUTRAL_ANGLES,
    CLINIC_NEUTRAL_ANTI,
    ClinicGuard,
    apply_clinic_axis_focus,
    clinic_location_instruction,
    clinic_style_for,
    focus_min_count,
    is_clinic,
    mentions_any,
)
from promptgen.artifacts import (  # noqa: E402
    generation_cache_hit,
    generation_input_hash,
    publish_generation_result,
)

# ── 하위호환 재노출 ─────────────────────────────────────────────────────
# 분리 전 02 의 모든 최상위 이름(private 포함)을 mod02.<이름> 으로 계속 쓸 수 있게 한다.
# 위에서 명시 import 한 이름은 setdefault 라 덮어쓰지 않는다(같은 객체).
# 실행 상태(GEN_*)는 runtime 이 정본이라 복사하지 않고 __getattr__ 로 읽기만 위임한다 —
# 복사본은 main() 이 갱신해도 따라가지 않기 때문이다. 쓰기는 promptgen.runtime 에 할 것.
_RUNTIME_STATE = (
    "GEN_USAGE", "GEN_USAGE_BY_MODEL", "GEN_BUDGET",
    "GEN_FAILURE_REPORT", "GEN_INVOCATION_REPORT", "GEN_ATTEMPT_REPORT", "GEN_INVOCATION_ID",
)
for _mod in (_settings, _fewshots, _brand_inputs, _runtime, _language,
             _signals, _trend_vocab, _generation, _report, _artifacts):
    for _name, _value in vars(_mod).items():
        if _name.startswith("__") or _name in _RUNTIME_STATE:
            continue
        globals().setdefault(_name, _value)
del _mod, _name, _value


def __getattr__(name: str):
    if name in _RUNTIME_STATE:
        return getattr(_runtime, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


# ──────────────────────────────────────────────────────────────────────
# 메인
# ──────────────────────────────────────────────────────────────────────

# 병원 측정 질문 수(pipeline/tools/select_clinic_prompts.CLINIC_MIX 합계). 02 는 후보를 넉넉히 만든다.
CLINIC_SELECTED_TOTAL = 30


def main() -> int:
    # 실행 상태는 promptgen.runtime 이 정본 — call_llm·실패 원장이 거기서 읽는다.
    parser = argparse.ArgumentParser(description="GEO Diagnostic Prompt Generator (rev 3)")
    parser.add_argument("--brand", required=True)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--force", action="store_true", help="입력 해시가 같아도 프롬프트를 다시 생성")
    parser.add_argument(
        "--budget-usd",
        type=float,
        default=None,
        help="이번 prompt generation invocation 비용 상한 USD",
    )
    parser.add_argument("--invocation-id", default="", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.budget_usd is not None and (
        not math.isfinite(args.budget_usd) or args.budget_usd < 0
    ):
        parser.error("--budget-usd는 finite 0 이상이어야 합니다")

    _runtime.GEN_USAGE.clear()
    _runtime.GEN_USAGE_BY_MODEL.clear()
    random.seed(args.seed)
    _runtime.GEN_INVOCATION_ID = args.invocation_id.strip() or f"{time.time_ns()}-{os.getpid()}"

    brand_path = Path(args.brand)
    brand = load_brand_config(args.brand)
    brand_dir = brand_path.parent
    prompts_file = brand_dir / "prompts.csv"
    report_file = brand_dir / "prompt_generation_report.json"
    _runtime.GEN_FAILURE_REPORT = brand_dir / "prompt_generation_failure.json"
    _runtime.GEN_INVOCATION_REPORT = brand_dir / "prompt_generation_invocation.json"
    _runtime.GEN_ATTEMPT_REPORT = brand_dir / "prompt_generation_attempt.json"
    _runtime.GEN_FAILURE_REPORT.unlink(missing_ok=True)
    _runtime.GEN_BUDGET = GenerationBudget(args.budget_usd)
    auto_build_customer_signal_csvs(brand_path, brand_dir)
    input_hash = generation_input_hash(brand_path, args.seed)
    if not args.force and generation_cache_hit(prompts_file, report_file, input_hash):
        _persist_generation_invocation(status="success", reused=True)
        print(f"[{brand.get('brand_name') or brand_dir.name}] 프롬프트 생성 캐시 적중 -> {prompts_file}")
        print("GENERATION_RUN_STATUS=success", flush=True)
        return 0

    api_key = os.environ.get("ANTHROPIC_API_KEY") or ANTHROPIC_API_KEY
    if not api_key or api_key.startswith("sk-ant-..."):
        print("ANTHROPIC_API_KEY 환경변수 또는 config.py를 설정해주세요.")
        return 2

    competitors = get_competitors(brand)
    competitor_names = [c["name"] for c in competitors]
    competitor_tokens_by_name = {c["name"]: c["tokens"] for c in competitors}
    all_competitor_tokens = flatten_tokens(competitors)
    targets = get_category_targets(brand)
    brand_tokens = get_brand_name_tokens(brand)
    brand_name = brand.get("brand_name", "")

    if not competitors and not competitors_optional(brand):
        print("경쟁사 목록이 비어 있음. brand_config.json의 competitors를 확인하세요.")
        return 2

    # ─── 가치 축 로드 + 셀 플랜 (v8) ─────────────────────────────────────
    # 질문 계획의 정본. 4유형은 유지하되 모든 질문에 가치 축 태그 1개를 붙인다.
    settings = get_audit_settings(brand)
    try:
        axes = load_value_axes(brand)
    except ValueAxisConfigError as exc:
        print(f"가치 축 설정 오류: {exc}")
        return 2
    # 병원(prompt_domain=clinic): 병원용 축 문구 + 생성 후 결정적 검사(ClinicGuard). 일반 브랜드는 None.
    clinic = is_clinic(brand)
    if clinic:
        apply_clinic_axis_focus(axes)
    guard = ClinicGuard(brand) if clinic else None

    def clinic_check(category_code: str, subcategory: str = ""):
        return guard.checker(category_code=category_code, subcategory=subcategory) if guard else None

    def place_block(tier_name: str, block: str) -> str:
        return clinic_location_instruction(brand, tier_name) if clinic else block

    axes_by_id = {axis["id"]: axis for axis in axes}

    # [v9] 언어 혼합 네이티브 생성 — 기본 {"ko": 1.0} = 현 동작 불변.
    # 페르소나에 langs 가 있으면 언어는 페르소나가 정한다(CellAllocator 페르소나 모드);
    # 그때 language_mix 는 검증·리포트용 base 언어 집합으로만 쓴다.
    try:
        language_mix = get_language_mix(settings)
        _personas_for_alloc = get_personas(brand)
        if any(p.get("langs") for p in _personas_for_alloc):
            derived: Dict[str, float] = defaultdict(float)
            for p in _personas_for_alloc:
                derived[(p.get("langs") or ["ko"])[0]] += float(p.get("weight", 1) or 1)
            language_mix = dict(derived)
        cell_allocators = {
            code: CellAllocator(_personas_for_alloc, language_mix_for_category(settings, code, language_mix))
            for code in ("NEUTRAL", "BRAND_ONLY", "H2H", "COMP_ONLY")
        }
    except GenerationCompletenessError as exc:
        _persist_generation_failure(str(exc), ambiguous=False)
        print(f"[GENERATION FAILED] {exc}", file=sys.stderr)
        print("GENERATION_RUN_STATUS=failed", flush=True)
        return 1
    base_languages = list(language_mix.keys())
    if base_languages != ["ko"]:
        _mode = "페르소나 귀속" if cell_allocators["NEUTRAL"].persona_mode else "language_mix"
        print(f"  🌐 언어 혼합(네이티브, {_mode}): " + ", ".join(f"{k}={v:.2f}" for k, v in language_mix.items()))

    # ─── 고객 신호 — 리뷰 어휘 팔레트 + 문의 barrier + 축별 각도 강화 ───
    # 셀 플랜보다 먼저 로드한다 — 실측 수요가 축 weight(잔여 배분·경쟁 축 선정)에
    # 반영되려면 플랜 확정 전에 신호가 접지돼 있어야 한다.
    customer_max_intents = int(settings.get("customer_signal_max_intents", 16) or 16)
    review_intents = load_signal_intents(brand_dir, brand, "REVIEW", customer_max_intents, competitors)
    inquiry_intents = load_signal_intents(brand_dir, brand, "INQUIRY", customer_max_intents, competitors)
    mined_intents = load_mined_intents(brand_dir, brand, customer_max_intents, competitors)  # 실검색 수요(opt-in)
    switch_intents = load_switch_intents(brand_dir, brand, customer_max_intents, competitors)  # #5 경쟁 전환 언어(opt-in)
    social_intents = load_social_intents(brand_dir, brand, customer_max_intents, competitors)  # 소셜·최신 신호(opt-in, 신선도 가중)
    # 실검색량 접지(keyword_volumes.json, opt-in) — 검색광고 키워드도구의 월간 절대 검색수.
    # v8 이행 메모: 키워드 군집(intent_pool)은 더 이상 질문을 직접 생성하지 않는다.
    # 수요는 ① 축 weight 접지(아래) ② 축 스니펫 수요 정렬로 플랜과 각도에 흐른다.
    volume_map = load_keyword_volumes(brand_dir)
    if volume_map:
        for _pool in (mined_intents, social_intents, review_intents,
                      inquiry_intents, switch_intents):
            attach_search_volume(_pool, volume_map)
        _grounded = sum(1 for c in [*mined_intents, *social_intents] if c.get("search_volume"))
        print(f"  🔎 실검색량 {len(volume_map)}개 접지 — 신호 intent {_grounded}/{len(mined_intents) + len(social_intents)} 에 수요 부여")
    # 네이버 검색어 추세(trend_signals.json, opt-in) — '수요가 느는 중인' 의도를 위로.
    # 신선도(recency)와 곱해져 '최근에 언급되고 + 수요도 느는' 쪽이 배분을 더 가져간다.
    trend_map = load_trend_signals(brand_dir)
    if trend_map:
        for _pool in (mined_intents, social_intents, review_intents,
                      inquiry_intents, switch_intents):
            attach_trend_momentum(_pool, trend_map)
        _rising = sum(1 for m in trend_map.values() if m > 1.0)
        print(f"  📈 검색어 추세 {len(trend_map)}개 반영 (상승 {_rising}) — 배분 가중에 곱함")
        # 소셜은 '수요×신선도' 로 잘린 뒤라, 추세까지 반영한 순서로 다시 정렬한다.
        social_intents.sort(key=lambda d: -(
            _coerce_int(d.get("source_volume"), 1)
            * float(d.get("recency") or 1.0)
            * float(d.get("trend") or 1.0)
        ))

    # ─── (#2 이식) 키워드 군집 수요 → 가치 축 weight 실측 접지 ─────────────
    # keywords.json 군집(opt-in)에 실검색량을 접지한 뒤, 군집·실수요·소셜 신호를
    # 축에 귀속해 '사람이 추측으로 넣던' weight 를 실측 수요로 채운다(부스트 온리).
    # settings.value_axis_demand_weighting=false 로 끌 수 있다. 데이터 없으면 불변.
    intent_pool = load_intent_pool(brand_dir, customer_max_intents)
    intent_pool = attach_keyword_demand(intent_pool, mined_intents)  # #2: 군집에 실검색량 부여
    if volume_map:
        attach_search_volume(intent_pool, volume_map)
    if trend_map:
        attach_trend_momentum(intent_pool, trend_map)
    axis_demand_scores: Dict[str, int] = {}
    if settings.get("value_axis_demand_weighting", True):
        axis_demand_scores = ground_axis_weights_with_demand(
            axes,
            [*intent_pool, *mined_intents, *social_intents],
            set((brand.get("value_axis_weights") or {}).keys()),
        )
        if axis_demand_scores:
            _top = sorted(axis_demand_scores, key=lambda a: -axis_demand_scores[a])[:5]
            print("  ⚖️ 축 weight 수요 접지(부스트 온리): "
                  + ", ".join(f"{a}={axis_demand_scores[a]}" for a in _top))

    # ─── 셀 플랜 확정 (v8) — 위에서 접지된 weight 로 잔여 배분·경쟁 축 선정 ───
    try:
        plan = build_axis_cell_plan(axes, competitor_names, settings)
    except ValueAxisConfigError as exc:
        print(f"가치 축 설정 오류: {exc}")
        return 2
    # 완전성 계약(카테고리별 최소 수량)은 셀 플랜에서 도출한다.
    targets = dict(plan["summary"]["by_category"])

    barriers = load_barriers(brand, brand_dir)                       # REASSURANCE 원료
    vocab_bank = load_vocab_bank(brand_dir)                          # 리뷰 어휘
    ranked_vocab = list(vocab_bank.get("전체", []))
    axis_vocab = bucket_vocab_by_axis(ranked_vocab, axes)
    barrier_source = barriers[0]["source"] if barriers else "TEMPLATE"

    # 리뷰·문의·실수요·소셜 의도를 축에 귀속 — 해당 축 셀의 각도(angle)를 실사용 표현으로 강화.
    # 실수요·소셜(opt-in)은 검색량 내림차순으로 먼저 귀속시켜, 축당 스니펫 절단([:2]/[:3])에서
    # 수요 상위 언어가 살아남게 한다. 데이터가 없으면 빈 목록 → 기존(리뷰·문의) 동작 그대로.
    _demand_ranked = sorted(
        [*mined_intents, *social_intents],
        key=lambda d: -_coerce_int(d.get("source_volume"), 0),
    )
    snippets_by_axis: Dict[str, List[str]] = defaultdict(list)
    for intent in [*_demand_ranked, *review_intents, *inquiry_intents]:
        matched = match_axis_id(
            " ".join([str(intent.get("label") or ""), *intent.get("snippets", [])[:3]]),
            axes,
        )
        if matched:
            for snippet in intent.get("snippets", [])[:2]:
                if snippet not in snippets_by_axis[matched]:
                    snippets_by_axis[matched].append(snippet)

    source_plan = {
        "generator": "value-axis-cells-v8",
        "plan": plan["summary"],
        "review_intents": len(review_intents),
        "inquiry_intents": len(inquiry_intents),
        "axis_vocab_axes": sorted(axis_vocab.keys()),
        "axis_signal_axes": sorted(snippets_by_axis.keys()),
        # 실수요·전환·소셜 신호(opt-in) — 0 이면 해당 파일 미제공(현 동작 불변).
        "mined_intents": len(mined_intents),
        "switch_intents": len(switch_intents),
        "social_intents": len(social_intents),
        # #2: 키워드 군집 수 + 축별 수요 점수(빈 dict = 접지 데이터 없음/기능 off).
        "keyword_clusters": len(intent_pool),
        "axis_demand": axis_demand_scores,
        "barrier_source": barrier_source,
    }

    client = Anthropic(api_key=api_key, max_retries=0)

    alias_summary = []
    for c in competitors:
        n_alias = len(c["keywords"])
        alias_summary.append(f"{c['name']} (+{n_alias} 별칭)" if n_alias else c["name"])
    axis_names = ", ".join(
        f"{a['label']}({'브랜드' if a.get('kind') == 'brand' else '보편'})" for a in axes
    )
    by_cat = plan["summary"]["by_category"]
    print(
        f"[{brand_name}] 진단셋 생성 시작 (가치 축 기반 v8)\n"
        f"  - 경쟁사 {len(competitors)}개: {', '.join(alias_summary)}\n"
        f"  - 가치 축 {len(axes)}개: {axis_names}\n"
        f"  - 목표 총 {plan['summary']['total']}개 "
        f"(NEUTRAL {by_cat.get('NEUTRAL', 0)} / H2H {by_cat.get('H2H', 0)} / "
        f"COMP_ONLY {by_cat.get('COMP_ONLY', 0)} / BRAND_ONLY {by_cat.get('BRAND_ONLY', 0)})\n"
        f"  - 소스 반영: REVIEW intents {len(review_intents)}개, "
        f"INQUIRY intents {len(inquiry_intents)}개, 축 어휘 {len(axis_vocab)}축, "
        f"MINED {len(mined_intents)} / SWITCH {len(switch_intents)} / SOCIAL {len(social_intents)}"
    )

    rows: List[Dict] = []
    counters: Dict[str, int] = defaultdict(int)
    persona_cursor = 0
    personas = get_personas(brand)
    location_cursor = 0
    location_tiers = get_location_tiers(brand)
    product_category = brand.get("product_category", "")

    # 보편 축 셀은 브랜드 지식(제품 설명의 차별 스펙)을 보지 않고 생성한다 —
    # 우리 답을 아는 채로 만든 질문은 리트머스가 아니라 유도 질문이 된다.
    masked_brand = dict(brand)
    masked_brand["product_description"] = (
        f"{product_category} 카테고리의 일반적인 제품" if product_category else "일반 소비재"
    )

    def axis_angle(cell: Dict, base_instruction: str) -> str:
        axis = axes_by_id[cell["axis_id"]]
        focus = axis.get("question_focus") or f"{axis['label']} 관점의 구매 판단 질문"
        lines = [f"[가치 축: {axis['label']}] {focus}", base_instruction]
        if cell["kb_exposure"] == "brand" and axis.get("kind") == "brand":
            evidence = axis.get("evidence") or ""
            if evidence:
                lines.append(
                    f"(내부 참고 근거: {evidence}) 단, 이 근거의 스펙·인증명·기술명을 질문에 "
                    f"그대로 넣지 말 것 — 소비자가 그 가치를 검증하려는 일반화된 질문으로 만든다."
                )
        snippets = snippets_by_axis.get(cell["axis_id"], [])[:3]
        if snippets:
            lines.append(
                "리뷰·문의에서 실제로 나온 관련 표현 (자연스러울 때만 참고): "
                + " / ".join(snippets)
            )
        return "\n".join(lines)

    def axis_vocab_hint(axis_id: str) -> str:
        terms = list(dict.fromkeys(axis_vocab.get(axis_id, [])[:8] + ranked_vocab[:6]))
        if not terms:
            return ""
        return (
            "[리뷰에서 자주 등장한 실제 표현 — 참고용, 자연스러울 때만 질문에 녹여라]\n"
            + ", ".join(terms)
        )

    def cell_brand(cell: Dict) -> Dict:
        return brand if cell["kb_exposure"] == "brand" else masked_brand

    plan_cells = plan["cells"]

    # ─── NEUTRAL — 축 × 스타일(구 서브분류) 셀 ───────────────────────────
    print("\n[NEUTRAL] 중립 (브랜드/경쟁사 미언급) — 축별 셀")
    mention_neutral = mention_rules_for("NEUTRAL", brand_name, "", [], competitor_names)
    neutral_styles = [(code, label, angle) for code, label, _n, angle in NEUTRAL_ANGLES]
    style_cursor = 0
    for cell in [c for c in plan_cells if c["category_code"] == "NEUTRAL"]:
        axis = axes_by_id[cell["axis_id"]]
        # 셀을 2개 스타일 서브배치로 쪼개 축 내 질문 결을 분산시킨다.
        chunks = [cell["count"]] if cell["count"] < 4 else [
            (cell["count"] + 1) // 2, cell["count"] // 2,
        ]
        for chunk_count in chunks:
            if chunk_count <= 0:
                continue
            if clinic:
                # 가격 축은 PRC 로 고정, 나머지 축은 PRC 를 뺀 스타일 — 분류와 내용이 어긋나지 않게
                style_code = clinic_style_for(cell["axis_id"], style_cursor)
                style_angle = CLINIC_NEUTRAL_ANGLES[style_code]
            else:
                style_code, _style_label, style_angle = neutral_styles[style_cursor % len(neutral_styles)]
            style_cursor += 1
            location_block, location_tier_name = pick_location(location_tiers, location_cursor)
            location_block = place_block(location_tier_name, location_block)
            location_cursor += 1
            for lang, lang_count, persona_block in cell_allocators["NEUTRAL"].take(chunk_count):
              batch = generate_batch(
                client, cell_brand(cell),
                category_code="NEUTRAL",
                target_count=lang_count,
                angle_hint=axis_angle(cell, f"질문 스타일: {style_angle}"),
                mention_rules=mention_neutral,
                persona_desc=persona_block,
                location_desc=location_block,
                target_competitor="",
                category_specific_rules="",
                label_for_log=f"{axis['label']}/{style_code}",
                brand_tokens=brand_tokens,
                all_competitor_tokens=all_competitor_tokens,
                target_competitor_tokens=[],
                few_shot_examples=get_few_shots(brand, style_code, NEUTRAL_FEW_SHOTS.get(style_code, [])),
                anti_examples=(CLINIC_NEUTRAL_ANTI if clinic else NEUTRAL_ANTI).get(style_code, []),
                vocab_hint=axis_vocab_hint(cell["axis_id"]),
                # #3: TRUST/SYM 스타일은 브랜드 실불만·반론 문장에 접지(빈 데이터면 "" → 불변)
                signal_hint=complaint_hint_block(style_code, review_intents, inquiry_intents),
                lang=lang,
                extra_check=clinic_check("NEUTRAL", style_code),
              )
              for p in batch["prompts"]:
                counters["NEUTRAL"] += 1
                pid = f"NEUTRAL-{counters['NEUTRAL']:03d}"
                rows.append(make_row(
                    prompt_id=pid,
                    category_code="NEUTRAL",
                    subcategory=style_code,   # 스타일로 강등된 구 서브분류
                    prompt_text=p,
                    target_competitor="",
                    intent_id=pid,
                    intent_source="TEMPLATE",
                    value_axis=cell["axis_id"],
                    location_tier=location_tier_name,
                    lang=lang,
                ))

    # ─── BRAND_ONLY — 축별 검증 (trust 축은 구매 확신형) ─────────────────
    print("\n[BRAND_ONLY] 자사 단독 지명 — 축별 셀")
    barrier_cursor = 0
    for cell in [c for c in plan_cells if c["category_code"] == "BRAND_ONLY"]:
        axis = axes_by_id[cell["axis_id"]]
        reassurance = axis["id"] == "trust" and bool(barriers)
        for lang, lang_count, persona_block in cell_allocators["BRAND_ONLY"].take(cell["count"]):
          if reassurance:
            barrier = barriers[barrier_cursor % len(barriers)]
            barrier_cursor += 1
            batch = generate_batch(
                client, brand,
                category_code="REASSURANCE",
                target_count=lang_count,
                angle_hint=axis_angle(
                    cell,
                    f"구매 전 결정 장벽 '{barrier['example']}'에 대한 불안을 푸는 질문. "
                    f"효과·추천·비교가 아니라 사고 나서 문제 없을지 확인하는 실제 고객 말투.",
                ),
                mention_rules=mention_rules_for("REASSURANCE", brand_name, "", [], competitor_names),
                persona_desc=persona_block,
                target_competitor="",
                category_specific_rules=f"결정 장벽: {barrier['example']}",
                label_for_log=f"{axis['label']}/REASSURANCE",
                brand_tokens=brand_tokens,
                all_competitor_tokens=all_competitor_tokens,
                target_competitor_tokens=[],
                few_shot_examples=get_few_shots(brand, "REASSURANCE", brand_reassurance_few_shots(brand_name)),
                anti_examples=REASSURANCE_ANTI,
                lang=lang,
                extra_check=clinic_check("BRAND_ONLY"),
            )
            subcategory = "REASSURANCE"
            intent_source = "INQUIRY" if barrier.get("source") == "INQUIRY" else "TEMPLATE"
          else:
            batch = generate_batch(
                client, brand,
                category_code="BRAND_ONLY",
                target_count=lang_count,
                angle_hint=axis_angle(
                    cell,
                    (
                        f"'{brand_name}'가 이 가치 축에서 실제로 가 볼 만한 병원인지 확인하는 질문. "
                        f"상담·예약·진료 방식 같은 구체 상황을 자연스럽게 담을 것(나이·금액은 넣지 말 것)."
                    ) if clinic else (
                        f"'{brand_name}'가 이 가치 축에서 실제로 살 만한지 검증하는 질문. "
                        f"시간(예: '6개월 이상'), 연령대, 가격대 같은 구체 차원을 자연스럽게 박을 것."
                    ),
                ),
                mention_rules=mention_rules_for("BRAND_ONLY", brand_name, "", [], competitor_names),
                persona_desc=persona_block,
                target_competitor="",
                category_specific_rules="",
                label_for_log=f"{axis['label']}/VALIDATION",
                brand_tokens=brand_tokens,
                all_competitor_tokens=all_competitor_tokens,
                target_competitor_tokens=[],
                few_shot_examples=get_few_shots(brand, "BRAND_ONLY", brand_only_few_shots(brand_name)),
                anti_examples=BRAND_ONLY_ANTI,
                lang=lang,
                extra_check=clinic_check("BRAND_ONLY"),
            )
            subcategory = "VALIDATION"
            intent_source = "TEMPLATE"
          for p in batch["prompts"]:
            counters["BRAND_ONLY"] += 1
            pid = f"BRAND_ONLY-{counters['BRAND_ONLY']:03d}"
            rows.append(make_row(
                prompt_id=pid,
                category_code="BRAND_ONLY",
                subcategory=subcategory,
                prompt_text=p,
                target_competitor="",
                intent_id=pid,
                intent_source=intent_source,
                value_axis=cell["axis_id"],
                lang=lang,
            ))

    # ─── H2H — 경쟁사 × 축 셀 ───────────────────────────────────────────
    print("\n[H2H] 직접 비교 — 경쟁사 × 축 셀")
    for cell in [c for c in plan_cells if c["category_code"] == "H2H"]:
        axis = axes_by_id[cell["axis_id"]]
        comp = cell["competitor"]
        comp_tokens = competitor_tokens_by_name[comp]
        comp_aliases = [t for t in comp_tokens if t != comp]
        comp_profile = competitor_profile_for(brand, comp)
        for lang, lang_count, persona_block in cell_allocators["H2H"].take(cell["count"]):
          batch = generate_batch(
            client, cell_brand(cell),
            category_code="H2H",
            target_count=lang_count,
            angle_hint=axis_angle(
                cell,
                f"'{brand_name}'와 '{comp}'를 **이 가치 축 기준으로** 비교해 구매를 결정하려는 질문. "
                f"위치 편향 방지: 두 브랜드 등장 순서를 번갈아 쓸 것. "
                f"카테고리 단어('{product_category}')를 비교어 직전에 명시할 것.",
            ),
            mention_rules=mention_rules_for("H2H", brand_name, comp, comp_aliases, competitor_names, lang=lang),
            persona_desc=persona_block,
            target_competitor=comp,
            category_specific_rules=category_specific_rules_for("H2H", comp, comp_profile, clinic=clinic),
            label_for_log=f"{comp}/{axis['label']}",
            brand_tokens=brand_tokens,
            all_competitor_tokens=all_competitor_tokens,
            target_competitor_tokens=comp_tokens,
            few_shot_examples=get_few_shots(brand, "H2H", h2h_few_shots(brand_name, comp, product_category), competitor=comp),
            anti_examples=H2H_ANTI,
            # #5: 실제 비교·전환 트리거에 접지(빈 데이터면 "" → 정적 few-shot 그대로)
            signal_hint=switch_hint_block("H2H", switch_intents),
            lang=lang,
            extra_check=clinic_check("H2H"),
          )
          for p in batch["prompts"]:
            counters["H2H"] += 1
            pid = f"H2H-{counters['H2H']:03d}"
            rows.append(make_row(
                prompt_id=pid,
                category_code="H2H",
                subcategory="",
                prompt_text=p,
                target_competitor=comp,
                intent_id=pid,
                intent_source="TEMPLATE",
                value_axis=cell["axis_id"],
                lang=lang,
            ))

    # ─── COMP_ONLY — 경쟁사 × 축 셀 ─────────────────────────────────────
    print("\n[COMP_ONLY] 경쟁사 단독 지명 — 경쟁사 × 축 셀")
    for cell in [c for c in plan_cells if c["category_code"] == "COMP_ONLY"]:
        axis = axes_by_id[cell["axis_id"]]
        comp = cell["competitor"]
        comp_tokens = competitor_tokens_by_name[comp]
        comp_aliases = [t for t in comp_tokens if t != comp]
        comp_profile = competitor_profile_for(brand, comp)
        location_block, location_tier_name = pick_location(location_tiers, location_cursor)
        location_block = place_block(location_tier_name, location_block)
        location_cursor += 1
        for lang, lang_count, persona_block in cell_allocators["COMP_ONLY"].take(cell["count"]):
          batch = generate_batch(
            client, cell_brand(cell),
            category_code="COMP_ONLY",
            target_count=lang_count,
            angle_hint=axis_angle(
                cell,
                (
                    f"'{comp}'를 알아보는 중인 사람이 **이 가치 축 기준으로** 함께 비교해 볼 다른 병원을 찾는 질문. "
                    f"진료과 단어('{product_category}')를 넣고, '{comp}'에서 받아봤다는 경험·불만은 지어내지 말 것."
                ) if clinic else (
                    f"'{comp}'를 이미 아는 소비자가 **이 가치 축이 아쉬워서** 대안·비슷한 제품을 찾는 질문. "
                    f"카테고리 단어('{product_category}')와 가격대·기간 같은 구체 조건을 자연스럽게 박을 것."
                ),
            ),
            mention_rules=mention_rules_for("COMP_ONLY", brand_name, comp, comp_aliases, competitor_names, lang=lang),
            persona_desc=persona_block,
            location_desc=location_block,
            target_competitor=comp,
            category_specific_rules=category_specific_rules_for("COMP_ONLY", comp, comp_profile, clinic=clinic),
            label_for_log=f"{comp}/{axis['label']}",
            brand_tokens=brand_tokens,
            all_competitor_tokens=all_competitor_tokens,
            target_competitor_tokens=comp_tokens,
            few_shot_examples=get_few_shots(brand, "COMP_ONLY", comp_only_few_shots(comp, product_category), competitor=comp),
            anti_examples=COMP_ONLY_ANTI,
            # #5: 실제 대안 탐색·전환 동기에 접지(빈 데이터면 "" → 정적 few-shot 그대로)
            signal_hint=switch_hint_block("COMP_ONLY", switch_intents),
            lang=lang,
            extra_check=clinic_check("COMP_ONLY"),
          )
          for p in batch["prompts"]:
            counters["COMP_ONLY"] += 1
            pid = f"COMP_ONLY-{counters['COMP_ONLY']:03d}"
            rows.append(make_row(
                prompt_id=pid,
                category_code="COMP_ONLY",
                subcategory="",
                prompt_text=p,
                target_competitor=comp,
                intent_id=pid,
                intent_source="TEMPLATE",
                value_axis=cell["axis_id"],
                location_tier=location_tier_name,
                lang=lang,
            ))

    # ─── 병원: 대표 시술·가까운 역이 모자라면 보충 (원장이 고른 강점 반영, 시범 QA B7) ───
    # 선별(select_clinic_prompts)이 30개 중 각각 20% 이상을 채우려면 후보에 여유분이 있어야 한다.
    if guard is not None:
        supplement_lang = "ko" if "ko" in base_languages else base_languages[0]
        need = focus_min_count(CLINIC_SELECTED_TOTAL) + 2
        for kind, label in (("treatments", "대표 시술"), ("places", "가까운 역·동네")):
            groups = guard.focus[kind]
            have = sum(1 for r in rows if mentions_any(r["prompt_text"], groups)) if groups else need
            if have >= need:
                continue
            names = ", ".join(g[0] for g in groups[:4])
            print(f"\n[NEUTRAL/보충] {label}({names}) 포함 질문 {have}/{need} — {need - have}개 보충")
            batch = generate_batch(
                client, masked_brand,
                category_code="NEUTRAL",
                target_count=need - have,
                angle_hint=(
                    f"질문 스타일: {CLINIC_NEUTRAL_ANGLES['CAT']}\n"
                    f"모든 질문에 {label} 중 하나({names})를 사람들이 실제로 부르는 이름 그대로 넣을 것."
                ),
                mention_rules=mention_neutral,
                persona_desc=pick_personas(personas, 0),
                target_competitor="",
                category_specific_rules="",
                label_for_log=f"보충/{label}",
                brand_tokens=brand_tokens,
                all_competitor_tokens=all_competitor_tokens,
                target_competitor_tokens=[],
                few_shot_examples=get_few_shots(brand, "CAT", NEUTRAL_FEW_SHOTS.get("CAT", [])),
                anti_examples=CLINIC_NEUTRAL_ANTI["CAT"],
                lang=supplement_lang,
                extra_check=guard.checker(category_code="NEUTRAL", subcategory="CAT", require=groups),
            )
            for p in batch["prompts"]:
                counters["NEUTRAL"] += 1
                pid = f"NEUTRAL-{counters['NEUTRAL']:03d}"
                rows.append(make_row(
                    prompt_id=pid,
                    category_code="NEUTRAL",
                    subcategory="CAT",
                    prompt_text=p,
                    target_competitor="",
                    intent_id=pid,
                    intent_source="TEMPLATE",
                    value_axis="effect",
                    lang=supplement_lang,
                ))

    # ─── 다국어 매트릭스(gpto 갭 #6) — opt-in. languages 기본 ["ko"]=무동작 ───
    base_rows = list(rows)
    try:
        languages = normalize_generation_languages(settings.get("languages") or ["ko"])
    except GenerationCompletenessError as exc:
        _persist_generation_failure(str(exc), ambiguous=False)
        print(f"[GENERATION FAILED] {exc}", file=sys.stderr)
        print("GENERATION_RUN_STATUS=failed", flush=True)
        return 1
    _glossed = gloss_rows_to_korean(client, base_rows, brand)
    if _glossed:
        print(f"\n[GLOSS] 비-ko 질문 {_glossed}개에 한국어 뜻(prompt_text_ko) 부착", flush=True)
    extra_lang_rows = localize_rows(client, base_rows, languages, brand)
    if extra_lang_rows:
        print(
            f"\n[MULTILINGUAL] +{len(extra_lang_rows)}개 "
            f"(langs={[l for l in languages if l != 'ko']})"
        )
    all_rows = [*base_rows, *extra_lang_rows]
    # [B] 산업 세그먼트: 브랜드 산업을 모든 행에 태깅(산업별 슬라이싱·커스터마이제이션 근거).
    _industry = str(brand.get("industry") or brand.get("product_category") or "")
    for _r in all_rows:
        _r["industry"] = _industry

    # ─── 검증 후 저장 ────────────────────────────────────────────────
    # 후보 CSV/리포트는 별도 경로에 먼저 직렬화한다. 한국어 기본 수량과
    # 다국어 1:1 매트릭스가 모두 완전한 경우에만 기존 정상 산출물을 교체한다.
    fieldnames = PROMPT_OUTPUT_FIELDS
    report = build_prompt_quality_report(
        rows=all_rows,
        brand=brand,
        competitors=competitors,
        targets=targets,
        source_plan=source_plan,
        base_languages=base_languages,
    )
    report["generator_version"] = PROMPT_GENERATOR_VERSION
    report["language_mix"] = language_mix
    report["axis_plan"] = plan["summary"]
    report["generation_input_hash"] = input_hash
    report["generation_model"] = PROMPT_GENERATION_MODEL
    report["localization_model"] = PROMPT_LOCALIZATION_MODEL
    report["seed"] = args.seed
    report["usage"] = dict(_runtime.GEN_USAGE)
    # cost_utils._generation_estimate가 모델별 단가로 실측 비용을 계산할 때 사용한다.
    report["usage_by_model"] = {m: dict(c) for m, c in _runtime.GEN_USAGE_BY_MODEL.items()}
    report["generation_invocation_id"] = _runtime.GEN_INVOCATION_ID
    if guard is not None:
        report["clinic_guard"] = {"rejected": dict(guard.rejected), "focus": guard.focus}
    try:
        report = publish_generation_result(
            prompts_file=prompts_file,
            report_file=report_file,
            fieldnames=fieldnames,
            base_rows=base_rows,
            localized_rows=extra_lang_rows,
            languages=languages,
            targets=targets,
            report=report,
            base_languages=base_languages,
        )
    except (GenerationCompletenessError, GenerationArtifactError) as exc:
        _persist_generation_failure(str(exc), ambiguous=False)  # 이미 쓴 비용을 원장에 적을 수 있게 남긴다
        print(f"[GENERATION FAILED] {exc}", file=sys.stderr)
        print("GENERATION_RUN_STATUS=failed", flush=True)
        return 1
    _persist_generation_invocation(status="success", reused=False)
    _runtime.GEN_FAILURE_REPORT.unlink(missing_ok=True)

    grand_total = sum(targets.values())
    print(
        f"\n[TOTAL] NEUTRAL={counters['NEUTRAL']}, H2H={counters['H2H']}, "
        f"COMP_ONLY={counters['COMP_ONLY']}, BRAND_ONLY={counters['BRAND_ONLY']}, "
        f"grand_total={len(all_rows)} / {grand_total}"
    )
    print(f"저장 → {prompts_file}")
    print("GENERATION_RUN_STATUS=success", flush=True)
    print(
        f"품질 리포트 → {report_file} "
        f"(warnings={report['quality']['warning_count']}, near_dup={report['quality']['near_duplicate_count']})"
    )

    for code, target in targets.items():
        actual = counters.get(code, 0)
        marker = "✓" if actual >= target else "⚠️"
        print(f"  {marker} {code}: {actual}/{target}")
    return 0


def cli_main() -> int:
    """Emit a terminal marker only for failures whose paid state is classified."""
    try:
        return main()
    except AmbiguousGenerationError as exc:
        _persist_generation_failure(str(exc), ambiguous=True)
        print(f"[GENERATION BLOCKED] {exc}", file=sys.stderr)
        print("GENERATION_RUN_STATUS=blocked", flush=True)
        return 1
    except GenerationCallError as exc:
        _persist_generation_failure(str(exc), ambiguous=False)
        print(f"[GENERATION FAILED] {exc}", file=sys.stderr)
        print("GENERATION_RUN_STATUS=failed", flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(cli_main())
