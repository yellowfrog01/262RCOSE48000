"""브랜드 키워드 → 네이버 검색광고 키워드도구 → 절대 검색량 + 추세 (opt-in).

산출물 2개:
  brands/<slug>/keyword_volumes.json        — 키워드별 **월간 절대 검색수**(PC+모바일)
  brands/<slug>/trend_signals.json          — 추세(모멘텀). 02 가 이미 읽는 스키마 그대로.
  brands/<slug>/keyword_volume_history.json — 스냅샷 이력(추세의 원천). 실행마다 append.

왜 데이터랩이 아니라 검색광고인가:
  네이버 데이터랩 검색어트렌드 API 는 **신규 등록이 막혀 있다** (2026-08-19 확인:
  개발자센터에서 추가 후 저장 시 "신규로 등록할 수 없는 API가 선택되었습니다").
  대안으로 잡은 검색광고 키워드도구는 오히려 더 강하다:

    데이터랩          요청 내 상대비율(max=100) — 키워드 간 레벨 비교 불가
    검색광고 키워드도구  월간 **절대** 검색수(PC/모바일 분리) — 그대로 비교 가능

  단, 검색광고는 **시계열을 주지 않는다**(현재 월 기준 1점). 그래서 추세는 남의
  정규화에 기대지 않고 **우리가 스냅샷을 쌓아** 만든다. 회전 패널이 이미 주기적으로
  도는 구조라 이 방식이 운영과도 맞는다.

덤: hintKeywords 5개를 넣으면 연관 키워드를 수백 개 돌려준다 → 볼륨 조회기가 아니라
키워드 **발굴기**로도 쓸 수 있다(--include-related, 기본 켜짐).

⚠️ 알아야 할 함정
  1. 저볼륨 키워드의 검색수는 숫자가 아니라 문자열 `"< 10"` 으로 온다(좌측 절단).
     점추정 5 로 채우되 `censored: true` 를 남긴다 — 5 를 실측처럼 쓰면 안 된다.
  2. hintKeywords 는 요청당 최대 5개. 공백은 네이버가 제거하므로 우리도 제거해 보낸다
     (응답의 relKeyword 도 공백이 없다).
  3. 인증은 API키·비밀키·**고객ID** 3종 + HMAC-SHA256 서명. 하나라도 빠지면 401.

    python3 pipeline/tools/mine_keyword_volume_to_brand.py brands/<slug> [--yes]
    python3 pipeline/tools/mine_keyword_volume_to_brand.py --check     # 인증만 확인
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import sys
import time
from datetime import date, datetime
from pathlib import Path
from typing import Optional

_ROOT = Path(__file__).resolve().parents[2]  # aao-gn/
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

_BASE = "https://api.searchad.naver.com"
_PATH = "/keywordstool"
_MAX_HINTS = 5            # 검색광고 규격: hintKeywords 최대 5
_CENSORED_POINT = 5       # "< 10" 의 점추정(보수적). censored 플래그와 함께 쓸 것.


def _load_env() -> None:
    envp = _ROOT / "pipeline" / ".env"
    if not envp.exists():
        return
    for line in envp.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, _, v = line.partition("=")
            os.environ.setdefault(k.strip(), v.strip())


_load_env()

# 키워드 후보 수집은 데이터랩 도구와 완전히 동일한 규칙을 쓴다(중복 정의 금지).
_trend_mod = None


def _trend_tools():
    """mine_trends_to_brand 의 후보 수집·모멘텀 분류를 재사용(숫자 프리픽스 없는 모듈)."""
    global _trend_mod
    if _trend_mod is None:
        import importlib.util
        p = Path(__file__).with_name("mine_trends_to_brand.py")
        spec = importlib.util.spec_from_file_location("_mine_trends", p)
        _trend_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(_trend_mod)
    return _trend_mod


def _sign(secret: str, ts: str, method: str, path: str) -> str:
    msg = f"{ts}.{method}.{path}"
    return base64.b64encode(
        hmac.new(secret.encode("utf-8"), msg.encode("utf-8"), hashlib.sha256).digest()
    ).decode()


def _headers() -> Optional[dict]:
    key = os.environ.get("NAVER_SEARCHAD_API_KEY")
    sec = os.environ.get("NAVER_SEARCHAD_SECRET_KEY")
    cid = os.environ.get("NAVER_SEARCHAD_CUSTOMER_ID")
    if not (key and sec and cid):
        return None
    ts = str(int(time.time() * 1000))
    return {"X-Timestamp": ts, "X-API-KEY": key, "X-Customer": cid,
            "X-Signature": _sign(sec, ts, "GET", _PATH)}


def parse_count(v) -> tuple[int, bool]:
    """검색수 파싱 → (값, 절단여부). `"< 10"` 은 좌측 절단이라 점추정 5 를 쓴다."""
    s = str(v).strip()
    if s.startswith("<"):
        return _CENSORED_POINT, True
    try:
        return max(0, int(float(s.replace(",", "")))), False
    except (TypeError, ValueError):
        return 0, False


def fetch_volumes(hints: list[str], include_related: bool = True,
                  sleep_s: float = 0.35) -> list[dict]:
    """힌트 키워드(5개씩) → 키워드별 월간 검색수. 실패 청크는 건너뛴다(비파괴)."""
    import requests

    out: dict[str, dict] = {}
    hint_set = {h.replace(" ", "") for h in hints}
    chunks = [hints[i:i + _MAX_HINTS] for i in range(0, len(hints), _MAX_HINTS)]
    for idx, chunk in enumerate(chunks):
        hdr = _headers()
        if hdr is None:
            print("  ⚠️ 검색광고 자격증명 없음 (NAVER_SEARCHAD_*)")
            return []
        try:
            r = requests.get(
                _BASE + _PATH, headers=hdr, timeout=25,
                params={"hintKeywords": ",".join(k.replace(" ", "") for k in chunk),
                        "showDetail": "1"},
            )
        except Exception as e:
            print(f"  ⚠️ 요청 실패({idx + 1}/{len(chunks)}): {str(e)[:70]}")
            continue
        if r.status_code != 200:
            print(f"  ⚠️ HTTP {r.status_code}: {r.text[:140]}")
            if r.status_code in (401, 403):
                return []          # 자격증명 문제면 더 두들겨봐야 소용없다
            continue
        for it in r.json().get("keywordList", []) or []:
            kw = str(it.get("relKeyword") or "").strip()
            if not kw:
                continue
            pc, pc_c = parse_count(it.get("monthlyPcQcCnt"))
            mo, mo_c = parse_count(it.get("monthlyMobileQcCnt"))
            is_hint = kw in hint_set
            if not (include_related or is_hint):
                continue
            prev = out.get(kw)
            if prev and prev["total"] >= pc + mo:
                continue
            out[kw] = {
                "keyword": kw,
                "pc": pc, "mobile": mo, "total": pc + mo,
                "censored": pc_c or mo_c,
                "competition": str(it.get("compIdx") or ""),
                "is_seed": is_hint,
            }
        time.sleep(sleep_s)
    return sorted(out.values(), key=lambda d: -d["total"])


def update_history(bdir: Path, volumes: list[dict], asof: date) -> list[dict]:
    """스냅샷 이력에 이번 회차를 append 하고 전체 이력을 돌려준다.

    같은 날짜가 이미 있으면 덮어쓴다(하루 두 번 돌려도 이력이 부풀지 않게)."""
    p = bdir / "keyword_volume_history.json"
    hist = []
    if p.exists():
        try:
            hist = json.loads(p.read_text(encoding="utf-8")).get("snapshots", []) or []
        except Exception:
            hist = []
    stamp = asof.isoformat()
    hist = [h for h in hist if h.get("date") != stamp]
    hist.append({"date": stamp, "volumes": {v["keyword"]: v["total"] for v in volumes}})
    hist.sort(key=lambda h: h["date"])
    p.write_text(json.dumps({"snapshots": hist}, ensure_ascii=False, indent=1), encoding="utf-8")
    return hist


def momentum_from_history(hist: list[dict], asof: date, min_gap_days: int = 21,
                          min_volume: int = 30) -> list[dict]:
    """스냅샷 이력 → 모멘텀. 기준점은 asof 로부터 min_gap_days 이상 떨어진 **가장 최근** 스냅샷.

    · 기준 스냅샷이 없으면 [](첫 실행 → 추세 없음, 비파괴).
    · 기준 볼륨이 min_volume 미만이면 제외 — 20→60 같은 저볼륨 3배는 노이즈다.
    """
    t = _trend_tools()
    if len(hist) < 2:
        return []
    cur = hist[-1]
    base = None
    for h in reversed(hist[:-1]):
        try:
            d = datetime.strptime(h["date"], "%Y-%m-%d").date()
        except Exception:
            continue
        if (asof - d).days >= max(1, int(min_gap_days)):
            base = h
            break
    if base is None:
        return []
    gap = (asof - datetime.strptime(base["date"], "%Y-%m-%d").date()).days
    out = []
    for kw, now in (cur.get("volumes") or {}).items():
        then = (base.get("volumes") or {}).get(kw)
        if then is None or then < min_volume or now is None:
            continue
        m = round(float(now) / float(then), 4)
        out.append({
            "keyword": kw,
            "momentum": m,
            "direction": t.classify(m),
            "recent_mean": float(now),
            "baseline_mean": float(then),
            "gap_days": gap,
            "n_periods": len(hist),
        })
    out.sort(key=lambda d: -d["momentum"])
    return out


def check_auth() -> int:
    """검색광고 자격증명이 실제로 통하는지 1회 호출로 판정(무료)."""
    hdr = _headers()
    if hdr is None:
        print("✗ NAVER_SEARCHAD_API_KEY / SECRET_KEY / CUSTOMER_ID 중 누락 (pipeline/.env)")
        return 1
    import requests
    try:
        r = requests.get(_BASE + _PATH, headers=hdr, timeout=20,
                         params={"hintKeywords": "테스트", "showDetail": "1"})
    except Exception as e:
        print(f"✗ 호출 실패: {str(e)[:100]}")
        return 1
    if r.status_code == 200:
        n = len(r.json().get("keywordList", []) or [])
        print(f"✓ 검색광고 키워드도구 사용 가능 (customer {os.environ.get('NAVER_SEARCHAD_CUSTOMER_ID')}, "
              f"응답 {n}건)")
        return 0
    print(f"✗ HTTP {r.status_code}: {r.text[:200]}")
    print("  · 401 이면 API키/비밀키/고객ID 조합 또는 서명(타임스탬프 ms) 확인")
    print("  · 403 이면 해당 고객ID 에 API 사용 권한이 없음")
    return 2


def main() -> int:
    ap = argparse.ArgumentParser(description="검색광고 키워드도구 → 절대 검색량 + 추세")
    ap.add_argument("brand_dir", nargs="?", help="--check 만 쓸 땐 생략 가능")
    ap.add_argument("--check", action="store_true", help="자격증명만 판정하고 종료")
    ap.add_argument("--category", default=None)
    ap.add_argument("--max-keywords", type=int, default=40, help="힌트로 넣을 키워드 수")
    ap.add_argument("--no-related", action="store_true",
                    help="연관 키워드를 버리고 힌트 키워드만 기록(기본은 연관도 수집)")
    ap.add_argument("--min-gap-days", type=int, default=21,
                    help="추세 기준 스냅샷의 최소 경과일. 기본 21")
    ap.add_argument("--yes", action="store_true", help="파일 기록. 없으면 조회만.")
    a = ap.parse_args()

    if a.check:
        return check_auth()
    if not a.brand_dir:
        ap.error("brand_dir 가 필요하다 (또는 --check).")

    bdir = Path(a.brand_dir)
    cfg_path = bdir / "brand_config.json"
    if not cfg_path.exists():
        print(f"✗ brand_config.json 없음: {cfg_path}")
        return 1
    t = _trend_tools()
    cfg = t._load_brand_cfg(cfg_path)  # 정본 로더(읽기 전용) — mine_trends_to_brand 와 공유
    category = a.category or cfg.get("product_category") or cfg.get("category") or cfg.get("brand_name")

    hints = t.collect_candidates(bdir, category, a.max_keywords, cfg=cfg)
    if not hints:
        print("✗ 키워드 후보 0건 — keywords.json / mined_intents.json 확인")
        return 1

    print(f"[조회] 힌트 {len(hints)}건 → 검색광고 키워드도구 "
          f"({(len(hints) + _MAX_HINTS - 1) // _MAX_HINTS}회 요청)…", flush=True)
    volumes = fetch_volumes(hints, include_related=not a.no_related)
    if not volumes:
        print("✗ 수집 0건 (자격증명 또는 응답 확인) — 파일은 만들지 않는다")
        return 2

    censored = sum(1 for v in volumes if v["censored"])
    seeds = sum(1 for v in volumes if v["is_seed"])
    print(f"[결과] 키워드 {len(volumes)}건 (힌트 매칭 {seeds} · 연관 {len(volumes) - seeds} "
          f"· 저볼륨절단 {censored})")
    for v in volumes[:8]:
        mark = "≈" if v["censored"] else " "
        print(f"  {mark}{v['total']:>7,}회/월  {v['keyword']:<22} (PC {v['pc']:,} · 모바일 {v['mobile']:,}"
              f" · 경쟁 {v['competition']})")

    if not a.yes:
        print(f"\n[dry-run] 기록 안 함. 반영하려면 --yes → {bdir}/keyword_volumes.json")
        return 0

    asof = date.today()
    (bdir / "keyword_volumes.json").write_text(json.dumps({
        "asof": asof.isoformat(),
        "source": "naver_searchad_keywordstool",
        "category": category,
        "caveat": ("monthlyPcQcCnt/monthlyMobileQcCnt 가 '< 10' 인 저볼륨 키워드는 좌측 절단이라 "
                   f"점추정 {_CENSORED_POINT} 로 채우고 censored=true 를 남긴다. 실측처럼 쓰지 말 것."),
        "keywords": volumes,
    }, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"✓ {bdir}/keyword_volumes.json  ({len(volumes)}건, 절대 검색량)")

    hist = update_history(bdir, volumes, asof)
    trends = momentum_from_history(hist, asof, a.min_gap_days)
    if not trends:
        need = a.min_gap_days
        print(f"  ℹ️  추세는 아직 없음 — 스냅샷 {len(hist)}개. {need}일 이상 떨어진 기준 스냅샷이 "
              f"생기면 자동으로 trend_signals.json 이 채워진다(그전까지 02 는 추세 가중 없이 동작).")
        return 0

    (bdir / "trend_signals.json").write_text(json.dumps({
        "asof": asof.isoformat(),
        "source": "naver_searchad_snapshot_diff",
        "window": {"gap_days": trends[0]["gap_days"], "snapshots": len(hist)},
        "params": {"min_gap_days": a.min_gap_days},
        "caveat": ("검색광고는 시계열을 주지 않으므로 추세는 우리 스냅샷 이력의 차이로 만든다. "
                   "따라서 스냅샷 간격이 곧 해상도이고, 첫 회차에는 추세가 없다."),
        "trends": trends,
    }, ensure_ascii=False, indent=1), encoding="utf-8")
    rising = sum(1 for x in trends if x["direction"] == "RISING")
    print(f"✓ {bdir}/trend_signals.json  (추세 {len(trends)}건 · 상승 {rising} · "
          f"기준 {trends[0]['gap_days']}일 전)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
