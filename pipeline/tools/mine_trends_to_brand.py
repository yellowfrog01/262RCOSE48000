"""브랜드 키워드 → 네이버 검색어 추세(모멘텀) → brands/<slug>/trend_signals.json (opt-in).

02_generate_prompts.py 는 이 파일이 있으면 '지금 뜨는 키워드'에 배분 가중을 얹는다
(load_trend_signals → trend_multiplier; 없으면 폴백 → 현 동작 불변).

기존 최신성 축과의 차이 (이걸 헷갈리면 안 됨):
  · social_intents.json (mine_social_to_brand) = **최근 글**을 긁어 온다 → 게시일 신선도.
    "요즘 사람들이 이런 말을 쓴다"는 알지만, 그 말의 수요가 **느는 중인지**는 모른다.
  · trend_signals.json (이 파일)             = **검색 수요의 추세**를 본다 → 모멘텀.
    같은 키워드의 최근 구간 평균 ÷ 직전 기준 구간 평균. 늘고 있으면 >1, 줄면 <1.
  두 축은 곱해져서 '최근에 언급되고 + 수요도 느는' 의도를 위로 올린다.

데이터 소스: 네이버 데이터랩 검색어 트렌드 API (무료, NAVER_CLIENT_ID/SECRET 재사용).
  POST https://openapi.naver.com/v1/datalab/search

⚠️ API 의 성질과 그로부터 오는 한계 (정직 고지 — 리포트에 그대로 옮길 것):
  1. 데이터랩은 **절대 검색량을 주지 않는다.** 요청 안에서 최대치를 100 으로 놓은
     상대 비율(ratio)만 준다. 따라서 서로 다른 요청의 수치는 레벨 비교가 불가능하다.
     → 이 도구는 레벨을 절대 쓰지 않고, **같은 키워드 안에서의 시계열 비율**
     (recent/baseline)만 쓴다. 정규화 상수는 나눗셈에서 소거되므로 모멘텀은 안전하다.
  2. 그래서 기본 동작은 **키워드 1개 = 요청 1건**이다. 여러 키워드를 한 요청에 묶으면
     큰 키워드가 100 을 먹어 작은 키워드가 정수 반올림 바닥에 깔려 모멘텀이 튄다.
     쿼터가 아까우면 --batch 로 5개씩 묶을 수 있다(정밀도와의 교환).
  3. 검색량이 너무 적은 키워드는 전 구간 0 으로 온다 → 모멘텀 계산 불가, dropped 로 뺀다.
  4. PC/모바일·성별·연령 세그먼트는 쓰지 않는다(전체 기준). 세그먼트를 켜면 표본이
     쪼개져 저볼륨 키워드가 더 많이 0 이 된다.

    python3 pipeline/tools/mine_trends_to_brand.py brands/<slug> [--category "..."] \
        [--max-keywords 40] [--recent 4] [--baseline 12] [--weeks 52] [--batch] [--yes]

--yes 없으면 dry-run(API 는 호출해서 결과를 보여주되 파일은 쓰지 않는다. 데이터랩은
무료라 dry-run 도 실측을 보여주는 게 맞다).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from pathlib import Path
from typing import Optional

_ROOT = Path(__file__).resolve().parents[2]  # aao-gn/
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))


def _load_brand_cfg(cfg_path: Path) -> dict:
    """brand_config 정본 로더(pipeline/_brandcfg.load_brand_config) — 읽기 전용.

    Supabase env 가 있으면 DB 정본(product_category·competitors 등)을 병합하고, 없으면 파일 그대로.
    이 도구는 brand_config.json 에 쓰지 않는다(산출은 별도 json) — 병합값이 캐시로 역류할 일 없음.
    """
    pdir = str(_ROOT / "pipeline")
    if pdir not in sys.path:
        sys.path.append(pdir)
    from _brandcfg import load_brand_config

    return load_brand_config(str(cfg_path))

_DATALAB_URL = "https://openapi.naver.com/v1/datalab/search"
_MAX_GROUPS_PER_REQUEST = 5          # 데이터랩 규격: keywordGroups 최대 5
_DATALAB_EPOCH = date(2016, 1, 1)    # 데이터랩 제공 시작일


def _load_env() -> None:
    """pipeline/.env 를 읽어 아직 없는 환경변수만 주입(네이버 키). 외부 의존성 없음."""
    envp = _ROOT / "pipeline" / ".env"
    if not envp.exists():
        return
    for line in envp.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, _, v = line.partition("=")
            os.environ.setdefault(k.strip(), v.strip())


_load_env()

# 검색어로서 의미가 없는 후보를 거른다(데이터랩은 '검색어'를 받는다 — 문장은 0 이 나온다).
_PUNCT = re.compile(r"[^\w가-힣\s]")
_WS = re.compile(r"\s+")


_DOMAINISH = re.compile(r"(https?://|www\.|\.(?:com|net|org|io|ai|kr|co\.kr)\b)", re.I)


def normalize_keyword(raw: str) -> str:
    """후보 문자열 → 검색어. 구두점 제거·공백 정규화. 검색어가 못 되는 입력은 ''.

    도메인/URL 은 통째로 버린다 — 구두점을 지우면 'clinic_gamma.co.kr' 이
    'clinic_gamma co kr' 이 되고 꼬리 변형이 'co kr', 'kr' 같은 쓰레기 힌트를 만든다
    (실측에서 나옴). 그런 힌트는 호출만 축내고 연관 키워드도 엉뚱해진다.
    """
    s = str(raw or "")
    if _DOMAINISH.search(s):
        return ""
    s = _PUNCT.sub(" ", s)
    s = _WS.sub(" ", s).strip()
    return s


def is_searchable(kw: str) -> bool:
    """검색어로 성립하는가 — 1~4 어절, 2~20자. 문장·홍보문구는 전 구간 0 이라 낭비.

    한글이 없는 순수 ASCII 후보는 3자 이상만 — 'kr', 'co' 같은 파편 차단.
    """
    if not (2 <= len(kw) <= 20):
        return False
    words = kw.split()
    if not (1 <= len(words) <= 4):
        return False
    has_hangul = any("가" <= ch <= "힣" for ch in kw)
    if not has_hangul:
        return len(kw.replace(" ", "")) >= 3 and any(ch.isalnum() for ch in kw)
    return True


def tail_variants(kw: str) -> list[str]:
    """긴 문구 → 검색어가 될 만한 꼬리 n-gram. 한국어는 핵심 명사가 뒤에 온다.

    '고밀도 라텍스 매트리스 토퍼' → ['매트리스 토퍼', '토퍼']
    '어린이 성장 면역 전문 한의원 한방 소아 진료' → ['소아 진료', '진료']
    원문이 그대로 검색어로 성립하면 변형은 만들지 않는다(불필요한 호출 방지).
    """
    words = kw.split()
    if len(words) <= 2:
        return []
    return [w for w in (" ".join(words[-2:]), words[-1]) if is_searchable(w)]


def collect_candidates(
    brand_dir: Path, category: Optional[str], limit: int, cfg: Optional[dict] = None
) -> list[str]:
    """키워드 후보 수집 — keywords.json(군집) → mined → social → 브랜드/경쟁사 → 카테고리.

    앞에 오는 소스일수록 '검색어에 가까운' 형태라 우선순위가 높다. 중복은 정규화 후 제거.

    문장형 카테고리 대응(실측에서 드러남): brand_config 의 product_category 는
    '어린이 성장·면역 전문 한의원 (한방 소아 진료)' 처럼 문장에 가까울 때가 많아
    is_searchable 에서 통째로 탈락한다 → 후보 0건. 그래서 긴 문구는 꼬리 n-gram 으로
    줄여 함께 넣는다. 짧고 실제로 검색되는 브랜드·경쟁사 키워드도 힌트로 쓴다
    (검색광고는 힌트 1개에서 연관 키워드를 수백 개 돌려주므로 씨앗의 질이 곧 수확량).

    cfg: 호출자가 이미 정본 로더로 읽은 brand_config. None 이면 여기서 정본 로더로 읽는다
    (읽기 실패 시 브랜드/경쟁사 힌트만 건너뛴다 — 기존 관용 동작 유지).
    """
    out: list[str] = []
    seen: set[str] = set()

    def _push(raw) -> None:
        kw = normalize_keyword(raw)
        if not kw:
            return
        for cand in ([kw] if is_searchable(kw) else []) + tail_variants(kw):
            if cand not in seen:
                seen.add(cand)
                out.append(cand)

    def _read(name: str):
        p = brand_dir / name
        if not p.exists():
            return None
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            return None

    kws = _read("keywords.json")
    if isinstance(kws, dict):
        for arr in kws.values():
            for k in arr if isinstance(arr, list) else []:
                _push(k)

    mined = _read("mined_intents.json")
    if isinstance(mined, dict):
        for it in mined.get("intents", []) or []:
            if isinstance(it, dict):
                for k in (it.get("keywords") or []):
                    _push(k)
                _push(it.get("label"))

    social = _read("social_intents.json")
    if isinstance(social, dict):
        for it in social.get("intents", []) or []:
            if isinstance(it, dict):
                _push(it.get("canonical"))

    # 브랜드·경쟁사 키워드 — 짧고 실제로 검색되는 말이라 연관 키워드 수확이 좋다.
    if cfg is None and (brand_dir / "brand_config.json").exists():
        try:
            cfg = _load_brand_cfg(brand_dir / "brand_config.json")
        except Exception:
            cfg = None
    if isinstance(cfg, dict):
        for k in (cfg.get("brand_keywords") or []):
            _push(k)
        for c in (cfg.get("competitors") or []):
            if isinstance(c, dict):
                for k in (c.get("keywords") or [])[:3]:   # 경쟁사당 상위 3개면 충분
                    _push(k)

    if category:
        _push(category)

    return out[: max(1, int(limit))]


# 권한/쿼터처럼 키워드를 바꿔도 절대 풀리지 않는 실패는 첫 건에서 멈춘다.
# (안 그러면 N개 키워드마다 401 을 반복하고 타임아웃까지 끌면서 쿼터만 태운다.)
_FATAL = {"reason": None}

_FATAL_HINTS = {
    "024": ("네이버 앱에 **데이터랩(검색어트렌드) API 권한이 없다**. 검색 API 키와 같은 "
            "키를 쓰더라도 데이터랩은 별도 사용 신청이 필요하다.\n"
            "     developers.naver.com → 내 애플리케이션 → 해당 앱 → API 설정 →\n"
            "     '데이터랩 (검색어트렌드)' 체크 후 저장 (즉시 반영, 무료)."),
    "012": "요청 헤더의 Client ID/Secret 이 잘못됐다. pipeline/.env 확인.",
    "429": "일일 쿼터(1,000회) 초과. 내일 재시도하거나 --batch 로 요청 수를 1/5 로 줄일 것.",
}


def _fetch_group(keywords: list[str], start: date, end: date, time_unit: str) -> list[dict]:
    """데이터랩 1회 호출 — 키워드 1개당 그룹 1개. 실패 시 [](비파괴)."""
    if _FATAL["reason"]:
        return []
    cid = os.environ.get("NAVER_CLIENT_ID")
    sec = os.environ.get("NAVER_CLIENT_SECRET")
    if not (cid and sec):
        return []
    import requests

    body = {
        "startDate": start.isoformat(),
        "endDate": end.isoformat(),
        "timeUnit": time_unit,
        "keywordGroups": [{"groupName": k, "keywords": [k]} for k in keywords],
    }
    try:
        r = requests.post(
            _DATALAB_URL,
            headers={"X-Naver-Client-Id": cid, "X-Naver-Client-Secret": sec,
                     "Content-Type": "application/json"},
            data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
            timeout=20,
        )
        if r.status_code == 200:
            return r.json().get("results", []) or []
        code = ""
        try:
            code = str(r.json().get("errorCode") or "")
        except Exception:
            pass
        if r.status_code in (401, 403, 429) or code in _FATAL_HINTS:
            hint = _FATAL_HINTS.get(code) or _FATAL_HINTS.get(str(r.status_code)) or r.text[:160]
            _FATAL["reason"] = f"HTTP {r.status_code} (errorCode {code or '-'}) — {hint}"
        else:
            print(f"  ⚠️ 데이터랩 {r.status_code}: {r.text[:120]}")
        return []
    except Exception as e:
        print(f"  ⚠️ 데이터랩 호출 실패: {str(e)[:80]}")
        return []


def _ols_slope(ys: list[float]) -> float:
    """등간격 시계열의 OLS 기울기(단위: 값/구간). x = 0,1,2,… 로 고정."""
    n = len(ys)
    if n < 3:
        return 0.0
    mx = (n - 1) / 2.0
    my = sum(ys) / n
    sxx = sum((i - mx) ** 2 for i in range(n))
    if sxx <= 0:
        return 0.0
    sxy = sum((i - mx) * (y - my) for i, y in enumerate(ys))
    return sxy / sxx


def momentum_of(series: list[float], recent: int, baseline: int) -> Optional[dict]:
    """시계열 → 모멘텀(최근 구간 평균 ÷ 직전 기준 구간 평균) + 기울기.

    · 정규화 상수는 두 평균의 나눗셈에서 소거된다 → 요청 간 비교 불가 문제를 우회.
    · 기준 구간 평균이 0 이면(=저볼륨) 비율이 발산하므로 계산을 포기한다(None).
    · 기울기는 자기 최대값으로 나눈 무차원 시계열에서 구해 '구간당 % 변화'로 준다.
    """
    if len(series) < recent + max(2, baseline // 2):
        return None
    tail = series[-recent:]
    head = series[-(recent + baseline):-recent]
    if not head or not tail:
        return None
    recent_mean = sum(tail) / len(tail)
    baseline_mean = sum(head) / len(head)
    if baseline_mean <= 0.0:
        return None
    peak = max(series) or 1.0
    slope = _ols_slope([v / peak for v in series[-(recent + baseline):]])
    return {
        "momentum": round(recent_mean / baseline_mean, 4),
        "recent_mean": round(recent_mean, 2),
        "baseline_mean": round(baseline_mean, 2),
        "slope_pct_per_period": round(slope * 100.0, 3),
        "n_periods": len(series),
    }


def classify(momentum: float, rise: float = 1.15, fall: float = 0.87) -> str:
    if momentum >= rise:
        return "RISING"
    if momentum <= fall:
        return "FALLING"
    return "FLAT"


def mine_trends(
    keywords: list[str],
    *,
    weeks: int = 52,
    recent: int = 4,
    baseline: int = 12,
    batch: bool = False,
    asof: Optional[date] = None,
    workers: int = 4,
) -> dict:
    """키워드 목록 → {trends, dropped}. 데이터랩 호출 외 비용 없음(LLM 미사용)."""
    end = asof or date.today()
    start = max(_DATALAB_EPOCH, end - timedelta(weeks=max(recent + baseline + 2, weeks)))
    per = _MAX_GROUPS_PER_REQUEST if batch else 1
    chunks = [keywords[i:i + per] for i in range(0, len(keywords), per)]

    def _run(chunk: list[str]) -> list[dict]:
        res = _fetch_group(chunk, start, end, "week")
        time.sleep(0.1)  # 공식 쿼터(1,000/일) 여유 — 폭주 방지
        return res

    _FATAL["reason"] = None
    results: list[dict] = []
    with ThreadPoolExecutor(max_workers=max(1, workers)) as ex:
        for res in ex.map(_run, chunks):
            results.extend(res)

    trends, dropped = [], []
    for r in results:
        title = str(r.get("title") or "")
        series = [float(d.get("ratio") or 0.0) for d in (r.get("data") or [])]
        if not series or max(series) <= 0.0:
            dropped.append({"keyword": title, "reason": "all_zero_low_volume"})
            continue
        m = momentum_of(series, recent, baseline)
        if m is None:
            dropped.append({"keyword": title, "reason": "insufficient_or_zero_baseline"})
            continue
        m.update({"keyword": title, "direction": classify(m["momentum"])})
        trends.append(m)

    trends.sort(key=lambda d: -d["momentum"])
    return {
        "asof": end.isoformat(),
        "source": "naver_datalab",
        "fatal": _FATAL["reason"],
        "window": {"start": start.isoformat(), "end": end.isoformat(), "time_unit": "week"},
        "params": {"recent_periods": recent, "baseline_periods": baseline,
                   "keywords_per_request": per},
        "caveat": ("데이터랩은 절대 검색량이 아니라 요청 내 상대비율(max=100)만 제공한다. "
                   "이 파일의 momentum 은 같은 키워드 시계열 안의 비(ratio of means)라 "
                   "정규화 상수가 소거돼 안전하지만, recent_mean/baseline_mean 의 절대 "
                   "레벨을 키워드 간에 비교하면 안 된다."),
        "trends": trends,
        "dropped": dropped,
    }


def check_auth() -> int:
    """키가 어떤 네이버 API 를 실제로 쓸 수 있는지 판정한다(각 1회 호출, 무료).

    콘솔의 '사용 현황' 표는 **호출된** API 를 보여줄 뿐 **허용된** API 를 보여주지 않는다
    (401 로 거절된 호출도 그 표에 30ms 짜리 행으로 남는다). 그래서 화면을 믿지 말고
    실제 응답 코드로 판정한다.
    """
    cid = os.environ.get("NAVER_CLIENT_ID") or ""
    sec = os.environ.get("NAVER_CLIENT_SECRET") or ""
    if not (cid and sec):
        print("✗ NAVER_CLIENT_ID/SECRET 없음 (pipeline/.env)")
        return 1
    import requests

    print(f"[키] client_id = {cid}   ← 네이버 콘솔의 애플리케이션 목록에서 이 ID 를 찾을 것")
    print(f"     (secret 은 출력하지 않는다. 길이 {len(sec)})\n")

    hdr = {"X-Naver-Client-Id": cid, "X-Naver-Client-Secret": sec}
    jhdr = dict(hdr, **{"Content-Type": "application/json"})
    probes = [
        ("검색 API (블로그)", "GET", "https://openapi.naver.com/v1/search/blog.json", None),
        ("데이터랩 검색어트렌드", "POST", _DATALAB_URL,
         {"startDate": "2026-06-01", "endDate": "2026-08-01", "timeUnit": "month",
          "keywordGroups": [{"groupName": "테스트", "keywords": ["테스트"]}]}),
        ("데이터랩 쇼핑인사이트", "POST", "https://openapi.naver.com/v1/datalab/shopping/categories",
         {"startDate": "2026-06-01", "endDate": "2026-08-01", "timeUnit": "month",
          "category": [{"name": "패션의류", "param": ["50000000"]}]}),
    ]
    ok_search_trend = False
    for name, method, url, body in probes:
        try:
            if method == "GET":
                r = requests.get(url, params={"query": "테스트", "display": 1}, headers=hdr, timeout=15)
            else:
                r = requests.post(url, headers=jhdr,
                                  data=json.dumps(body, ensure_ascii=False).encode("utf-8"), timeout=15)
            code = ""
            try:
                code = str(r.json().get("errorCode") or "")
            except Exception:
                pass
            mark = "✓ 사용 가능" if r.status_code == 200 else f"✗ {r.status_code} errorCode {code or '-'}"
            print(f"  {name:<22} {mark}")
            if r.status_code != 200 and code:
                hint = _FATAL_HINTS.get(code)
                if hint:
                    print(f"     └ {hint.splitlines()[0]}")
            if name.endswith("검색어트렌드") and r.status_code == 200:
                ok_search_trend = True
        except Exception as e:
            print(f"  {name:<22} ✗ 호출 실패: {str(e)[:60]}")

    if ok_search_trend:
        print("\n✓ 검색어트렌드 사용 가능 — 이제 추세 수집을 돌리면 된다.")
        return 0
    print("\n✗ 검색어트렌드가 막혀 있다. 확인 순서:\n"
          "  1) 위 client_id 가 콘솔에서 데이터랩을 켠 **그 애플리케이션**이 맞는지.\n"
          "     (앱이 여러 개면 .env 의 키가 다른 앱일 수 있다 — 가장 흔한 원인)\n"
          "  2) 맞다면 그 앱의 API 설정에서 '데이터랩 (검색어트렌드)' 체크 여부.\n"
          "     '쇼핑인사이트'와 '검색어트렌드'는 경로가 같은 datalab/** 라도 **별개 항목**이다.\n"
          "  3) 콘솔 '사용 현황'에 datalab 행이 보이는 건 허용의 증거가 아니다 —\n"
          "     401 로 거절된 호출도 그 표에 남는다(응답 30ms 대는 거절 신호).")
    return 2


def main() -> int:
    ap = argparse.ArgumentParser(description="네이버 검색어 추세 마이닝 → trend_signals.json")
    ap.add_argument("brand_dir", nargs="?", help="--check 만 쓸 땐 생략 가능")
    ap.add_argument("--check", action="store_true",
                    help="키가 어떤 네이버 API 를 쓸 수 있는지만 판정하고 종료(무료).")
    ap.add_argument("--category", default=None)
    ap.add_argument("--max-keywords", type=int, default=40)
    ap.add_argument("--weeks", type=int, default=52, help="조회 구간(주). 기본 52")
    ap.add_argument("--recent", type=int, default=4, help="최근 구간(주). 기본 4")
    ap.add_argument("--baseline", type=int, default=12, help="기준 구간(주). 기본 12")
    ap.add_argument("--batch", action="store_true",
                    help="5키워드/요청으로 묶어 쿼터 절약(정밀도 손해). 기본은 1키워드/요청.")
    ap.add_argument("--yes", action="store_true", help="파일 기록. 없으면 조회만(무료).")
    a = ap.parse_args()

    if a.check:
        return check_auth()
    if not a.brand_dir:
        ap.error("brand_dir 가 필요하다 (또는 --check 로 권한만 판정).")

    bdir = Path(a.brand_dir)
    cfg_path = bdir / "brand_config.json"
    if not cfg_path.exists():
        print(f"✗ brand_config.json 없음: {cfg_path}")
        return 1
    cfg = _load_brand_cfg(cfg_path)
    category = a.category or cfg.get("product_category") or cfg.get("category") or cfg.get("brand_name")

    if not (os.environ.get("NAVER_CLIENT_ID") and os.environ.get("NAVER_CLIENT_SECRET")):
        print("✗ NAVER_CLIENT_ID/NAVER_CLIENT_SECRET 없음 (pipeline/.env 또는 환경변수).")
        return 1

    keywords = collect_candidates(bdir, category, a.max_keywords, cfg=cfg)
    if not keywords:
        print("✗ 키워드 후보 0건 — keywords.json / mined_intents.json 확인")
        return 1
    print(f"[조회] 키워드 {len(keywords)}건 × 최근 {a.weeks}주 (요청당 "
          f"{_MAX_GROUPS_PER_REQUEST if a.batch else 1}키워드)…", flush=True)

    res = mine_trends(keywords, weeks=a.weeks, recent=a.recent, baseline=a.baseline,
                      batch=a.batch)
    if res.get("fatal"):
        print(f"\n✗ 데이터랩 호출이 권한/쿼터에서 막혔다 — 첫 실패에서 중단했다.\n"
              f"  {res['fatal']}\n"
              f"  ※ 권한을 켜기 전까지 trend_signals.json 은 만들지 않는다. 파일이 없으면\n"
              f"     02_generate_prompts 는 추세 가중 없이 이전과 똑같이 동작한다(비파괴).")
        return 2
    rising = [t for t in res["trends"] if t["direction"] == "RISING"]
    print(f"[결과] 추세 산출 {len(res['trends'])}건 "
          f"(상승 {len(rising)} · 제외 {len(res['dropped'])}건=저볼륨)")
    for t in res["trends"][:8]:
        print(f"  · {t['direction']:<8} ×{t['momentum']:.2f}  {t['keyword']}"
              f"  (기울기 {t['slope_pct_per_period']:+.2f}%/주)")

    if not a.yes:
        print("\n[dry-run] 파일 기록 안 함. 반영하려면 --yes 추가 → "
              f"{bdir / 'trend_signals.json'}")
        return 0

    out = bdir / "trend_signals.json"
    out.write_text(json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"✓ {out}  (02_generate_prompts 가 로드 시 배분 가중에 곱함)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
