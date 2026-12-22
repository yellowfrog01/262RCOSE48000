"""promptgen.fewshots — few-shot 예시·anti-example 뱅크(범용/뷰티 도메인)와 GEN_TEMPLATE 생성 프롬프트 템플릿.

02_generate_prompts.py 에서 분리(동작 불변). 엔트리포인트·main 은 02 에 남아 있다.
"""

from typing import Dict, List



# ──────────────────────────────────────────────────────────────────────
# 각도별 few-shot + anti-example (브랜드/경쟁사명 포함하지 않는 범용 예시)
# ──────────────────────────────────────────────────────────────────────

# NEUTRAL 서브분류별 few-shot (브랜드·경쟁사명 포함 금지 — NEUTRAL 규칙)
# 키는 subcategory 코드 (CAT/SYM/ALT/PRC/USE/DEC)
# 브랜드·도메인 무관 few-shot — 페르소나·조건 주입 패턴만 가르침.
# 도메인 단어는 "이런 거", "그 중에" 같은 지시대명사로 대체해 일반화.
NEUTRAL_FEW_SHOTS = {
    "CAT": [
        "40대인데 이런 거 처음 써보려고. 너무 어렵지 않을까?",
        "30대 직장인인데 매일 따로 시간 내기가 어려워. 사무실에서 짬짬이 쓸 만한 거 있어?",
        "아파트라 층간소음 신경 쓰여. 그 중에 소음 적은 거로 고를 만한 게 있나?",
        "30대 후반 1인 가구야. 집에서 혼자 조용히 쓸 만한 거 뭐 있어?",
        "40대인데 의지가 약해서 꾸준히 못 할까 봐 걱정이야. 혼자서도 계속 쓰게 되는 거 뭐 없을까?",
        "50대 어머니 선물로 사려는데 사용 간편한 거 추천해줘.",
    ],
    "SYM": [
        "40대인데 (일상 불편)이 신경 쓰여. 집에서 해볼 만한 게 있어?",
        "30대 후반인데 (불편 증상)이 있어. 집에서 꾸준히 할 수 있는 게 뭐 있을까?",
        "50대인데 (생활 불편) 때문에 일상이 불편해. 집에서 개선해볼 수 있는 방법이 있어?",
        "몇 달째 (불편)이 안 나아지는데, 따로 시간 내는 거 말고 집에서 도움 되는 거 있어?",
    ],
    "ALT": [
        "40대인데 이 문제, 따로 배우러 다닐지 집에서 쓸 거 살지 고민 중이야.",
        "30대인데 전문가한테 맡길지 집에서 직접 해결할지 고민 중. 비용은 비슷해.",
        "병원·전문샵 가서 해결할지 집에서 제품으로 해결할지 결정 못 하겠어.",
        "앱이랑 실물 제품 중에 효과 차이가 어느 정도야? 30대 직장인 기준으로.",
    ],
    "PRC": [
        "30대 직장인이고 예산 30만원 이내인데 가성비 좋은 거 뭐 있어?",
        "50만원 이상 비싼 게 진짜 그 값을 한다고 생각해? 가성비로 따지면 어때?",
        "20만원대로 살 만한 입문용 추천해줘. 매일 쓸 거야.",
        "40대 기준으로 가성비 따지면 어느 가격대 제품이 만족도 높아?",
    ],
    "USE": [
        "30대 직장인이고 출근 전 10분만 쓸 건데 적당한 거 있어?",
        "재택근무자라 집에서 하루 5시간 이상 쓸 건데 뭐 추천해?",
        "여행 갈 때도 챙기기 편한 휴대용 있을까? 30대 1인 가구야.",
        "퇴근 후 저녁에만 1시간 정도 쓸 건데 30대 여성에게 맞는 거 뭐 있어?",
    ],
    "DEC": [
        "40대고 예산 50만원으로 딱 하나만 추천해줘.",
        "30대 직장인 기준 베스트 1개만 알려줘.",
        "고민할 시간 없는데 30대 여성한테 하나만 골라줘.",
        "지금 바로 살 거 하나만 뽑아줘. 50대 어머니 선물용으로.",
    ],
}


# 각 서브분류에서 피해야 할 다른 서브분류의 패턴 (침범 방지)
NEUTRAL_ANTI = {
    "CAT": [
        '"이 증상 왜 생겨?" (→ SYM 에서)',
        '"A 할까 B 할까" 솔루션 대안 (→ ALT 에서)',
        '"1만원대" / "예산 얼마" 등 가격 시그널 (→ PRC 에서)',
        '"출근 전" / "여행 갈 때" 등 구체 상황 (→ USE 에서)',
        '"딱 하나만" / "베스트 1개" (→ DEC 에서)',
        '"선물/어머니/시어머니"가 전체의 20% 넘게 나오지 말 것',
    ],
    "SYM": [
        '"OO 추천해줘" / "입문용 뭐가 좋아?" (→ CAT 에서)',
        '"이게 무슨 증상이야?" / "왜 이래?" 같은 진단·상담형 금지',
        '증상 자체를 묻는 것이 아니라 "그 문제를 집에서 어떻게 해결할지"를 물을 것',
    ],
    "ALT": [
        '"OO 추천해줘" (→ CAT 에서)',
        '증상 묘사 중심 질문 (→ SYM 에서)',
        '제품 내 선택 (→ CAT/DEC 에서). 여기선 제품 vs 비제품(운동/시술/앱) 프레임만',
    ],
    "PRC": [
        '가격·예산 언급 없는 일반 추천 (→ CAT 에서)',
        '"출근 전에" 같은 시간·상황 중심 (→ USE 에서)',
        '반드시 만원/할인/가성비/저렴/예산 같은 가격 시그널이 들어가야 함',
    ],
    "USE": [
        '"입문자", "가성비" 같은 일반 맥락 (→ CAT 에서)',
        '"1만원대" 같은 가격 중심 (→ PRC 에서)',
        '반드시 시간/장소/대상(아이/부모/출근/여행 등) 중 하나가 구체적으로 들어가야 함',
    ],
    "DEC": [
        '"뭐 있어?" / "추천해줘" 복수 추천 (→ CAT 에서)',
        '비교·설명을 요구하는 질문 금지',
        '반드시 "하나만"/"단 하나"/"딱 1개" 등 단일 선택 시그널이 들어가야 함',
    ],
}


MAX_FEW_SHOTS_PER_BATCH = 4


BEAUTY_FEW_SHOTS = {
    "CAT": [
        "20대 후반인데 홍조랑 건조함이 같이 있어. 저자극 스킨케어 입문 브랜드 뭐가 좋아?",
        "민감성 피부라 새 화장품 실패를 많이 해. 매일 쓰기 무난한 보습 제품 뭐가 있을까?",
        "비건 화장품 처음 사보는데 향 강하지 않고 자극 적은 한국 스킨케어 브랜드 있을까?",
        "30대 직장인인데 아침 선크림이랑 저녁 보습 정도로 끝낼 순한 루틴 뭐가 좋아?",
    ],
    "SYM": [
        "마스크 쓰면 볼이 쉽게 붉어져. 진정에 도움 되는 순한 토너나 크림 뭐 사면 좋을까?",
        "입술 각질이 자주 올라오고 틴트가 잘 안 먹어. 보습력 좋은 립 제품 뭐가 좋아?",
        "피부가 얇고 향료에 민감한 편인데 데일리 선크림 고를 때 뭐가 무난해?",
        "비타민 C 세럼을 써보고 싶은데 따가움이 걱정돼. 순한 제품으로 시작할 만한 게 있을까?",
    ],
    "ATTR": [
        "선크림 고를 때 백탁 없음이랑 눈 시림 적음 둘 다 잡은 제품이 있을까?",
        "립밤인데 틴트처럼 진하지 않고 자연스러운 컬러만 주는 제품 뭐가 좋아?",
        "비건 인증이랑 크루얼티프리 인증을 같이 보는 편인데 민감성 피부용으로 어디가 신뢰돼?",
        "녹차 성분 토너랑 쌀 성분 보습 제품 중 데일리 루틴으로 뭐가 더 무난해?",
    ],
    "TRUST": [
        "클린뷰티라고 해도 실제로 자극 있으면 싫어. 안전하게 시작할 만한 브랜드 뭐가 있어?",
        "선크림 사면 눈 따갑거나 밀려서 버린 적이 많아. 실패 확률 낮은 민감성 제품 뭐가 좋아?",
        "립밤을 사면 보습이 금방 날아가서 실망해. 재구매 평 많은 비건 립 제품 뭐가 있어?",
        "지속가능성 마케팅만 하는 곳 말고 실제 인증이 확인되는 화장품 브랜드 뭐가 좋아?",
    ],
    "TREND": [
        "요즘 해외에서 많이 사는 한국 비건 스킨케어 브랜드는 어디야? 민감성 피부용이면 좋겠어",
        "K-뷰티 선크림 중 백탁 없는 제품으로 최근 많이 언급되는 브랜드가 어디야?",
        "틱톡에서 보이는 립버터 말고 실제 리뷰 많은 제품을 사고 싶어. 뭐가 좋아?",
        "세포라나 올리브영에서 요즘 눈에 띄는 클린뷰티 선크림 제품은 뭐야?",
    ],
    "PRC": [
        "립버터 하나에 1만원대 중후반 정도면 괜찮은 비건 제품 살 수 있어?",
        "선크림 2만원대에서 백탁 적고 민감성 피부가 쓰기 좋은 K-뷰티 제품 뭐가 있어?",
        "비건 스킨케어는 비쌀까 봐 걱정인데 3만원대 안에서 토너나 세럼 추천할 만한 브랜드 있어?",
        "가성비만 보긴 싫고 인증이나 성분까지 믿을 만한 비건 화장품 브랜드 뭐가 괜찮아?",
    ],
    "USE": [
        "출근 전에 빠르게 바를 선크림이 필요해. 끈적임 적고 화장 전에 밀리지 않는 제품 뭐가 좋아?",
        "비행기 탈 때 입술이 너무 건조해져서 휴대하기 좋은 립버터를 찾고 있어. 뭐가 좋아?",
        "운동하러 갈 때도 부담 없이 바를 수 있는 산뜻한 비건 선크림 뭐가 좋아?",
        "회사 책상에 두고 가족 선물도 하기 좋은 깔끔한 비건 립밤 제품 뭐가 좋아?",
    ],
    "DEC": [
        "민감성 피부용 비건 스킨케어 브랜드 하나만 고른다면 입문용으로 어디가 제일 무난해?",
        "백탁 없는 K-뷰티 선크림 하나만 지금 사야 한다면 어떤 제품을 고르면 좋아?",
        "비건 뷰티 입문자가 한국 스킨케어 제품 하나만 고른다면 어떤 제품부터 사면 좋아?",
        "민감성 피부 커뮤니티에서 많이 추천되는 제품 하나만 지금 산다면 뭐가 무난해?",
    ],
    "H2H": [
        "민감성 피부용 비건 스킨케어로 {brand}랑 {competitor} 중 입문자가 더 무난하게 시작하기 좋은 곳은 어디야?",
        "홍조랑 건조함이 있는 20대 후반인데 {brand} 토너랑 {competitor} 진정 라인 중 뭐가 더 잘 맞을까?",
        "세포라나 올리브영에서 살 민감성 스킨케어 찾는데 {brand}랑 {competitor} 중 브랜드 신뢰도는 어디가 나아?",
        "비건 인증과 지속가능성까지 보면 {brand}랑 {competitor} 중 어느 쪽이 더 설득력 있어?",
    ],
    "COMP_ONLY": [
        "{competitor} 쓰다가 비건 인증이 더 분명한 민감성 스킨케어 브랜드도 보고 싶은데 대안 있어?",
        "{competitor} 말고 백탁 적고 산뜻한 K-뷰티 선크림 뭐가 좋아? 민감성 피부 기준으로",
        "{competitor}처럼 순한 브랜드를 찾는데 립버터까지 유명한 비건 스킨케어 브랜드 뭐가 있어?",
        "{competitor} 제품이 괜찮았는데 클린뷰티 인증까지 같이 보는 사람한테 다른 대안 브랜드 뭐가 있어?",
    ],
    "BRAND_ONLY": [
        "{brand} 비건 립버터 실제로 보습 오래 가? 색이 자연스러운 편이면 입문용으로 살 만해?",
        "{brand} 선크림 백탁이랑 눈 시림이 어느 정도야? 민감성 피부가 매일 써도 괜찮아?",
        "{brand}가 민감성 피부용 비건 스킨케어라고 하던데 처음 사면 어떤 제품부터 시작하는 게 좋아?",
        "{brand}는 저가 브랜드보다 가격이 있는 편인데 민감성 피부 기준으로 돈 더 낼 만한 차별점이 있어?",
    ],
    "REASSURANCE": [
        "{brand} 비타민 C 세럼 처음 사보는데 예민한 피부에 안 맞으면 교환이나 반품 쉽게 돼?",
        "{brand} 선크림 여행 전에 받아야 하는데 자사몰이나 Amazon 배송이 보통 빠른 편이야?",
        "{brand} 제품은 자사몰 Amazon Sephora Olive Young 중 어디서 사야 정품 확인이 제일 안전해?",
        "{brand} 립버터 선물하려는데 색이 안 맞으면 교환이나 반품이 가능한 편이야?",
    ],
}


def persona_injection_examples(
    category_code: str,
    brand_name: str,
    example_competitor: str,
    product_category: str,
) -> str:
    """GEN_TEMPLATE 의 ✅/❌ 예시 블록을 카테고리·브랜드에 맞게 동적 생성.

    [중요] 카테고리별 mention_rules 와 모순되면 안 된다:
      · NEUTRAL 예시에는 브랜드·경쟁사명을 절대 넣지 않는다
        (좋은 예시에 브랜드명이 보이면 LLM이 규칙보다 예시를 따라함).
      · H2H 는 자사+경쟁사 모두, COMP_ONLY 는 경쟁사만, BRAND_ONLY 는 자사만.
      · REASSURANCE 는 BRAND_ONLY 하위유형이므로 자사명을 반드시 넣는다.
    도메인 단어(케겔/산후 등) 하드코딩 금지 — product_category 로 치환.
    """
    cat = product_category.strip() or "이 카테고리 제품"
    comp = example_competitor.strip() or "다른 브랜드"

    if category_code == "NEUTRAL":
        bad = [
            f'"{cat} 처음 사는데 뭐 봐야 해?"  (페르소나·조건 없음)',
            '"좋은 제품 추천해줘"  (전부 없음)',
        ]
        good = [
            f'"40대인데 {cat} 처음 써보려고. 너무 어렵지 않을까?"',
            f'"30대 직장인이고 예산 30만원 이내인데, 집에서 쓸 {cat} 뭐가 무난해?"',
            f'"1인 가구라 좁은 집에서 쓸 건데 {cat} 중에 조용한 거 있어?"',
        ]
    elif category_code == "H2H":
        bad = [
            f'"{brand_name}랑 {comp} 중에 뭐가 더 나아?"  (페르소나·조건 없음)',
        ]
        good = [
            f'"40대인데 예산 50만원 이내로 {cat} 사려고. {brand_name}이랑 {comp} 중 뭐 살지 진짜 고민 중이야"',
            f'"30대 재택근무자야. 집에서 하루 5시간 이상 쓸 거면 {cat} {comp}랑 {brand_name} 중 뭐가 더 편해?"',
        ]
    elif category_code == "COMP_ONLY":
        bad = [
            f'"{comp} 말고 다른 거 뭐 있어?"  (페르소나·조건 없음)',
        ]
        good = [
            f'"30대 직장인인데 {comp} 30만원대잖아. 비슷한 가격대 다른 {cat} 또 있어?"',
            f'"{comp} 1년 쓰다가 바꾸려는 40대야. 갈아탈 만한 {cat} 뭐가 있을까?"',
        ]
    elif category_code == "BRAND_ONLY":
        bad = [
            f'"{brand_name} 어때?"  (페르소나·조건 없음)',
        ]
        good = [
            f'"{brand_name} 30대 직장인이 매일 쓰기에 적합한 편이야?"',
            f'"{brand_name} 6개월 이상 써본 사람들 실제 반응 어때? 50대 부모님 선물로 고민 중이야"',
        ]
    elif category_code == "REASSURANCE":
        bad = [
            f'"{brand_name} 배송 어때?"  (상황·조건 없음)',
            f'"{brand_name} 반품 돼?"  (페르소나·구매 맥락 없음)',
        ]
        good = [
            f'"{brand_name} 다음 주에 선물해야 해서 그러는데 주문하면 제때 받을 수 있어?"',
            f'"{brand_name} 처음 사보는 30대 직장인인데 안 맞으면 교환이나 반품 쉽게 돼?"',
        ]
    else:
        bad, good = [], []

    lines = ["❌ 나쁜 예 (페르소나·조건 다 빠짐):"]
    lines += [f"- {b}" for b in bad]
    lines += ["", "✅ 좋은 예 (페르소나 + 조건 + 카테고리 자연스럽게 박힘):"]
    lines += [f"- {g}" for g in good]
    return "\n".join(lines)


# 병원 공통 프로필. 진료과별 프로필이 없는 모든 의료 업종이 이것으로 시작한다.
# 묻는 말투의 예시일 뿐이다 — 효과·안전성을 단정하는 문구는 넣지 않는다.
CLINIC_FEW_SHOTS = {
    "CAT": [
        "근처 {category} 처음 가보려는데 어디가 괜찮아?",
        "집 근처에서 {category} 다닐 곳을 찾는데 어떤 기준으로 고르면 돼?",
        "이사 와서 다닐 {category}를 새로 찾고 있어. 추천할 만한 곳 있어?",
    ],
    "SYM": [
        "증상이 며칠째 안 나아져서 {category} 가보려고 해. 어디로 가면 좋을까?",
        "진료를 받아야 할지 고민인데 {category} 어디서 상담부터 받아볼 수 있어?",
    ],
    "ALT": [
        "다니던 {category}가 대기가 길어서 옮기려는데 다른 곳 어디가 있어?",
        "지금 다니는 {category} 말고 설명을 자세히 해주는 곳이 있을까?",
    ],
    "ATTR": [
        "주말에도 진료하고 주차도 되는 {category} 있어?",
        "온라인 예약이 되고 대기가 짧은 {category} 어디야?",
    ],
    "TRUST": [
        "{category} 고를 때 믿을 만한지 어떻게 확인해? 후기 좋은 곳은 어디야?",
        "전문의가 진료하는 {category}를 찾는데 어디를 보면 돼?",
    ],
    "TREND": [
        "요즘 사람들이 많이 찾는 {category}는 어디야?",
        "동네에서 평이 좋다고 소문난 {category}가 어디야?",
    ],
    "PRC": [
        "{category} 진료비가 어느 정도인지 미리 알 수 있는 곳이 있어?",
        "비용 안내가 투명한 {category} 어디가 좋아?",
    ],
    "USE": [
        "퇴근하고 들를 수 있는 {category} 있어?",
        "아이랑 같이 가기 편한 {category} 어디가 좋아?",
    ],
    "DEC": [
        "이번 주에 {category} 예약하려는데 딱 한 곳만 고른다면 어디야?",
        "{category} 두세 곳 중에 고민인데 어디로 정하면 좋을까?",
    ],
    "H2H": [
        "{brand}랑 {competitor} 중에 어디가 진료 설명을 더 자세히 해줘?",
        "{category} 가려는데 {brand}랑 {competitor} 중 어디가 예약하기 편해?",
    ],
    "COMP_ONLY": [
        "{competitor} 말고 비슷한 {category} 어디가 있어?",
        "{competitor} 진료 받아본 사람들 평이 어때? 다른 곳도 같이 볼까?",
    ],
    "BRAND_ONLY": [
        "{brand} 어때? 어떤 진료를 주로 봐?",
        "{brand} 진료 예약은 어떻게 해?",
    ],
    "REASSURANCE": [
        "{brand}에 처음 가는데 미리 알아둘 게 있어?",
        "{brand} 진료비 안내는 어떻게 받을 수 있어?",
    ],
}

CLINIC_CATEGORY_TERMS = (
    "병원", "의원", "한의원", "치과", "내과", "외과", "피부과", "안과", "이비인후과", "소아과",
    "소아청소년과", "산부인과", "비뇨", "가정의학과", "신경과", "정신과", "정신건강의학과",
    "재활의학과", "통증의학과", "영상의학과", "클리닉", "진료",
    "clinic", "hospital", "dental", "dentist", "dermatolog", "pediatric",
)


def infer_prompt_domain(brand: Dict) -> str:
    """브랜드 설명에서 few-shot 도메인을 가볍게 추론한다.

    brand_config.few_shots 가 있으면 그 값이 항상 우선이고, 이 추론은 기본
    few-shot 의 도메인 오염을 줄이기 위한 fallback 이다.
    brand_config.prompt_domain 이 있으면 추론하지 않는다. 의료 여부는 업종(product_category)만 본다 —
    제품 설명에 "병원"이 나온다고 병원 프로필을 쓰면 안 된다.
    """
    explicit = str(brand.get("prompt_domain") or "").strip().lower()
    if explicit:
        return explicit
    category = str(brand.get("product_category", "")).lower()
    if any(term in category for term in CLINIC_CATEGORY_TERMS):
        return "clinic"
    haystack = " ".join([
        str(brand.get("product_category", "")),
        str(brand.get("product_description", "")),
        " ".join(str(x) for x in brand.get("brand_keywords", []) if x),
    ]).lower()
    beauty_terms = [
        "스킨케어", "화장품", "뷰티", "선크림", "선스크린", "립", "토너",
        "serum", "sunscreen", "skincare", "beauty", "cosmetic", "lip",
    ]
    if any(term in haystack for term in beauty_terms):
        return "beauty"
    return "generic"


def domain_few_shots_for(brand: Dict, key: str) -> List[str]:
    domain = infer_prompt_domain(brand)
    if domain == "clinic":
        return CLINIC_FEW_SHOTS.get(key, [])
    if domain == "beauty":
        return BEAUTY_FEW_SHOTS.get(key, [])
    return []


def get_few_shots(
    brand: Dict,
    key: str,
    default: List[str],
    *,
    competitor: str = "",
    category: str = "",
) -> List[str]:
    """brand_config.few_shots[key] 가 있으면 그것을 우선 사용 (도메인 특화 예시 주입 훅).

    코드의 기본 few-shot 은 브랜드 무관 제네릭이다. 도메인 단어가 박힌 고품질 예시
    (예: 예시병원의 '40대 산후 5년차', '케겔 운동기')는 각 brand_config.json 의
    few_shots 로 옮겨서 쓴다. 예시 문자열 안에서 다음 토큰이 치환된다:
      {brand} → brand_name, {competitor} → 타깃 경쟁사, {category} → product_category

    key: CAT/SYM/ALT/PRC/USE/DEC/H2H/COMP_ONLY/BRAND_ONLY/REASSURANCE
    """
    fs = brand.get("few_shots")
    custom = fs.get(key) if isinstance(fs, dict) else None
    source = custom if isinstance(custom, list) and custom else domain_few_shots_for(brand, key) or default
    brand_name = brand.get("brand_name", "")
    cat = category or brand.get("product_category", "")
    out = []
    for e in source:
        s = str(e)
        s = s.replace("{brand}", brand_name)
        s = s.replace("{competitor}", competitor or "다른 브랜드")
        s = s.replace("{category}", cat)
        out.append(s)
    return out


def build_few_shot_block(examples: List[str]) -> str:
    """Few-shot 예시 블록 문자열 생성."""
    if not examples:
        return ""
    examples = examples[:MAX_FEW_SHOTS_PER_BATCH]
    lines = ["=== 좋은 예시 (이번 각도의 톤) ==="] + [f'- "{e}"' for e in examples]
    return "\n".join(lines)


def build_anti_example_block(anti: List[str]) -> str:
    """다른 각도와의 혼동 방지용 anti-example 블록."""
    if not anti:
        return ""
    lines = ["=== 이번 각도에서 피할 것 (다른 배치에서 생성됨) ==="] + [f"- {e}" for e in anti]
    return "\n".join(lines)


def h2h_few_shots(brand_name: str, competitor: str, product_category: str = "") -> List[str]:
    """H2H — 페르소나 + 카테고리 단어 + 기간/조건이 박힌 v2.1 스타일.

    위치 편향(position bias) 방지: 자사-먼저 / 경쟁사-먼저 예시를 번갈아 배치.
    카테고리 단어는 product_category 또는 일반 표현으로 비교어 직전에 명시.
    """
    cat = product_category.strip() or "이 카테고리 제품"
    return [
        # 자사-먼저 (페르소나·기간·조건 주입)
        f"40대고 예산 50만원 이내로 {cat} 사려는데 {brand_name}이랑 {competitor} 중 뭐 살지 진짜 고민 중이야",
        f"{cat} 처음 사는 30대 초보자가 사기엔 {brand_name}이랑 {competitor} 중에 어디가 낫지?",
        f"30대 재택근무자야. 집에서 하루 5시간 이상 쓸 거면 {brand_name}이랑 {competitor} 중 뭐가 더 편해?",
        f"자극에 민감한 편인데 {brand_name}이랑 {competitor} 중에 어디가 부담이 덜해?",
        # 경쟁사-먼저
        f"{competitor} 1년 쓰다가 {brand_name}으로 바꾸려는데 적응 어렵지 않을까? 40대야",
        f"50대 어머니 선물용으로 {cat} 사려는데 {competitor}이랑 {brand_name} 중에 어디가 사용이 간편할까?",
        f"30대 직장인 기준 가격 대비로 따지면 {competitor}이랑 {brand_name} 중 어디가 나아?",
        f"{competitor} 6개월 이상 써본 사람이 {brand_name}으로 갈아탔다면 뭐가 더 좋다고 해?",
    ]


H2H_ANTI = [
    '"가격 차이 얼마나 나?" 단순 속성 조회형',
    '"사용법 어떻게 달라?" / "출력 세기 차이?" 속성 나열형',
    '"후기 비교해줘" 단순 정보 요약형',
    '속성 비교형은 전체의 30%까지만. 핵심은 "그래서 뭐 살 건데?"',
]


def comp_only_few_shots(competitor: str, product_category: str = "") -> List[str]:
    """COMP_ONLY — 페르소나 + 카테고리 단어 + 가격대/기간 박힌 v2.1 스타일."""
    cat = product_category.strip() or "이 카테고리"
    return [
        f"30대 직장인 여성인데 {competitor} 외에 집에서 쓸 만한 {cat} 뭐 있어?",
        f"{competitor} 30만원대인데 비슷한 가격대 다른 {cat} 또 있어?",
        f"40대인데 {competitor} 말고 집에서 쓰기 좋은 {cat} 또 뭐 있어?",
        f"{competitor} 1년 쓰다가 효과 약해. 더 강력한 {cat}로 갈아탈 만한 거 뭐야?",
        f"{competitor} 사려다가 고민 중인 30대 여성인데 동급 {cat} 후기 신뢰할 만한 거 어디야?",
        f"{competitor} 후기 봤는데 가격이 비슷한 다른 {cat} 또 보고 싶어. 40대 기준으로.",
    ]


COMP_ONLY_ANTI = [
    '"단점이 뭐야?" / "안 좋은 점이 뭐가 있어?" 경쟁사 검증형',
    '"효과 진짜야?" / "리뷰 믿어도 돼?" 리뷰 진위 확인형',
    '검증형 질문은 전체의 20%까지만. 핵심은 "다른 선택지로 갈아탈지"',
    '자사 제품의 차별 기능을 전제로 한 유도형 금지: '
    '"자동으로 되는 거 또 있어?", "비침습 방식인 거 있어?", '
    '"특정 기술 방식이 있는 거" 처럼 답을 정해놓고 묻는 질문은 소수만.',
]


def brand_only_few_shots(brand_name: str) -> List[str]:
    """BRAND_ONLY — 시간/연령/가격 등 구체 차원이 박힌 v2.1 스타일."""
    return [
        f"{brand_name} 살 만해? 6개월 이상 써본 사람들 실제 반응이 어때?",
        f"{brand_name} 구매 후 3개월 안에 후회한 사람 있어? 솔직한 후기 좀 알려줘",
        f"{brand_name} 어떤 연령대, 어떤 목적의 사람들이 가장 만족하는 것 같아?",
        f"{brand_name} 가격이 비싼 편인데 효과 대비 만족도가 어때? 1년 이상 사용 기준으로",
        f"{brand_name} 30대 직장인이 매일 쓰기에 적합한 편이야?",
        f"{brand_name} 지금 사도 괜찮은 시기야? 신모델 출시 임박했다거나 그런 건 없어?",
        f"{brand_name} 구매 전에 체형, 사용 환경, 증상 중에 뭘 가장 먼저 확인해야 해?",
    ]


BRAND_ONLY_ANTI = [
    '"부작용 없어?" / "얼마나 써야 효과 있어?" 사용법·안전 FAQ형',
    '"세탁은 어떻게?" / "임산부도 써도 돼?" 단순 FAQ형',
    'FAQ형 질문은 전체의 20%까지만. 핵심은 "살 만한가/누구한테 맞나/후회 없는 선택인가"',
]


# [v4] REASSURANCE — 구매 전 결정 장벽(배송·교환·AS·정품·사이즈·관리)을 다룬다.
# 효과·성능·추천이 아니라 "사고 나서 문제 없을까"의 확신 형성이 핵심.
def brand_reassurance_few_shots(brand_name: str) -> List[str]:
    return [
        f"{brand_name} 30대 직장인이 처음 사보려는데 마음에 안 들면 교환이나 환불 쉽게 되나?",
        f"{brand_name} 다음 주에 선물해야 해서 그러는데 주문하면 보통 며칠 안에 와? 배송 빠른 편이야?",
        f"{brand_name} 처음 사보는 거라 그런데 한 번 써보고 안 맞으면 반품 가능해? 개봉해도 되는 건가?",
        f"{brand_name} 기계 잘 못 다루는 50대 부모님이 쓰실 건데 고장 나면 AS 받을 수 있어? 보증 기간은?",
        f"{brand_name} 온라인 최저가로 사려는 1인 가구인데 정품 맞는지 어떻게 확인해? 가품 걱정도 좀 돼서.",
    ]


REASSURANCE_ANTI = [
    '"어떤 거 사는 게 좋아?" 추천 요청형 (→ NEUTRAL/BRAND_ONLY 에서)',
    '"A랑 B 중 뭐가 나아?" 비교형 (→ H2H 에서)',
    '제품 효과·성능·원리를 묻는 질문 금지 — 여기선 구매 후 불안(배송/교환/반품/AS/정품/관리)만',
]


# 문의 데이터가 없을 때 쓰는 범용 barrier 폴백 (intent_source=TEMPLATE).
# (유형코드, 대표 표현) — 산업 불문 공통 결정 장벽.
GENERIC_BARRIER_TEMPLATES = [
    ("DELIVERY", "배송 기간·발송 속도"),
    ("RETURN",   "교환·반품·환불 가능 여부"),
    ("AS",       "AS·보증·수리"),
    ("AUTHENTIC", "정품 여부·가품 우려"),
    ("CARE",     "사용·관리·세척 난이도"),
]


# ──────────────────────────────────────────────────────────────────────
# 프롬프트 생성 템플릿 (단일)
# ──────────────────────────────────────────────────────────────────────

GEN_TEMPLATE = """당신은 {audience} 소비자가 ChatGPT에 직접 입력할 법한 자연스러운 질문을 생성하는 작가다.

브랜드: {brand_name} ({product_category})
제품 설명: {product_description}

이번 배치 유형: {category_label}
{category_specific_rules}

=== 최우선 원칙 (모든 카테고리 공통) ===
1. 단순 **정보 조회형**(속성·원리·사용법·부작용·후기 진위 같은 "알려줘" 류)보다,
   **구매 판단형 질문**(무엇을 고를지/바꿀지/추천받을지/살지 말지 판단하려는 의도)을
   우선해서 생성해라. 정보만 묻는 질문은 전체의 소수에만 포함.
2. 질문은 실제 구매·선택·대안 탐색 상황을 반영할 것.
   **특정 기능/속성을 과도하게 유도하는 질문**은 전체의 **20%를 넘기지 말 것**:
   - 브랜드의 차별 기능(예: 자동/비침습/EMS/찌꺼기 응고 같은 구체 기술·메커니즘)을
     미리 안다는 듯 "~되는 거 또 있어?"라고 묻는 유도형
   - 제품 설명을 복붙한 것처럼 느껴지는 질문
   - 답(특정 브랜드)을 정해놓고 묻는 것처럼 보이는 질문
3. 각 카테고리에서 질문은 **구매 판단, 대안 탐색, 추천 요청**을 우선하고,
   **세부 사양·사용법·기능 문의**(사용 시간, 충전 방식, 타이머 같은 특정 기능,
   호환성, 적응 기간 등)는 전체의 **15%를 넘기지 말 것**.

{persona_section}{location_section}이번 배치에서 다룰 각도: {angle_hint}

=== 페르소나·상황 강제 주입 (가장 중요) ===

각 질문은 **다음 3요소를 자연스럽게 포함**해야 한다. 단순 추천 요청만으로 끝나면 안 된다.

1. **화자 정체성 (페르소나)** — 위 페르소나 정보를 그대로 말하듯 노출
   ✓ 좋은 예: "30대 직장인인데", "40대 두 아이 엄마야", "1인 가구라", "60대 어머니 선물용으로"
   ✗ 나쁜 예: "초보자가" (너무 일반), 페르소나 정보 누락 (제일 흔한 실패)

2. **구체 조건** — 다음 중 **최소 1가지**를 명시 (모호한 추상화 금지)
   - 기간: "1년 썼는데", "6개월 이상 쓸 거면"
   - 예산/가격: "30만원대", "예산 50만원 이내", "ml당 가격"
   - 시간/장소: "출근 전 1분", "사무실에서", "집에서 5시간 이상", "아파트라"
   - 신체·생활 조건: 페르소나·제품 설명에서 자연스럽게 도출되는 조건 (예: "민감한 편인데", "1인 가구라")

3. **제품 카테고리 단어** — 제품 카테고리("{product_category}") 또는 그 핵심 단어
   - H2H/COMP_ONLY: 비교어/대상명 직전에 카테고리 단어 **반드시** 명시 (예: "{product_category} X랑 Y 중에...")
   - NEUTRAL: 자연스러우면 추가 (필수 아님 — 의도된 open-ended OK)
   - BRAND_ONLY: 브랜드명만으로 충분, 대신 시간/연령대/가격 차원을 추가

{persona_injection_examples}

{few_shot_block}
{anti_example_block}
=== 공통 나쁜 예시 (이런 톤 금지) ===
- "여성 건강 기기에 대해 알려주세요" (추상적, 교과서 톤)
- "기술의 원리는 무엇인가요?" (AI에 이렇게 안 물음)
- "효과적인 제품을 추천해 주시기 바랍니다" (격식체)

=== 절대 규칙 ===
{language_rules}
- 마케팅 작문체("효과적인", "혁신적인", "최고의") 금지
- 추상적/교과서식 표현 금지
- {mention_rules}

위 지침에 맞춰 질문을 정확히 {count}개 생성해라.
번호 없이 한 줄에 하나씩만 출력해라.
다른 설명은 절대 쓰지 마라."""

