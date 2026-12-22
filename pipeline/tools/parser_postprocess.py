#!/usr/bin/env python3
"""결정적(LLM-free) 파서 후처리 — 테스트베드용.

입력: brands/<slug>/results/{raw_responses.json, parsed_results.csv}.
처리: ① sentiment 재분류(reclassify_brand_sentiment.classify, 교차필드 정합 포함)
      ② per-row 브랜드 추출(brands_in_response): 설정경쟁사 + 현재-run canonical + 정규식(일반명사 필터)
출력: brands/<slug>/results/eval/parsed_postprocessed.csv  (프로덕션 CSV 미변경)

사용: python tools/parser_postprocess.py --brand example_clinic
"""
import argparse
import csv
import json
import importlib.util
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)
from pipeline.tools.brand_normalize import canonicalize_brand_list, is_non_brand_term


def _load_brand_cfg(path):
    """brand_config 정본 로더(pipeline/_brandcfg) — 04 파서와 같은 effective config 로 후처리. 읽기 전용."""
    pdir = os.path.join(ROOT, "pipeline")
    if pdir not in sys.path:
        sys.path.append(pdir)
    from _brandcfg import load_brand_config

    return load_brand_config(path)


def load_module(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


RC = load_module(os.path.join(HERE, "reclassify_brand_sentiment.py"), "reclassify_brand_sentiment")


def norm(s):
    return re.sub(r"[\s\-_/\.\(\)\[\]]+", "", (s or "").lower())


# ── per-row 브랜드 추출용 정규식 (06_brand_ranking.py에서 차용) ──
BOLD = re.compile(r"\*\*([^*\n]{1,40})\*\*")
NUMBERED = re.compile(r"^\s*\d+[.)]\s+([^\n]{1,60})$", re.M)
HEAD = re.compile(r"^#+\s*\d*[.)]?\s*([^\n]{2,40})", re.M)
PAREN = re.compile(r"([\w가-힣]{2,20})\s*\(([A-Za-z][A-Za-z\s\-]{1,20})\)")
# 평문 브랜드 포착: 따옴표 안 이름 (링크 제목은 마켓플레이스 노이즈가 많아 제외)
QUOTE = re.compile(r"['\"‘’“”「『]([가-힣A-Za-z][^'\"‘’“”」』\n]{1,24})['\"‘’“”」』]")
# 마켓플레이스·플랫폼·일반어 — 브랜드 아님
NOISE = {norm(x) for x in (
    "쿠팡", "11번가", "지마켓", "gs shop", "gsshop", "번개장터", "다나와", "네이버", "스마트스토어",
    "옥션", "위메프", "티몬", "amoremall", "아모레몰", "the belle spa", "easy-k", "easyk",
)}
# 일반 카테고리/기기명 — 브랜드 아님 (06 EXTRACTION_PROMPT 규칙 기반)
GENERIC = re.compile(
    r"(트레이너|마사지기|운동기구|운동기|트레이닝|패드|매트|벨트|밴드|클리너|"
    r"케겔\s*의자|EMS\s*의자|EMS\s*기기|저주파\s*기기|힙\s*트레이너|전신\s*트레이너|"
    r"기기|의자|시스템|디바이스|기구)$"
)
TRAIL = re.compile(r"\s*(EMS|저주파|고주파|자동|케겔|골반저근|요실금|의료기기|운동기|기기|의자).*$")


def clean_candidate(c):
    c = re.sub(r"\([^\)]*\)", "", c or "").strip()
    c = c.strip(" '\"‘’“”「」『』")
    c = re.sub(r"[#*:·—]+", " ", c).strip()
    return c


def expand_structured_candidate(c):
    """Split/cut bold, numbered-list, and heading candidates into brand-like heads."""
    raw = (c or "").strip()
    if not raw:
        return []
    pieces = [raw]
    if re.search(r"\s+/\s+", raw):
        pieces.extend(re.split(r"\s+/\s+", raw))

    out = []
    seen = set()
    for piece in pieces:
        piece = piece.strip()
        if not piece:
            continue
        variants = [piece]
        for sep in (r"\s+-\s+", r":\s*", r"\s+/\s+", r"\s*[「『\"]"):
            m = re.search(sep, piece)
            if m:
                variants.append(piece[:m.start()])
        first_token = piece.split()[0] if piece.split() else ""
        if re.fullmatch(r"[A-Z][A-Z0-9.+&-]{1,10}", first_token):
            variants.append(first_token)
        for item in variants:
            key = norm(item)
            if item.strip() and key not in seen:
                seen.add(key)
                out.append(item.strip())
    return out


# bold 섹션 헤더·스펙어 — 브랜드 아님
STOPWORDS = {norm(x) for x in (
    "안전성", "기술", "사용 편의성", "편의성", "프로그램 다양성", "다양성", "효과", "가격", "디자인",
    "사용법", "사용 방법", "특징", "장점", "단점", "강도", "강도 조절", "프로그램", "리뷰", "리뷰 및 평점",
    "평점", "자극", "전기 자극", "전자기장", "하체 강화", "엉덩이 전용", "복부", "넥머신 온열", "기술 및 기능",
    "메디슨", "섹슈얼 메디슨", "요실금 치료기", "중주파", "고주파", "저주파", "작동 원리", "착용감",
    "사용 환경", "사용 목적", "배터리 수명", "내구성", "휴대성", "조작 방법",
    "AI Learning Assistant", "Guided Projects", "Learning Assistant", "Career Path",
    "강의", "강좌", "프로젝트", "실습", "커리큘럼", "학습 경로",
)}
URL_RE = re.compile(r"(https?://|www\.|\.(?:com|co|kr|net|se|org|io)\b|/)", re.I)
SENTENCEISH = re.compile(
    r"(추천|비추천|좋다|좋은|좋고|괜찮|무난|편|정도|사용|쓸|바르|고르|"
    r"보습|지속|발색|색감|색상|자연|백탁|눈\s*시림|민감성|피부|성분|"
    r"가격|가성비|후기|리뷰|입문|선물|라인|제품|브랜드|루틴|"
    r"확인|주의|테스트|구매|배송|정품|반품|교환|한줄평|다만|하지만)"
)


def looks_like_sentence(c, allow_structured_hangul=False):
    if not c:
        return True
    if SENTENCEISH.search(c):
        return True
    if re.search(r"[?!,]", c):
        return True
    if allow_structured_hangul and re.search(r"(는지|하기|까지|위한|되는|여부|기준|방법|멘토링?|연계|위주|엑셀|출강)\b", c):
        return True
    if re.search(r"[가-힣]+(은|는|이|가|을|를|에|로|면|도|만|보다)\b", c):
        return True
    words = c.split()
    if len(words) >= 4:
        return True
    # 한글 공백 구문은 설명문일 확률이 높다. 등록 alias는 위 canonical 매칭에서 이미 잡힌다.
    if re.search(r"[가-힣]", c) and len(words) >= 2 and not allow_structured_hangul:
        return True
    return False


def is_brandlike(c, allow_structured_hangul=False):
    if not c or len(c) < 2 or len(c) > 25:
        return False
    if looks_like_sentence(c, allow_structured_hangul=allow_structured_hangul):
        return False
    if GENERIC.search(c):
        return False
    if norm(c) in STOPWORDS:
        return False
    if is_non_brand_term(c):
        return False
    if URL_RE.search(c):  # URL/도메인 배제
        return False
    if re.fullmatch(r"[A-Za-z\s]{1,3}", c) and not re.fullmatch(r"[A-Z]{3}", c):  # 너무 짧은 영문
        return False
    if re.fullmatch(r"[a-z\s]+", c) and " " in c:
        return False
    return True


def is_strong_free_brand_candidate(c, source="free"):
    """랭킹 사전에 없는 정규식 후보는 매우 보수적으로만 채택.

    한글 자유 후보는 설명어/성분/효능 문구와 브랜드명의 경계가 약하므로
    bold/번호/헤딩처럼 구조가 브랜드 열거에 가까운 후보만 제한적으로 허용한다.
    """
    if norm(c) in NOISE:
        return False
    if re.search(r"[가-힣]", c):
        if source not in {"bold", "numbered", "heading"}:
            return False
        hangul_len = len(re.findall(r"[가-힣]", c))
        if hangul_len < 2 or hangul_len > 14:
            return False
        if len(c.split()) >= 4:
            return False
        if looks_like_sentence(c, allow_structured_hangul=True):
            return False
        return True
    if not re.search(r"[A-Z]", c):
        return False
    words = c.split()
    if len(words) > 4:
        return False
    return True


def extract_brands(text, canonical, competitors, our_keys):
    found = {}
    tn = norm(text)
    # (a) 설정 경쟁사 + (b) 랭킹 canonical: 본문에 등장하면 채택
    for name in list(competitors) + list(canonical):
        base = re.sub(r"\s*\(.*", "", name).strip()  # "이지케이 (Easy-K)..." -> "이지케이"
        for cand in {name, base}:
            if norm(cand) and norm(cand) in tn and norm(cand) not in our_keys:
                found[norm(base)] = base
                break
    # (c) 정규식 후보 (bold/번호/헤딩/괄호) — 일반명사 필터
    cands = []
    for m in BOLD.finditer(text):
        for cand in expand_structured_candidate(m.group(1)):
            cands.append((cand, "bold"))
    for m in NUMBERED.finditer(text):
        for cand in expand_structured_candidate(m.group(1)):
            cands.append((cand, "numbered"))
    for m in HEAD.finditer(text):
        for cand in expand_structured_candidate(m.group(1)):
            cands.append((cand, "heading"))
    for m in PAREN.finditer(text):
        cands.append((m.group(1), "paren"))
    quote_cands = [m.group(1) for m in QUOTE.finditer(text)]
    for c, source in cands:
        c = clean_candidate(c)
        c = TRAIL.sub("", c).strip() or c  # 뒤 수식어 제거 ("엘펙 솔루션 EMS..." 방지는 약하게)
        allow_structured_hangul = source in {"bold", "numbered", "heading"}
        if (
            is_brandlike(c, allow_structured_hangul=allow_structured_hangul)
            and is_strong_free_brand_candidate(c, source=source)
            and norm(c) not in our_keys
        ):
            found.setdefault(norm(c), c)
    # 따옴표 후보는 더 엄격히: TRAIL 제거 후 ≤12자, 노이즈/마켓플레이스 제외
    for c in quote_cands:
        c = clean_candidate(c)
        c = TRAIL.sub("", c).strip() or c
        if (
            is_brandlike(c)
            and is_strong_free_brand_candidate(c, source="quote")
            and len(c) <= 20
            and norm(c) not in our_keys
            and norm(c) not in NOISE
        ):
            found.setdefault(norm(c), c)
    return sorted(set(found.values()))


def apply_postprocess(rows, raw_by, brand_cfg, brand_dir=None):
    """결정적 후처리를 row dict 리스트에 in-place 적용 (LLM 없음). 04 파이프라인에서도 재사용.

    ① sentiment 재분류(reclassify + H2H verdict-tie + loss 정합)
    ② per-row 브랜드 추출 → brands_in_response
    반환: 변경된 sentiment 행 수.
    """
    keywords = RC.brand_keywords(brand_cfg)
    reference_terms = RC.build_reference_terms(keywords)
    our_keys = {norm(k) for k in keywords}
    competitors = [c.get("name", "") for c in brand_cfg.get("competitors", []) if c.get("name")]
    # Build the dictionary solely from this invocation's rows. Reading the
    # previous dashboard rankings here created a 04 -> old 06 circular
    # dependency and made identical raw/config inputs produce different CSVs.
    # brand_dir remains an ignored compatibility argument for external callers.
    del brand_dir
    canonical = set()
    for row in rows:
        for field in (
            "top_exposed_brands",
            "recommended_brands",
            "all_mentioned_brands",
            "brands_in_response",
        ):
            canonical.update(
                name.strip()
                for name in str(row.get(field) or "").split(";")
                if name.strip() and norm(name) not in our_keys
            )
        top1 = str(row.get("top1_brand") or "").strip()
        if top1 and norm(top1) not in our_keys:
            canonical.add(top1)
    canonical = {name for name in canonical if not is_non_brand_term(name)}

    sent_changes = 0
    for r in rows:
        k = (str(r.get("engine", "")), str(r.get("prompt_id")), str(r.get("run_number")))
        legacy_k = (str(r.get("prompt_id")), str(r.get("run_number")))
        resp = (raw_by.get(k) or raw_by.get(legacy_k) or {}).get("response") or ""
        new_s, _reason, _ev = RC.classify(r, resp, keywords, reference_terms=reference_terms)
        # H2H 정합: 비교 질문 sentiment는 승패에 종속 — draw(둘다좋음/비교어렵다)=neutral, win=positive, loss=negative
        if (r.get("category_code") or "") == "H2H":
            wld = (r.get("win_loss_draw") or "").strip().lower()
            new_s = {"win": "positive", "loss": "negative", "draw": "neutral"}.get(wld, "neutral")
        if new_s != (r.get("sentiment_to_brand") or ""):
            sent_changes += 1
        r["sentiment_to_brand"] = new_s
        extracted_candidates = extract_brands(resp, canonical, competitors, our_keys)
        extracted = "; ".join(
            canonicalize_brand_list(extracted_candidates, brand_cfg, include_ours=False)
        )
        r["brands_in_response"] = extracted
    return sent_changes


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--brand", required=True)
    args = ap.parse_args()
    bdir = os.path.join(ROOT, "brands", args.brand, "results")
    brand_cfg = _load_brand_cfg(os.path.join(ROOT, "brands", args.brand, "brand_config.json"))

    raw = json.load(open(os.path.join(bdir, "raw_responses.json"), encoding="utf-8"))
    raw_by = {}
    for r in raw:
        raw_by[(str(r.get("engine", "")), str(r["prompt_id"]), str(r["run_number"]))] = r
        raw_by.setdefault((str(r["prompt_id"]), str(r["run_number"])), r)
    rows = list(csv.DictReader(open(os.path.join(bdir, "parsed_results.csv"), encoding="utf-8-sig")))
    fields = list(rows[0].keys())
    if "brands_in_response" not in fields:
        fields.append("brands_in_response")

    sent_changes = apply_postprocess(rows, raw_by, brand_cfg, brand_dir=bdir)

    out_dir = os.path.join(bdir, "eval")
    os.makedirs(out_dir, exist_ok=True)
    out = os.path.join(out_dir, "parsed_postprocessed.csv")
    with open(out, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=fields)
        w.writeheader()
        for r in rows:
            w.writerow({k: r.get(k, "") for k in fields})
    from collections import Counter
    print(f"sentiment 변경 {sent_changes}/{len(rows)}행")
    print(f"sentiment 분포(mention=Y): {dict(Counter(r['sentiment_to_brand'] for r in rows if str(r.get('mention_brand','')).upper().startswith('Y')))}")
    print(f"출력 → {os.path.relpath(out, ROOT)}")


if __name__ == "__main__":
    main()
