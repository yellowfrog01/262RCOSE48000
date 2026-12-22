"""지도 정보 일치 점검 1회 — 기준 로드 → 플랫폼 검색 → 매칭 → 주장 → fact_watch.compare → 산출물.

    python -m map_audit.collect --brand <dir>/brand_config.json [--reference <json>] [--dry-run]

- 산출물: <브랜드 폴더>/map_audit/map_audit_<UTC 스탬프>.json (tech_audit 산출물과 같은 스탬프 꼴).
  확인하지 못한 플랫폼은 직전 보고서의 마지막 확인 결과를 이어받는다(finalize_report). 확인된 것이 하나도 없으면 쓰지 않는다.
- 플랫폼 state: ok | no_key | error | not_found | ambiguous | no_reference | budget.
- 구글 Places 는 유료다. google_gate() 가 (True, "") 를 돌려줄 때만 부르고, 보낸 요청 수 × GOOGLE_COST_USD 를
  on_google_spend(cost) 로 알린다. 게이트가 없으면(원장을 볼 수 없으면) 구글은 budget 으로 건너뛴다.
- 대조 규칙은 새로 만들지 않는다. 지도 주장(origin.kind="map", 항목 name·address·phone)을 compare 에 넣는다.
- 키는 환경변수로만 받는다. 산출물·로그·오류 문자열에 키가 남지 않는다(오류는 고정 낱말).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple

from fact_watch import compare as fw_compare, contracts, normalize as nz
from fact_watch.reference import reference_from_onboarding, reference_hash
from map_audit import match, platforms

REPORT_VERSION = 1
OUT_DIR = "map_audit"
MAP_FIELDS = ("name", "address", "phone")
CHECKED_STATES = ("ok", "not_found", "ambiguous")  # 실제로 확인한 상태(나머지는 '확인 못 함')
MAX_CANDIDATES = 5

# 구글 Places Text Search(New) Enterprise SKU(nationalPhoneNumber 포함) 최저 구간 단가 $35/1000건 — 공식 가격표 확인.
# 월 무료 사용량(1,000건)은 계정 전체 몫이라 빼지 않고 보수적으로 매번 비용으로 잡는다.
GOOGLE_COST_USD = 0.035
GOOGLE_MAX_CALLS = 1 + platforms.RETRIES  # 1회 실행에 보내는 구글 요청 상한(첫 시도 + 재시도 1회)

Gate = Callable[[], Tuple[bool, str]]
Spend = Callable[[float], None]


def _now() -> datetime:
    return datetime.now(timezone.utc)


def reference_ready(reference: Mapping[str, Any]) -> bool:
    """검색할 수 있는가: 병원 이름과 시군구가 있는 기준 주소."""
    return bool(match.our_bases(reference)) and match.reference_region(reference) is not None


def query_name(reference: Mapping[str, Any], preferred: Optional[str] = None) -> str:
    """검색어로 쓸 상호. 온보딩 표시 이름이 있으면 그것, 없으면 기준 이름 중 가장 긴 것."""
    if preferred and str(preferred).strip():
        return str(preferred).strip()
    names = [str(n) for n in reference.get("names") or [] if str(n).strip()]
    return max(names, key=len) if names else ""


MAX_RETRY_QUERIES = 4  # 첫 검색이 not_found 일 때 플랫폼당 대체 검색 상한(네이버·카카오만)
RETRY_PLATFORMS = ("naver", "kakao")  # 무료 플랫폼만. 구글(유료)은 대체 검색하지 않는다
_LEGAL_SUFFIXES = tuple(s for s, _ in nz.PLACE_SUFFIXES)  # 의원·병원·클리닉·의료원…(한의원·요양병원 등도 이것으로 끝남)


def _squash(text: str) -> str:
    return re.sub(r"\s+", "", text)


def retry_queries(reference: Mapping[str, Any], first: str) -> List[str]:
    """첫 검색어로 못 찾았을 때 차례로 쓸 대체 상호 검색어(지역 제외). 지점명을 뗀 기본 이름들,
    그다음 법정 접미어로 끝나지 않는 기본 이름에 ' 의원'. 중복·첫 검색어와 같은 것(공백 무시)은 뺀다. 최대 MAX_RETRY_QUERIES."""
    bases: List[str] = []
    for name in reference.get("names") or []:
        base, _ = nz.split_place_name(name)
        if len(base) >= match.MIN_NAME_LEN and base not in bases:
            bases.append(base)
    wanted = bases + [f"{b} 의원" for b in bases if not b.endswith(_LEGAL_SUFFIXES)]
    seen = {_squash(first)}
    out: List[str] = []
    for q in wanted:
        if _squash(q) in seen:
            continue
        seen.add(_squash(q))
        out.append(q)
    return out[:MAX_RETRY_QUERIES]


def claims_for(place: Mapping[str, Any]) -> List[Dict[str, Any]]:
    origin = {"kind": "map", "platform": place.get("platform"), "url": place.get("url"),
              "place_name": place.get("place_name")}
    values = {
        "name": place.get("place_name"),
        "address": place.get("road_address") or place.get("address"),
        "phone": place.get("phone"),
    }
    out: List[Dict[str, Any]] = []
    for field in MAP_FIELDS:
        raw = values[field]
        if not raw:
            continue
        claim = {"field": field, "raw_value": str(raw), "value": None, "quote": str(raw), "about_us": True,
                 "assertive": True, "origin": dict(origin)}
        claim["claim_id"] = contracts.claim_id(claim)
        out.append(claim)
    return out


_FIELD_LABELS = {"name": "상호", "address": "주소", "phone": "전화번호"}


def _summary(platform: str, finding: Mapping[str, Any]) -> str:
    """지도 점검용 요약(대조기 요약은 AI 답변 기준 말투라 쓰지 않는다). 사실만 적는다."""
    label, field = platforms.PLATFORM_LABELS[platform], _FIELD_LABELS.get(finding.get("field"), "정보")
    pair = f"(지도: {finding.get('claimed') or '-'} / 병원 정보: {finding.get('reference') or '-'})"
    verdict = finding.get("verdict")
    if verdict == "match":
        return f"{label} 지도의 {field}가 병원 정보와 같습니다. {pair}"
    if verdict == "wrong":
        return f"{label} 지도의 {field}가 병원 정보와 다릅니다. {pair}"
    if verdict == "needs_check":
        return f"{label} 지도의 {field}를 병원 정보와 그대로 비교하지 못했습니다. 확인이 필요합니다. {pair}"
    return f"{label} 지도의 {field}는 병원 정보와 비교하지 않았습니다."


def _compare_platform(reference: Mapping[str, Any], platform: str, place: Mapping[str, Any]
                      ) -> Tuple[List[Dict[str, Any]], List[str]]:
    findings = fw_compare.compare(reference, claims_for(place))
    checked: List[str] = []
    for f in findings:
        f["platform"] = platform
        f["summary"] = _summary(platform, f)
        if f["verdict"] != "no_reference" and f["field"] not in checked:
            checked.append(f["field"])
    return findings, checked


def _public_place(place: Mapping[str, Any]) -> Dict[str, Any]:
    return {k: place.get(k) for k in ("place_name", "address", "road_address", "phone", "url")}


def run_map_check(reference: Mapping[str, Any], *, name: Optional[str] = None,
                  env: Optional[Mapping[str, str]] = None, http: Optional[platforms.HttpFn] = None,
                  google_gate: Optional[Gate] = None, on_google_spend: Optional[Spend] = None,
                  now: Optional[datetime] = None, only: Sequence[str] = platforms.PLATFORMS,
                  log: Optional[Callable[[str], None]] = None) -> Dict[str, Any]:
    """점검 1회 → 산출물 dict. 예외를 던지지 않는다(플랫폼마다 state 로 남긴다)."""
    say = log or (lambda _msg: None)
    at = now or _now()
    ready = reference_ready(reference)
    region = match.reference_region(reference) or ""
    query = query_name(reference, name)
    states: Dict[str, Dict[str, Any]] = {}
    findings: List[Dict[str, Any]] = []
    for platform in platforms.PLATFORMS:
        if platform not in only:
            continue
        if not platforms.has_key(platform, env):
            states[platform] = {"state": "no_key"}
            continue
        if not ready or not query:
            states[platform] = {"state": "no_reference"}
            continue
        meter: Dict[str, int] = {"requests": 0}
        if platform == "google":
            try:
                allowed, reason = google_gate() if google_gate else (False, "예산 원장을 확인할 수 없음")
            except Exception as exc:
                allowed, reason = False, f"예산 확인 실패: {type(exc).__name__}"
            if not allowed:
                say(f"구글 지도 점검 건너뜀(예산): {reason}")
                states[platform] = {"state": "budget"}
                continue
        try:
            candidates = platforms.search(platform, query, region, env=env, http=http, meter=meter)
        except platforms.NoKey:
            states[platform] = {"state": "no_key"}
            continue
        except platforms.PlatformError as exc:
            states[platform] = {"state": "error", "error": exc.code}
            continue
        except Exception as exc:  # 예상 못 한 오류도 이 플랫폼만 '확인 못 함'. 예외 문자열은 남기지 않는다
            states[platform] = {"state": "error", "error": f"unexpected:{type(exc).__name__}"}
            continue
        finally:
            if platform == "google" and meter["requests"] and on_google_spend:
                try:
                    on_google_spend(round(GOOGLE_COST_USD * min(meter["requests"], GOOGLE_MAX_CALLS), 4))
                except Exception as exc:
                    say(f"구글 지도 점검 비용 기록 실패: {type(exc).__name__}")
        state, chosen, passed = match.pick(candidates, reference)
        used, tried = query, [query]
        if state == "not_found" and platform in RETRY_PLATFORMS:
            # 등록 이름이 지점명 없이·법정 접미어를 붙여 올라간 경우(예: '하늘결피부과의원'). 대체 검색 실패는 오류로 바꾸지 않는다.
            for alt in retry_queries(reference, query):
                tried.append(alt)
                try:
                    alt_candidates = platforms.search(platform, alt, region, env=env, http=http, meter=meter)
                except Exception as exc:  # NoKey·PlatformError 포함. 첫 검색의 not_found 를 그대로 둔다
                    say(f"{platforms.PLATFORM_LABELS[platform]} 지도 대체 검색 실패: {type(exc).__name__}")
                    break
                state, chosen, passed = match.pick(alt_candidates, reference)
                used = alt
                if state != "not_found":
                    break
        if state == "ok" and chosen is not None:
            got, checked = _compare_platform(reference, platform, chosen)
            findings.extend(got)
            states[platform] = {"state": "ok", "place": _public_place(chosen), "checked_fields": checked,
                                "query": used}
        elif state == "ambiguous":
            states[platform] = {"state": "ambiguous",
                                "candidates": [_public_place(c) for c in passed[:MAX_CANDIDATES]], "query": used}
        else:
            states[platform] = {"state": "not_found", "query": tried[-1], "queries": tried}
    return {
        "version": REPORT_VERSION,
        "checked_at": at.astimezone(timezone.utc).isoformat(),
        "reference_hash": reference_hash(dict(reference)),
        "platforms": states,
        "findings": findings,
    }


def checked_any(report: Mapping[str, Any]) -> bool:
    """확인된 결과가 하나라도 있나(지난 점검에서 이어받은 것 포함). 없으면 보고서를 쓰지 않는다."""
    return any((v or {}).get("state") in CHECKED_STATES for v in (report.get("platforms") or {}).values())


def checked_now(report: Mapping[str, Any]) -> bool:
    """이번 점검이 실제로 확인한 플랫폼이 있나(이어받은 것은 세지 않는다). last_map_check_at 은 이때만 찍는다."""
    return any((v or {}).get("state") in CHECKED_STATES and not (v or {}).get("carried")
               for v in (report.get("platforms") or {}).values())


# ── 지난 확인 결과 이어받기 ─────────────────────────────────────────────
# 이번에 확인하지 못한 플랫폼(no_key·error·budget·no_reference)은 직전 보고서의 그 플랫폼 블록(확인된 상태였을 때)과
# findings 를 이어받는다. 그래야 실패한 달에 보이던 지도 항목이 '문제 없음'처럼 사라지지 않는다.
# 이어받은 블록: carried=true, carried_checked_at(실제 확인 시각 — 연쇄돼도 원래 시각), last_attempt_state(이번 실패 상태).

_REPORT_NAME = re.compile(r"^map_audit_\d{8}T\d{6}(?:\.\d{6})?Z\.json$")


def latest_report(brand_dir: str) -> Optional[Dict[str, Any]]:
    """그 병원의 가장 최근 지도 점검 보고서(읽히는 것). 없으면 None."""
    out_dir = os.path.join(brand_dir, OUT_DIR)
    try:
        names = sorted((n for n in os.listdir(out_dir) if _REPORT_NAME.match(n)), reverse=True)
    except OSError:
        return None
    for name in names:
        try:
            data = json.loads(Path(out_dir, name).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(data, dict) and isinstance(data.get("platforms"), dict):
            return data
    return None


def carry_forward(report: Mapping[str, Any], previous: Optional[Mapping[str, Any]]) -> Dict[str, Any]:
    """report 의 확인 못 한 플랫폼에 previous 의 마지막 확인 결과를 이어 붙인 새 보고서."""
    out = dict(report)
    platforms_out = {p: dict(v or {}) for p, v in (report.get("platforms") or {}).items()}
    findings = [dict(f) for f in report.get("findings") or []]
    prev_platforms = (previous or {}).get("platforms") or {}
    for platform, block in platforms_out.items():
        if block.get("state") in CHECKED_STATES:
            continue
        prev = prev_platforms.get(platform)
        if not isinstance(prev, Mapping) or prev.get("state") not in CHECKED_STATES:
            continue
        carried = {k: v for k, v in prev.items() if k not in ("carried", "carried_checked_at", "last_attempt_state")}
        carried.update(carried=True,
                       carried_checked_at=prev.get("carried_checked_at") or (previous or {}).get("checked_at"),
                       last_attempt_state=block.get("state"))
        platforms_out[platform] = carried
        findings = [f for f in findings if f.get("platform") != platform]
        findings += [dict(f) for f in (previous or {}).get("findings") or []
                     if isinstance(f, Mapping) and f.get("platform") == platform]
    out["platforms"] = platforms_out
    out["findings"] = findings
    return out


def finalize_report(brand_dir: str, report: Mapping[str, Any], now: Optional[datetime] = None) -> Optional[str]:
    """지난 확인 결과를 이어받아 report 를 고치고(제자리), 확인된 결과가 있으면 쓴다. 쓴 경로, 안 썼으면 None."""
    merged = carry_forward(report, latest_report(brand_dir))
    if isinstance(report, dict):
        report.clear()
        report.update(merged)
    if not checked_any(merged):
        return None  # 이번에도 이전에도 확인된 것이 없다 — 최신본을 '확인 못 함'으로 덮지 않는다
    return write_report(brand_dir, merged, now=now)


def write_report(brand_dir: str, report: Mapping[str, Any], now: Optional[datetime] = None) -> str:
    """원자적으로 쓴다. 이름은 map_audit_<YYYYMMDDTHHMMSS.ffffffZ>.json."""
    at = (now or _now()).astimezone(timezone.utc)
    out_dir = os.path.join(brand_dir, OUT_DIR)
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, f"map_audit_{at.strftime('%Y%m%dT%H%M%S.%fZ')}.json")
    fd, tmp = tempfile.mkstemp(prefix=".map_audit.", dir=out_dir, text=True)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(report, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    return path


# ── CLI ──────────────────────────────────────────────────────────────

def _ops_db() -> Any:
    from ops.db import OpsDb

    return OpsDb()


def _load_reference(path: str, brand_cfg: Mapping[str, Any]) -> Tuple[Dict[str, Any], Optional[str]]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("기준 파일은 객체여야 함")
    if "fields" in data:
        problems = contracts.validate_reference(data)
        if problems:
            raise ValueError("기준 파일 형식 오류: " + "; ".join(problems))
        return data, None
    return reference_from_onboarding(data, dict(brand_cfg)), data.get("display_name")


def db_google_gate(db: Any, slug: str, now: Optional[datetime] = None) -> Gate:
    """원장 기반 구글 게이트: 이번 달(KST) 지도 점검 몫이 남고 can_start 를 통과할 때만."""
    from ops import budget_guard

    def gate() -> Tuple[bool, str]:
        at = now or _now()
        left = budget_guard.map_check_left_usd(db, slug, at)
        need = round(GOOGLE_COST_USD * GOOGLE_MAX_CALLS, 4)
        if left < need:
            return False, f"이번 달 지도 점검 상한 ${budget_guard.MAP_CHECK_MONTH_CAP_USD:g} 소진(남은 ${left:.3f})"
        return budget_guard.can_start(db, slug, need, at)

    return gate


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m map_audit.collect",
        description=("지도 정보 일치 점검 1회(수동). 네이버·카카오·구글 지도의 상호·주소·전화를 병원 정보와 대조한다. "
                     "키는 환경변수(NAVER_CLIENT_ID·NAVER_CLIENT_SECRET, KAKAO_REST_API_KEY, GOOGLE_PLACES_API_KEY)로만 "
                     "받고 없는 플랫폼은 건너뛴다. 구글(유료)은 DB 예산 원장을 확인할 수 있을 때만 부르고 비용을 원장에 "
                     "남긴다. --reference 로 기준을 파일에서 읽으면 DB 를 쓰지 않으므로 구글은 건너뛴다."),
    )
    parser.add_argument("--brand", required=True, help="<병원 폴더>/brand_config.json")
    parser.add_argument("--reference", default="", help="기준을 DB 대신 이 JSON 파일에서 읽는다"
                        "(reference_snapshot 또는 brand_onboarding 행 모양)")
    parser.add_argument("--dry-run", action="store_true", help="지도 API 호출·파일/DB 쓰기 없이 할 일만 출력")
    args = parser.parse_args(argv)

    cfg_path = os.path.abspath(args.brand)
    brand_dir = os.path.dirname(cfg_path)
    try:
        brand_cfg = json.loads(Path(cfg_path).read_text(encoding="utf-8"))
        if not isinstance(brand_cfg, dict):
            raise ValueError("not an object")
    except (OSError, ValueError) as exc:
        print(f"brand_config 를 읽지 못함: {type(exc).__name__}")
        return 2
    slug = str(brand_cfg.get("brand_slug") or brand_cfg.get("slug") or os.path.basename(brand_dir)).strip()

    db = None
    if args.reference:
        try:
            reference, display = _load_reference(args.reference, brand_cfg)
        except (OSError, ValueError) as exc:
            print(f"기준 파일을 읽지 못함: {type(exc).__name__}")
            return 2
    else:
        from fact_watch import store as fw_store

        db = _ops_db()
        onboarding = fw_store.load_onboarding(db, slug)
        if not onboarding:
            print(f"brand_onboarding 행 없음: {slug}")
            return 2
        reference, display = reference_from_onboarding(onboarding, brand_cfg), onboarding.get("display_name")

    keyed = platforms.available_platforms()
    name = query_name(reference, display or brand_cfg.get("brand_name"))
    region = match.reference_region(reference)
    if args.dry_run:
        print(f"키가 있는 플랫폼: {', '.join(keyed) or '없음'}")
        if not reference_ready(reference):
            print("기준(병원 이름·시군구 있는 주소)이 없어 검색하지 않음")
            return 0
        print(f"검색어: {region} {name}")
        if "google" in keyed:
            print("구글: " + ("DB 예산 게이트 통과 시 1회(최대 재시도 1회)" if db is not None
                              else "--reference 실행이라 예산 원장을 볼 수 없어 건너뜀"))
        return 0

    gate = spend = None
    if db is not None:
        from ops import budget_guard

        gate = db_google_gate(db, slug)

        def spend(cost: float) -> None:
            budget_guard.record_spend(db, slug, "map_check", cost)

    report = run_map_check(reference, name=name, google_gate=gate, on_google_spend=spend, log=print)
    path = finalize_report(brand_dir, report)
    states = ", ".join(f"{p}={v.get('last_attempt_state') or v['state']}" + (" (지난 결과 이어받음)" if v.get("carried") else "")
                       for p, v in report["platforms"].items())
    wrong = sum(1 for f in report["findings"] if f["verdict"] == "wrong")
    check = sum(1 for f in report["findings"] if f["verdict"] == "needs_check")
    print(f"{states} · 다름 {wrong}건 · 확인 필요 {check}건 → {path or '확인된 결과가 없어 보고서를 쓰지 않음'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
