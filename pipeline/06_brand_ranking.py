"""
카테고리별 응답에서 브랜드 언급 집계 & 랭킹.

기본 대상: NEUTRAL, COMP_ONLY (--category 로 단일 지정 가능)

1. parsed_results.csv 스키마에 all_mentioned_brands 컬럼이 있으면 값이 비어 있어도 구조화 경로 사용
2. 컬럼이 없는 legacy 결과만 명시 플래그와 영속 캐시를 거쳐 Claude 정제 fallback 사용
3. 브랜드별 등장 응답 수 → % → 순위
6. <brand>/results/dashboard/<category>_brand_ranking.json 저장
   - NEUTRAL → neutral_brand_ranking.json
   - COMP_ONLY → comp_only_brand_ranking.json
   - 선택된 primary run에 해당 카테고리 표본이 없으면 total_runs=0,
     rows=[]인 명시적 not_sampled 산출물을 기록한다.

출력 구조:
{
  "total_responses": 150,
  "our_brand_name": "예시브랜드",
  "our_brand_rank": 8,
  "our_brand_share": 0.0,
  "rows": [
    {"rank": 1, "brand": "리스테린", "hit_count": 41, "share": 27.33, "is_ours": false, "is_known_competitor": true},
    ...
  ]
}
"""

import argparse
import csv
import hashlib
import json
import os
import re
import sys
from collections import Counter
from typing import Dict, List, Set, Tuple

_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)
import config
from config import ANTHROPIC_API_KEY
from _brandcfg import load_brand_config
from pipeline.tools.brand_normalize import canonicalize_brand_list, is_plausible_brand_name
from anthropic import Anthropic

RANKING_CLAUDE_MODEL = getattr(
    config,
    "RANKING_CLAUDE_MODEL",
    getattr(config, "PROMPT_LOCALIZATION_MODEL", "claude-haiku-5-5"),
)


BOLD_PAT = re.compile(r"\*\*([^*\n]{1,50})\*\*")
HEAD_PAT = re.compile(r"^#+\s+([^\n#]+)$", re.M)
# 번호 리스트 항목 (예: "3. 헥사메딘(Hexamidine) 가글액")
NUMBERED_PAT = re.compile(r"^\s*\d+\.\s+([^\n]{1,80})$", re.M)
# 한글/영문 + (영문 표기) 패턴 (예: "리스테린(Listerine)", "Hexamidine")
PAREN_PAT = re.compile(r"([\w가-힣]{2,20})\s*\(([A-Za-z][A-Za-z\s]{1,20})\)")
LEGACY_CACHE_VERSION = "brand_ranking_legacy_v1"
DASHBOARD_MANIFEST_NAME = "dashboard_manifest.json"

NON_BRAND_NAMES = {
    "amazon", "아마존", "amazon brand store", "ships from amazon",
    "sephora", "세포라", "clean at sephora", "olive young", "올리브영",
    "google", "구글", "youtube", "유튜브", "instagram", "인스타그램",
    "b corp", "certified b corporation", "peta", "leaping bunny",
    "vegan", "vegan friendly", "vegan certification", "cruelty free",
    "sensitive skin", "fragrance free", "no white cast", "unscented",
    "official store", "find a store", "free returns",
}

EXTRACTION_PROMPT = """당신은 한국어 커머스 응답 분석가입니다.
아래는 한 제품 카테고리의 AI 답변에서 반복적으로 등장한 bold/헤딩 문구 후보들입니다.
이 중 **실제 브랜드 또는 상표(제품 라인업명)** 만 골라내고, 같은 브랜드의 다양한 표기는
**하나의 대표 한국어 이름**으로 통합해 주세요.

제품 카테고리: {category}
후보 (빈도 내림차순):
{candidates}

[브랜드 vs 일반 제품군 — 매우 중요]

✓ 브랜드인 것 (포함):
- 고유명사 회사·제품명: "리스테린", "가그린", "케어플란트", "Listerine"
- 영문 회사명·로고가 있는 것: "Philips", "P&G"
- 특정 제조사가 출시한 라인업명: "리스테린 토탈케어", "오랄비 PRO"

✗ 브랜드가 아닌 것 (반드시 제외):
- 일반 제품군·기기 종류: "케겔 트레이너", "바이오피드백 기기", "저항밴드",
  "골반저근 운동기", "전기자극 기기", "EMS 기기", "혀클리너", "치실"
- 성분·재료명: "알코올", "불소", "프로폴리스"
- 사용법·기능 설명: "혀 클리너 사용", "양치 후 헹굼"
- 신체 부위·증상명: "골반저근", "잇몸", "구취"
- 운동·시술 카테고리: "케겔 운동", "스케일링"
- 형용 수식어 단독: "프리미엄", "휴대용", "입문용"

[판정 기준]
- 한국어 또는 외래어 **고유명사**여야 함 (회사명/상표명).
- 일반 명사구가 "OO 트레이너", "OO 기기", "OO 밴드"처럼 끝나면 100% 브랜드 아님.
- 확신 50% 미만이면 **반드시 빼기** — 빠뜨리는 게 잘못 포함하는 것보다 낫다.

출력 규칙:
- JSON 배열만 출력. 다른 설명 금지.
- 각 요소 구조: {{"canonical": "대표명", "aliases": ["표기1", "표기2", ...]}}
- 라인업/버전명은 상위 브랜드로 통합 (예: "리스테린 토탈케어" → canonical "리스테린").
- 영문 표기(예: "Listerine")가 있으면 aliases에 포함.
- 최대 20개. 후보 중 진짜 브랜드가 0개면 빈 배열 [] 반환.

JSON:"""


def load_raw_responses(brand_dir: str, raw_path: str = "") -> List[Dict]:
    path = raw_path or os.path.join(brand_dir, "results", "raw_responses.json")
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def load_parsed_rows(brand_dir: str, parsed_path: str = "") -> Tuple[List[str], List[Dict]]:
    path = parsed_path or os.path.join(brand_dir, "results", "parsed_results.csv")
    if not os.path.exists(path):
        return [], []
    with open(path, "r", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f)
        return list(reader.fieldnames or []), list(reader)


def has_structured_mentions_schema(fieldnames: List[str]) -> bool:
    return "all_mentioned_brands" in fieldnames


def load_off_topic_keys(brand_dir: str, parsed_path: str = "") -> Set[Tuple[str, str, int]]:
    """parsed_results.csv 에서 off_topic=Y 응답의 (prompt_id, run_number) 집합 반환.
    카드의 effective_denom 과 동일 기준으로 랭킹 분모를 산정하기 위함.
    """
    path = parsed_path or os.path.join(brand_dir, "results", "parsed_results.csv")
    if not os.path.exists(path):
        return set()
    out: Set[Tuple[str, str, int]] = set()
    with open(path, "r", encoding="utf-8-sig") as f:
        for row in csv.DictReader(f):
            flag = (row.get("off_topic") or "").strip().upper()
            if flag in ("Y", "YES", "TRUE", "1"):
                try:
                    run = int(float((row.get("run_number") or "0").strip()))
                except ValueError:
                    run = 0
                engine = (row.get("engine") or "").strip().lower()
                prompt_id = row.get("prompt_id", "").strip()
                out.add((engine, prompt_id, run))
                if not engine:
                    out.add(("", prompt_id, run))
    return out


def extract_candidates(responses: List[Dict], top_n: int = 80) -> List[str]:
    """응답 본문에서 브랜드 후보를 추출.

    네 가지 패턴을 모두 사용 — bold/heading만으로는 평문 언급을 놓침.
    - bold (**...**)
    - heading (#...)
    - 번호 리스트 항목 (1. ...)
    - 한글/영문 + (영문 표기) 패턴 → 한글 부분만 후보로
    """
    tokens: List[str] = []
    for r in responses:
        text = r.get("response") or ""
        tokens.extend(BOLD_PAT.findall(text))
        tokens.extend(h.strip() for h in HEAD_PAT.findall(text))
        tokens.extend(n.strip() for n in NUMBERED_PAT.findall(text))
        # 한글(영문) → 한글 토큰만 후보로 추가 (영문은 보조 매칭에 활용)
        for ko, _en in PAREN_PAT.findall(text):
            tokens.append(ko.strip())
    counter = Counter(t.strip() for t in tokens if t.strip())
    return [t for t, _ in counter.most_common(top_n)]


def call_claude_filter(client: Anthropic, category: str, candidates: List[str]) -> List[Dict]:
    cand_lines = "\n".join(f"- {c}" for c in candidates)
    prompt = EXTRACTION_PROMPT.format(category=category, candidates=cand_lines)
    resp = client.messages.create(
        model=RANKING_CLAUDE_MODEL,
        max_tokens=3000,
        messages=[{"role": "user", "content": prompt}],
    )
    text = next((b.text for b in resp.content if b.type == "text"), "").strip()
    m = re.search(r"\[[\s\S]*\]", text)
    if not m:
        print("경고: Claude 응답에서 JSON 배열을 찾지 못함")
        print("원본:", text[:500])
        return []
    try:
        parsed = json.loads(m.group(0))
    except json.JSONDecodeError as e:
        print(f"JSON 파싱 실패: {e}")
        return []
    out = []
    for item in parsed:
        canon = (item.get("canonical") or "").strip()
        aliases = [a.strip() for a in (item.get("aliases") or []) if a and a.strip()]
        if not canon:
            continue
        if canon not in aliases:
            aliases.insert(0, canon)
        out.append({"canonical": canon, "aliases": aliases})
    return out


def file_sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_legacy_cache(path: str) -> Dict:
    if not os.path.exists(path):
        return {"schema_version": LEGACY_CACHE_VERSION, "entries": {}}
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"legacy Claude cache를 읽을 수 없습니다: {path}: {exc}") from exc
    if data.get("schema_version") != LEGACY_CACHE_VERSION or not isinstance(data.get("entries"), dict):
        raise RuntimeError(f"지원하지 않는 legacy Claude cache 형식입니다: {path}")
    return data


def write_json_atomic(path: str, data: Dict) -> None:
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    temp_path = f"{path}.tmp.{os.getpid()}"
    with open(temp_path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp_path, path)


def cached_claude_filter(
    client: Anthropic | None,
    category: str,
    product_category: str,
    candidates: List[str],
    cache_path: str,
) -> List[Dict]:
    key_payload = {
        "schema_version": LEGACY_CACHE_VERSION,
        "model": RANKING_CLAUDE_MODEL,
        "category": category,
        "product_category": product_category,
        "candidates": candidates,
    }
    cache_key = hashlib.sha256(
        json.dumps(key_payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    cache = load_legacy_cache(cache_path)
    cached = cache["entries"].get(cache_key)
    if isinstance(cached, dict) and isinstance(cached.get("brands"), list):
        print(f"  [{category}] legacy Claude cache hit")
        return cached["brands"]

    if client is None:
        raise RuntimeError(
            f"legacy Claude cache miss({category})이고 ANTHROPIC_API_KEY가 없습니다: {cache_path}"
        )
    extracted = call_claude_filter(client, product_category, candidates) if candidates else []
    cache["entries"][cache_key] = {"input": key_payload, "brands": extracted}
    write_json_atomic(cache_path, cache)
    return extracted


def _low(s: str) -> str:
    return (s or "").lower()


def _norm(s: str) -> str:
    return re.sub(r"[\s\-_·.,/()[\]'\"“”‘’]+", "", (s or "").lower())


def clean_brand_name(value: str) -> str:
    value = re.sub(r"^\s*\d+\s*[\.)]\s*", "", value or "").strip()
    value = value.strip(" -*•·:'\"“”‘’「」『』")
    return re.sub(r"\s+", " ", value).strip()


def split_brand_list(value: str) -> List[str]:
    out: List[str] = []
    seen = set()
    for item in (value or "").split(";"):
        name = clean_brand_name(item)
        key = _norm(name)
        if not name or not key or key in seen:
            continue
        seen.add(key)
        out.append(name)
    return out


def is_non_brand_name(name: str, brand: Dict | None = None) -> bool:
    key = _norm(name)
    if not key:
        return True
    if key in {_norm(x) for x in NON_BRAND_NAMES}:
        return True
    if len(name) <= 1:
        return True
    if re.search(r"(certified|certification|verified|friendly|fragrance|sensitive|skin|spf|pa\+|returns|store)$", name, re.I):
        return True
    if re.fullmatch(r"[\d\s%$.,~+\-]+", name):
        return True
    return not is_plausible_brand_name(name, brand)


def collect_parsed_brand_entries(rows: List[Dict], brand: Dict) -> List[Dict]:
    entries: Dict[str, Dict] = {}
    for row in rows:
        for original in split_brand_list(row.get("all_mentioned_brands") or ""):
            canonicalized = canonicalize_brand_list([original], brand)
            if not canonicalized:
                continue
            name = canonicalized[0]
            if is_non_brand_name(name, brand):
                continue
            key = _norm(name)
            existing = entries.get(key)
            if existing:
                if original not in existing["aliases"]:
                    existing["aliases"].append(original)
                if name not in existing["aliases"]:
                    existing["aliases"].append(name)
            else:
                aliases = list(dict.fromkeys([name, original]))
                entries[key] = {"canonical": name, "aliases": aliases}
    return list(entries.values())


# 질문에 자사명이 이미 포함되는 카테고리 — 자사명 되풀이는 echo 이므로 카운트 제외 대상.
_SELF_NAMED_CATEGORIES = ("BRAND_ONLY", "H2H")


def _is_echoed_entry(entry: Dict, target_low: str, category_code: str) -> bool:
    """이 응답의 질문에 이미 등장한 브랜드명(echo) 여부 — **대칭** 억제.

    src/research/analysis/state_flags.py:echo_suppressed_share 의 현행 로직을
    그대로 미러링 (2026-08-14 편향 수정): 질문에 이미 있던 이름의 되풀이는
    자사(is_ours)든 경쟁사(target_competitor)든 동일하게 집계에서 제외한다.
    구 버전은 경쟁사 에코만 제외해 H2H/BRAND_ONLY 류 카테고리에서 자사
    점유율이 상향 편향됐다 (특허 청구항 8 의 대칭 억제 위반).

    - target_competitor 가 명시된 응답(COMP_ONLY/H2H): 그 경쟁사 echo 제외
    - 질문에 자사명이 포함되는 카테고리(BRAND_ONLY/H2H): 자사 echo 도 제외
    """
    if target_low and any(_low(a) == target_low for a in entry["aliases"]):
        return True
    if entry.get("is_ours") and category_code in _SELF_NAMED_CATEGORIES:
        return True
    return False


def count_brand_hits(
    responses: List[Dict],
    brand_entries: List[Dict],
) -> Dict[str, int]:
    """응답 본문에서 브랜드 언급 카운트.

    보정 — 질문 자체에 들어 있던 이름이 답변에 그대로 메아리치는 건
    "AI가 추천한" 신호가 아니라 단순 echo 이므로 카운트에서 제외.
    억제는 대칭: 자사·경쟁사 구분 없음 (_is_echoed_entry 참고).
    """
    counts: Dict[str, int] = {e["canonical"]: 0 for e in brand_entries}
    for r in responses:
        text_low = _low(r.get("response"))
        if not text_low:
            continue
        target = _low(r.get("target_competitor"))
        category = (r.get("category_code") or "").strip().upper()
        for e in brand_entries:
            # 질문에 이미 있던 이름(자사 포함) → 카운트 스킵 (대칭 에코 억제)
            if _is_echoed_entry(e, target, category):
                continue
            if any(_low(a) in text_low for a in e["aliases"]):
                counts[e["canonical"]] += 1
    return counts


def count_brand_hits_from_mentions(
    rows: List[Dict],
    brand_entries: List[Dict],
    brand: Dict,
) -> Dict[str, int]:
    """parsed all_mentioned_brands 기반 카운트 — 대칭 에코 억제 적용.

    count_brand_hits 와 동일 원칙 (src/research/analysis/state_flags.py:
    echo_suppressed_share 미러): 질문에 이미 등장한 이름(target_competitor,
    그리고 BRAND_ONLY/H2H 의 자사명)의 되풀이는 자사·경쟁사 구분 없이 제외.
    """
    counts: Dict[str, int] = {e["canonical"]: 0 for e in brand_entries}
    entry_norms = {
        e["canonical"]: {_norm(e["canonical"]), *(_norm(a) for a in e["aliases"] if a)}
        for e in brand_entries
    }
    for row in rows:
        names = [
            name for name in canonicalize_brand_list(split_brand_list(row.get("all_mentioned_brands") or ""), brand)
            if not is_non_brand_name(name, brand)
        ]
        if not names:
            continue
        mentioned = {_norm(name) for name in names}
        target = _norm(row.get("target_competitor") or "")
        category = (row.get("category_code") or "").strip().upper()
        for entry in brand_entries:
            norms = entry_norms[entry["canonical"]]
            # 대칭 에코 억제: 경쟁사(target) echo + 자사(BRAND_ONLY/H2H) echo 모두 스킵
            if target and target in norms:
                continue
            if entry.get("is_ours") and category in _SELF_NAMED_CATEGORIES:
                continue
            if mentioned & norms:
                counts[entry["canonical"]] += 1
    return counts


def strict_our_aliases(brand: Dict) -> List[str]:
    name = (brand.get("brand_name") or "").strip()
    raw = list(brand.get("brand_keywords") or [])
    if brand.get("brand_name"):
        raw.insert(0, brand["brand_name"])
    if brand.get("brand_name_en"):
        raw.insert(1, brand["brand_name_en"])
    out = []
    seen = set()
    for v in raw:
        v = (v or "").strip()
        if not v or v.lower() in seen:
            continue
        seen.add(v.lower())
        out.append(v)
    return out


def build_brand_entries(brand: Dict, claude_extracted: List[Dict]) -> List[Dict]:
    """우리 브랜드 + 경쟁사 + Claude 추출 브랜드를 통합."""
    our_canonical = brand.get("brand_name", "")
    our_aliases = strict_our_aliases(brand)

    entries: List[Dict] = []
    entries.append({
        "canonical": our_canonical,
        "aliases": our_aliases,
        "is_ours": True,
        "is_known_competitor": False,
    })

    known_competitor_canonicals: Set[str] = set()
    for comp in brand.get("competitors") or []:
        cname = (comp.get("name") or "").strip()
        if not cname:
            continue
        aliases = [cname] + [k for k in (comp.get("keywords") or []) if k]
        aliases = list(dict.fromkeys(a.strip() for a in aliases if a and a.strip()))
        entries.append({
            "canonical": cname,
            "aliases": aliases,
            "is_ours": False,
            "is_known_competitor": True,
        })
        known_competitor_canonicals.add(_low(cname))

    # Claude 추출 브랜드 병합: 우리 + 경쟁사 canonical과 겹치면 alias만 보강하고 스킵
    lookup = {_low(e["canonical"]): e for e in entries}
    for extra in claude_extracted:
        canon = extra["canonical"]
        if not is_plausible_brand_name(canon, brand):
            continue
        low = _low(canon)
        if low in lookup:
            # 기존 엔트리에 alias 추가
            existing = lookup[low]
            for a in extra["aliases"]:
                if a not in existing["aliases"]:
                    existing["aliases"].append(a)
            continue
        # 우리 / 경쟁사 alias와 겹치면 해당 엔트리로 병합 (canonical 다를 때도)
        matched = None
        extra_alias_norms = {_low(a) for a in extra["aliases"] if a}
        extra_alias_norms.add(low)
        for e in entries:
            existing_norms = {_low(a) for a in e["aliases"] if a}
            existing_norms.add(_low(e["canonical"]))
            if extra_alias_norms & existing_norms:
                matched = e
                break
        if matched:
            for a in extra["aliases"]:
                if a not in matched["aliases"]:
                    matched["aliases"].append(a)
            continue
        entries.append({
            "canonical": canon,
            "aliases": extra["aliases"],
            "is_ours": False,
            "is_known_competitor": False,
        })
    return entries


DEFAULT_CATEGORIES = ["NEUTRAL", "COMP_ONLY"]


def write_category_ranking(
    brand: Dict,
    brand_dir: str,
    category: str,
    cat_responses: List[Dict],
    entries: List[Dict],
    output_dir: str = "",
    use_structured_mentions: bool = True,
) -> str:
    """카테고리별로 마스터 entries를 기준으로 카운트 후 JSON 저장."""
    out_dir = output_dir or os.path.join(brand_dir, "results", "dashboard")
    out_path = os.path.join(out_dir, f"{category.lower()}_brand_ranking.json")

    if not cat_responses:
        # A small, stratified audit can legitimately omit one of the ranking
        # categories from the primary engine. Persist an explicit empty result
        # rather than silently omitting the artifact: downstream dashboard and
        # publish code can distinguish no sample (total_runs=0) from a 0% rank.
        out = {
            "brand_name": brand.get("brand_name", ""),
            "total_runs": 0,
            "raw_total_runs": 0,
            "off_topic_excluded": 0,
            "distinct_prompts": 0,
            "our_brand_rank": None,
            "our_brand_share": 0.0,
            "our_brand_hit_count": 0,
            "total_brands_detected": 0,
            "rows": [],
            "measurement_status": "not_sampled",
            "measurement_reason": "selected primary run has no responses for category",
        }
        write_json_atomic(out_path, out)
        print(f"  [{category}] 응답 없음 — not_sampled ranking 저장: {out_path}")
        return out_path

    raw_total = len(cat_responses)
    effective_responses = [r for r in cat_responses if not r.get("_off_topic")]
    off_topic_count = raw_total - len(effective_responses)
    total_runs = len(effective_responses)
    distinct_prompts = len({r["prompt_id"] for r in effective_responses})

    if use_structured_mentions:
        counts = count_brand_hits_from_mentions(effective_responses, entries, brand)
    else:
        counts = count_brand_hits(effective_responses, entries)

    rows: List[Dict] = []
    for e in entries:
        hit = counts[e["canonical"]]
        rows.append({
            "brand": e["canonical"],
            "hit_count": hit,
            "share": round(hit / total_runs * 100, 2) if total_runs else 0.0,
            "aliases": e["aliases"],
            "is_ours": bool(e.get("is_ours")),
            "is_known_competitor": bool(e.get("is_known_competitor")),
        })

    visible = [r for r in rows if r["hit_count"] > 0 or r["is_ours"]]
    visible.sort(key=lambda r: (-r["hit_count"], r["brand"]))

    rank = 0
    last_hit = None
    for i, r in enumerate(visible):
        if r["hit_count"] != last_hit:
            rank = i + 1
            last_hit = r["hit_count"]
        r["rank"] = rank

    our_row = next((r for r in visible if r["is_ours"]), None)
    our_rank = our_row["rank"] if our_row else None
    our_share = our_row["share"] if our_row else 0.0

    out = {
        "brand_name": brand.get("brand_name", ""),
        "total_runs": total_runs,
        "raw_total_runs": raw_total,
        "off_topic_excluded": off_topic_count,
        "distinct_prompts": distinct_prompts,
        "our_brand_rank": our_rank,
        "our_brand_share": our_share,
        "our_brand_hit_count": our_row["hit_count"] if our_row else 0,
        "total_brands_detected": len(visible),
        "rows": visible,
    }

    write_json_atomic(out_path, out)

    print(f"\n  === [{category}] 결과 ({brand['brand_name']}) ===")
    print(f"  {distinct_prompts} prompts × runs = {total_runs}건")
    print(f"  우리 브랜드 등장 {our_row['hit_count'] if our_row else 0}/{total_runs}건, share {our_share}%, 순위 {our_rank or '순외'}")
    print(f"  상위 10개:")
    for r in visible[:10]:
        mark = "◉ 우리" if r["is_ours"] else ("▲ 경쟁사" if r["is_known_competitor"] else "  기타")
        print(f"    {r['rank']:>3}. {r['brand']:25} {r['hit_count']:>3}건 ({r['share']:>5.2f}%) {mark}")
    print(f"  saved: {out_path}")
    return out_path


def update_dashboard_manifest(parsed_path: str, output_dir: str, ranking_paths: List[str]) -> None:
    manifest_path = os.path.join(output_dir, DASHBOARD_MANIFEST_NAME)
    if not os.path.exists(manifest_path):
        print(f"  경고: {manifest_path} 없음 — 05를 먼저 실행해야 publish 검증이 가능합니다.")
        return
    with open(manifest_path, "r", encoding="utf-8") as f:
        manifest = json.load(f)
    source_hash = ((manifest.get("source") or {}).get("sha256") or "").strip()
    actual_source_hash = file_sha256(parsed_path)
    if source_hash != actual_source_hash:
        raise RuntimeError(
            f"dashboard manifest 입력과 06 입력이 다릅니다: {manifest_path}. "
            "같은 --parsed 값으로 05와 06을 다시 실행하세요."
        )

    rankings = {os.path.basename(path): path for path in ranking_paths if path}
    artifacts = [
        item for item in (manifest.get("artifacts") or [])
        if isinstance(item, dict) and item.get("path") not in rankings
    ]
    for name, path in sorted(rankings.items()):
        artifacts.append({
            "path": name,
            "sha256": file_sha256(path),
            "bytes": os.path.getsize(path),
            "owner": "06_brand_ranking",
        })
    manifest["artifacts"] = artifacts
    write_json_atomic(manifest_path, manifest)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--brand", required=True)
    ap.add_argument("--raw", help="커스텀 input raw responses json 파일 경로")
    ap.add_argument("--parsed", help="커스텀 input parsed results csv 파일 경로")
    ap.add_argument("--output-dir", help="커스텀 output dashboard 디렉토리 경로")
    ap.add_argument("--top-candidates", type=int, default=120)
    ap.add_argument(
        "--legacy-claude-fallback",
        action="store_true",
        help="all_mentioned_brands 컬럼이 없는 legacy CSV에만 Claude 후보 정제를 명시적으로 허용",
    )
    ap.add_argument(
        "--legacy-cache",
        help="legacy Claude 결과 cache JSON 경로 (기본: results/brand_ranking_legacy_cache.json)",
    )
    ap.add_argument(
        "--categories",
        nargs="+",
        default=DEFAULT_CATEGORIES,
        help=f"마스터 추출에 합칠 카테고리 (기본 {DEFAULT_CATEGORIES}). 같은 리스트가 출력 카테고리이기도 함.",
    )
    args = ap.parse_args()

    brand = load_brand_config(args.brand)
    brand_dir = os.path.dirname(args.brand)

    print(f"[{brand['brand_name']}] 브랜드 랭킹 집계 시작 — 카테고리: {args.categories}")

    parsed_path = args.parsed or os.path.join(brand_dir, "results", "parsed_results.csv")
    parsed_fields, parsed_rows = load_parsed_rows(brand_dir, parsed_path=parsed_path)
    parsed_has_mentions_schema = has_structured_mentions_schema(parsed_fields)
    if not parsed_has_mentions_schema and not args.legacy_claude_fallback:
        raise SystemExit(
            "all_mentioned_brands 컬럼이 없는 legacy CSV입니다. 자동 API 호출은 비활성화되어 있습니다. "
            "04로 다시 파싱하거나, 비용을 확인한 뒤 --legacy-claude-fallback을 명시하세요."
        )

    by_category: Dict[str, List[Dict]] = {c: [] for c in args.categories}
    if parsed_has_mentions_schema:
        print("  all_mentioned_brands schema 기반 랭킹 모드 (빈 값도 구조화 결과로 처리, Claude 호출 없음)")
        for r in parsed_rows:
            c = r.get("category_code")
            if c in by_category:
                r["_off_topic"] = (r.get("off_topic") or "").strip().upper() in ("Y", "YES", "TRUE", "1")
                by_category[c].append(r)
    else:
        responses = load_raw_responses(brand_dir, raw_path=args.raw or "")
        off_topic_keys = load_off_topic_keys(brand_dir, parsed_path=args.parsed or "")
        if off_topic_keys:
            print(f"  off_topic 제외 대상 {len(off_topic_keys)}건 (parsed_results.csv 기준)")
        for r in responses:
            try:
                run = int(float(r.get("run_number") or 0))
            except ValueError:
                run = 0
            engine = (r.get("engine") or "").strip().lower()
            prompt_id = r.get("prompt_id", "")
            r["_off_topic"] = (engine, prompt_id, run) in off_topic_keys or ("", prompt_id, run) in off_topic_keys
        for r in responses:
            c = r.get("category_code")
            if c in by_category:
                by_category[c].append(r)

    nonempty = [c for c in args.categories if by_category[c]]
    if not nonempty:
        print("  대상 카테고리 응답 없음 — not_sampled ranking artifact 생성")

    union: List[Dict] = []
    if parsed_has_mentions_schema:
        union = collect_parsed_brand_entries([r for c in nonempty for r in by_category[c]], brand)
        print(f"  parsed all_mentioned_brands 브랜드 후보: {len(union)}개")
    else:
        client = Anthropic(api_key=ANTHROPIC_API_KEY) if ANTHROPIC_API_KEY else None
        product_category = brand.get("product_category", "구매 카테고리")
        cache_path = args.legacy_cache or os.path.join(
            brand_dir, "results", "brand_ranking_legacy_cache.json"
        )

        # ── 1. 카테고리별 후보 추출 + Claude 정제 → 결과를 union ──
        # 통합 풀로 한 번에 추출하면 다수파 카테고리에 가려져 소수 카테고리 특화
        # 브랜드(예: COMP_ONLY 전용 경쟁사)가 누락됨. 따라서 카테고리별로 호출 후 union.
        for category in nonempty:
            cat_responses = by_category[category]
            candidates = extract_candidates(cat_responses, top_n=args.top_candidates)
            print(f"  [{category}] 후보 {len(candidates)}개 → legacy cache/Claude 확인")
            extracted = cached_claude_filter(
                client,
                category,
                product_category,
                candidates,
                cache_path,
            )
            print(f"  [{category}] Claude 정제 후 브랜드: {len(extracted)}개")
            for ex in extracted:
                ex_norms = {_norm(a) for a in ex["aliases"] if _norm(a)}
                ex_norms.add(_norm(ex["canonical"]))
                # 기존 union에서 alias가 겹치는 엔트리 찾기 (오랄비 vs 오랄-비 병합)
                matched = None
                for u in union:
                    u_norms = {_norm(a) for a in u["aliases"] if _norm(a)}
                    u_norms.add(_norm(u["canonical"]))
                    if ex_norms & u_norms:
                        matched = u
                        break
                if matched:
                    for a in ex["aliases"]:
                        if a not in matched["aliases"]:
                            matched["aliases"].append(a)
                else:
                    union.append({
                        "canonical": ex["canonical"],
                        "aliases": list(ex["aliases"]),
                    })

    print(f"  union 마스터 리스트: {len(union)}개")

    # ── 2. 마스터 entries (우리 + 경쟁사 + union 추출) ──
    entries = build_brand_entries(brand, union)

    # ── 3. 카테고리별 카운트·랭킹·JSON 저장 (같은 마스터 entries 사용) ──
    ranking_paths = []
    for category in args.categories:
        ranking_path = write_category_ranking(
            brand=brand,
            brand_dir=brand_dir,
            category=category,
            cat_responses=by_category[category],
            entries=entries,
            output_dir=args.output_dir or "",
            use_structured_mentions=parsed_has_mentions_schema,
        )
        if ranking_path:
            ranking_paths.append(ranking_path)

    output_dir = args.output_dir or os.path.join(brand_dir, "results", "dashboard")
    update_dashboard_manifest(parsed_path, output_dir, ranking_paths)


if __name__ == "__main__":
    main()
