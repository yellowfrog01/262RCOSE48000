"""공개 게이트 — 측정 결과가 고객에게 보이기 전에 통과해야 하는 자동 점검.

파일만 읽는 순수 함수다. DB·네트워크를 쓰지 않는다. 필요한 파일을 읽지 못하면 막는다(fail closed).
상태 전이·발행·알림은 ops/tick.py 가 이 결과를 보고 한다.

점검 항목
  - 엔진별 실패율 20% 이상. 실패 = 계획 호출 - 쓸 수 있는 응답 - AI Overview 미노출.
    오류로 끝난 호출, 회로 차단·중단으로 아예 안 돈 호출, 검색 불가 답변이 모두 실패다.
    AI Overview 는 안 뜨는 질문이 있는 게 정상이라 searchapi 의 empty 는 실패로 세지 않고 따로 적는다.
  - AI Overview 미노출이 지나치게 많음: 50% 이상, 또는 지난 run 보다 30%p 이상 증가. 실측 기준 0~12% 라
    이 정도면 수집 문제로 본다.
  - 브랜드 언급률이 지난 발행 run 과 오차 범위 밖으로 달라짐. 중립 질문만, 양쪽 run 에 다 있는 엔진만 본다
    (전체·엔진별). 윌슨 95% 구간이 겹치지 않으면 오차 범위 밖이다. 양쪽 표본이 30 이상일 때만 비교한다.
    지난 run 을 읽을 수 없으면 건너뛰고 notes 에 적는다.
  - 병원 인식 오류: 중립 질문 답변에서 브랜드 근처에 다른 지역 이름이 나옴(_check_region).
  - 이번 run 비용이 1회 측정 상한 초과. 03 호출 비용 + 04 파싱 비용.
"""
from __future__ import annotations

import csv
import json
import math
import os
import re
import unicodedata
from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, List, Optional, Tuple

from audit_pipeline.budget import _geo_run_cost
from ops import korean_places
from ops.budget_guard import MEASURE_CAP_USD

INPUT_UNREADABLE = "gate input unreadable"
FAILURE_HOLD_PERCENT = 20
MIN_COMPARE_N = 30
MIN_SUSPICIOUS_ROWS = 5
PASSAGE_CHARS = 80
ABSENCE_HOLD_PERCENT = 50
ABSENCE_JUMP_POINTS = 30
NEUTRAL_CATEGORY = "NEUTRAL"
Z_95 = 1.96  # dashboard/lib/stats.ts wilsonCI95 와 같은 값
# 빈 응답이 "결과 없음"이라 실패가 아닌 엔진. 다른 엔진의 빈 답변은 실패다.
EMPTY_IS_NOT_SHOWN_ENGINES = frozenset({"searchapi"})
PARSED_FILE = "parsed_results_all.csv"
_PARSED_REQUIRED_COLUMNS = {"call_key", "engine", "mention_brand", "category_code"}


@dataclass(frozen=True)
class GateResult:
    ok: bool
    reasons: List[str]
    notes: List[str] = field(default_factory=list)  # 막지는 않지만 이벤트에 남길 사실


class _Unreadable(Exception):
    pass


def wilson_interval(successes: int, n: int) -> Tuple[float, float]:
    """윌슨 95% 구간 (0..1). n 은 1 이상이어야 한다."""
    p = successes / n
    z2 = Z_95 * Z_95
    denom = 1 + z2 / n
    center = (p + z2 / (2 * n)) / denom
    half = (Z_95 * math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom
    return max(0.0, center - half), min(1.0, center + half)


def _read_manifest(run_dir: str) -> Dict[str, Any]:
    try:
        with open(os.path.join(run_dir, "manifest.json"), encoding="utf-8") as handle:
            manifest = json.load(handle)
    except (OSError, ValueError) as exc:
        raise _Unreadable(str(exc)) from exc
    if not isinstance(manifest, dict) or not isinstance(manifest.get("engines"), dict) or not manifest["engines"]:
        raise _Unreadable("manifest 형식")
    return manifest


def _read_parsed(run_dir: str) -> List[Dict[str, str]]:
    try:
        with open(os.path.join(run_dir, PARSED_FILE), encoding="utf-8-sig", newline="") as handle:
            reader = csv.DictReader(handle)
            if not _PARSED_REQUIRED_COLUMNS.issubset(reader.fieldnames or []):
                raise _Unreadable("parsed 컬럼")
            rows = [row for row in reader if row.get("parse_failed") != "Y"]
    except (OSError, ValueError, csv.Error) as exc:
        raise _Unreadable(str(exc)) from exc
    if not rows:
        raise _Unreadable("parsed 행 없음")
    return rows


def _read_response_texts(run_dir: str) -> Dict[str, str]:
    """call_key 별 최신 응답 본문. append-only 라 뒤에 오는 줄이 최신이다. 깨진 줄(끊긴 쓰기)은 건너뛴다."""
    texts: Dict[str, str] = {}
    try:
        with open(os.path.join(run_dir, "responses.jsonl"), encoding="utf-8") as handle:
            for line in handle:
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                if isinstance(record, dict) and record.get("call_key"):
                    texts[str(record["call_key"])] = str(record.get("response") or "")
    except (OSError, ValueError) as exc:
        raise _Unreadable(str(exc)) from exc
    return texts


def _int(value: Any) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError) as exc:
        raise _Unreadable("manifest 숫자") from exc


def _check_failures(manifest: Dict[str, Any]) -> Tuple[List[str], List[str]]:
    reasons: List[str] = []
    notes: List[str] = []
    planned_total = 0
    for engine, meta in sorted(manifest["engines"].items()):
        if not isinstance(meta, dict):
            raise _Unreadable("manifest 엔진")
        planned = _int(meta.get("planned_calls"))
        usable = _int(meta.get("success_calls"))
        counts = meta.get("status_counts") or {}
        not_shown = _int(counts.get("empty")) if engine in EMPTY_IS_NOT_SHOWN_ENGINES else 0
        planned_total += planned
        if not_shown:
            notes.append(f"{engine} AI Overview 미노출 {not_shown}건(실패 아님)")
        if planned <= 0:
            continue
        failures = max(0, planned - usable - not_shown)
        if failures * 100 >= planned * FAILURE_HOLD_PERCENT:  # 정수로 비교해 20% 경계가 흔들리지 않게
            reasons.append(f"{engine} 실패·미실행 {failures}/{planned}건({failures * 100 / planned:.0f}%)")
    if planned_total <= 0:
        raise _Unreadable("계획 호출 0")
    return reasons, notes


def _searchapi_absence(manifest: Dict[str, Any]) -> Optional[Tuple[int, int]]:
    """(AI Overview 미노출 수, 계획 호출 수). searchapi 를 안 돌렸으면 None."""
    meta = manifest["engines"].get("searchapi")
    if not isinstance(meta, dict) or _int(meta.get("planned_calls")) <= 0:
        return None
    return _int((meta.get("status_counts") or {}).get("empty")), _int(meta.get("planned_calls"))


def _check_absence(manifest: Dict[str, Any], previous: Optional[Dict[str, Any]]) -> List[str]:
    """AI Overview 미노출이 지나치게 많으면 안 뜬 것이 아니라 못 가져온 것으로 본다."""
    now = _searchapi_absence(manifest)
    if now is None:
        return []
    absent, planned = now
    if absent * 100 >= planned * ABSENCE_HOLD_PERCENT:
        return [f"AI Overview 미노출 {absent}/{planned}건({absent * 100 / planned:.0f}%) — 평소 0~12%라 수집 문제 의심"]
    try:
        if not previous or not previous.get("run_dir"):
            return []
        before = _searchapi_absence(_read_manifest(str(previous["run_dir"])))
    except _Unreadable:
        return []
    if before is None:
        return []
    before_absent, before_planned = before
    if (absent * before_planned - before_absent * planned) * 100 >= ABSENCE_JUMP_POINTS * planned * before_planned:
        return [
            f"AI Overview 미노출이 {before_absent}/{before_planned}건에서 {absent}/{planned}건으로 급증 — 수집 문제 의심"
        ]
    return []


def _neutral(rows: Iterable[Dict[str, str]]) -> List[Dict[str, str]]:
    return [row for row in rows if row.get("category_code") == NEUTRAL_CATEGORY]


def _mention_counts(rows: Iterable[Dict[str, str]]) -> Dict[str, Tuple[int, int]]:
    """중립 질문의 엔진별 (언급 수, 표본 수)."""
    counts: Dict[str, List[int]] = {}
    for row in _neutral(rows):
        bucket = counts.setdefault(str(row.get("engine") or ""), [0, 0])
        bucket[0] += 1 if row.get("mention_brand") == "Y" else 0
        bucket[1] += 1
    return {key: (value[0], value[1]) for key, value in counts.items()}


def _check_change(rows: List[Dict[str, str]], previous: Optional[Dict[str, Any]]) -> Tuple[List[str], List[str]]:
    if previous is None:
        return [], []
    previous_id = str(previous.get("run_id") or "")
    previous_dir = previous.get("run_dir")
    try:
        if not previous_dir:
            raise _Unreadable("이전 run 경로 없음")
        before = _mention_counts(_read_parsed(str(previous_dir)))
    except _Unreadable:
        return [], [f"지난 발행 run {previous_id} 을 읽지 못해 언급률 변동 비교를 건너뜀"]

    reasons: List[str] = []
    notes: List[str] = []
    now = _mention_counts(rows)
    common = sorted(set(now) & set(before))
    for engine in sorted(set(now) ^ set(before)):
        notes.append(f"{engine} 은 한쪽 run 에만 있어 언급률 비교에서 뺌")
    # 전체는 양쪽에 다 있는 엔진만 더한다. 엔진 구성이 바뀌어 비율이 움직인 것을 변동으로 보지 않는다.
    pairs: Dict[str, Tuple[Tuple[int, int], Tuple[int, int]]] = {engine: (now[engine], before[engine]) for engine in common}
    pairs["전체"] = (
        (sum(now[e][0] for e in common), sum(now[e][1] for e in common)),
        (sum(before[e][0] for e in common), sum(before[e][1] for e in common)),
    )
    for key, ((now_k, now_n), (before_k, before_n)) in pairs.items():
        if now_n < MIN_COMPARE_N or before_n < MIN_COMPARE_N:
            continue
        now_low, now_high = wilson_interval(now_k, now_n)
        before_low, before_high = wilson_interval(before_k, before_n)
        if now_high < before_low or before_high < now_low:
            reasons.append(
                f"{key} 중립 질문 언급률이 오차 범위 밖으로 변함"
                f"({before_k}/{before_n} → {now_k}/{now_n}, 지난 run {previous_id})"
            )
    return reasons, notes


def _compact(text: str) -> str:
    return "".join(unicodedata.normalize("NFKC", text or "").split())


def _location_names(brand_cfg: Dict[str, Any]) -> List[str]:
    names: List[str] = []
    for tier in brand_cfg.get("location_tiers") or []:
        name = tier.get("name") if isinstance(tier, dict) else tier
        if str(name or "").strip():
            names.append(unicodedata.normalize("NFKC", str(name)))
    return names


def _name_pattern(terms: Iterable[Any]) -> Optional["re.Pattern[str]"]:
    """이름들을 띄어쓰기와 대소문자를 무시하고 찾는 패턴. 긴 이름이 먼저 잡힌다."""
    compact = sorted({_compact(str(term)) for term in terms if term and _compact(str(term))}, key=len, reverse=True)
    if not compact:
        return None
    return re.compile("|".join(r"\s*".join(map(re.escape, term)) for term in compact), re.IGNORECASE)


def _brand_pattern(brand_cfg: Dict[str, Any]) -> Optional["re.Pattern[str]"]:
    return _name_pattern([brand_cfg.get("brand_name"), brand_cfg.get("brand_name_en"),
                          *(brand_cfg.get("brand_keywords") or [])])


def _competitor_pattern(brand_cfg: Dict[str, Any]) -> Optional["re.Pattern[str]"]:
    names: List[Any] = []
    for competitor in brand_cfg.get("competitors") or []:
        if isinstance(competitor, dict):
            names += [competitor.get("name"), competitor.get("name_en"), *(competitor.get("keywords") or [])]
        else:
            names.append(competitor)
    return _name_pattern(names)


def _mask(text: str, pattern: Optional["re.Pattern[str]"]) -> str:
    """이름을 같은 길이의 공백으로 지운다. 글자 위치는 그대로다."""
    return pattern.sub(lambda match: " " * len(match.group()), text) if pattern else text


def _passages(text: str, brand: "re.Pattern[str]", competitors: Optional["re.Pattern[str]"]) -> List[str]:
    """브랜드 언급 앞뒤 80자. 줄을 넘지 않는다 — 목록의 다음 항목은 다른 병원 이야기다.

    브랜드·경쟁사 이름은 지운다. 이름 속 지명(인천예시의원, 부산다른의원)은 이 병원의 위치가 아니다.
    """
    masked = _mask(_mask(text, brand), competitors)
    out: List[str] = []
    for match in brand.finditer(text):
        line_start = text.rfind("\n", 0, match.start()) + 1
        line_end = text.find("\n", match.end())
        line_end = len(text) if line_end < 0 else line_end
        out.append(masked[max(line_start, match.start() - PASSAGE_CHARS):min(line_end, match.end() + PASSAGE_CHARS)])
    return out


def _check_region(
    rows: List[Dict[str, str]], texts: Dict[str, str], brand_cfg: Dict[str, Any],
) -> Tuple[List[str], List[str]]:
    """병원 인식 오류: 중립 질문 답변이 브랜드를 다른 지역 이름과 함께 말하는지 본다.

    지역을 안 말한 답변은 증거가 아니다. 브랜드 근처에 지명이 있는 답변만 세고, 그 지명이 전부 이 병원 지역과
    무관한 답변이 5건 이상이고 지명이 있는 답변의 절반 이상일 때만 막는다.
    """
    names = _location_names(brand_cfg)
    brand = _brand_pattern(brand_cfg)
    if not names or brand is None:
        return [], ["설정 지역 또는 브랜드 이름이 없어 병원 인식 점검을 건너뜀"]
    tokens = korean_places.clinic_tokens(names)
    if not korean_places.any_known(tokens):
        # 시·도를 모르면 "서울"이 같은 지역인지 다른 지역인지 가릴 수 없다. 전부 다른 지역으로 치면 잘못 막는다.
        return [], [f"설정 지역({', '.join(names)})이 지명 사전에 없어 병원 인식 점검을 건너뜀"]
    competitors = _competitor_pattern(brand_cfg)
    with_place = suspicious = 0
    for row in _neutral(rows):
        if row.get("mention_brand") != "Y":
            continue
        text = unicodedata.normalize(
            "NFKC", texts.get(str(row.get("call_key") or "")) or str(row.get("response_preview") or ""))
        own = other = False
        for passage in _passages(text, brand, competitors):
            compact = _compact(passage)
            if any(token in compact for token in tokens):
                own = True
            elif korean_places.names_a_place(passage):
                other = True
        if own or other:
            with_place += 1
        if other and not own:
            suspicious += 1
    if suspicious >= MIN_SUSPICIOUS_ROWS and suspicious * 2 >= with_place:
        return [f"병원 인식 오류 의심: 브랜드 근처에 지명이 나온 답변 {with_place}건 중 {suspicious}건이 다른 지역"], []
    return [], []


def _check_cost(run_dir: str, rows: List[Dict[str, str]]) -> List[str]:
    parse_cost = 0.0
    for row in rows:
        try:
            parse_cost += float(row.get("parse_estimated_cost_usd") or 0.0)
        except ValueError:
            continue
    cost = _geo_run_cost(run_dir) + parse_cost
    if cost > MEASURE_CAP_USD:
        return [f"측정 비용 ${cost:.2f} 가 1회 상한 ${MEASURE_CAP_USD:g} 초과"]
    return []


def evaluate_measurement_gate(
    run_dir: str, previous: Optional[Dict[str, Any]], brand_cfg: Dict[str, Any],
) -> GateResult:
    """previous 는 지난 발행 run {"run_id", "run_dir"}. 첫 측정이면 None, 파일이 없으면 run_dir 이 None."""
    try:
        manifest = _read_manifest(run_dir)
        rows = _read_parsed(run_dir)
        texts = _read_response_texts(run_dir)
        reasons, notes = _check_failures(manifest)
    except _Unreadable:
        return GateResult(False, [INPUT_UNREADABLE])

    if manifest.get("status") not in {"complete", "partial"}:
        reasons.append(f"측정 상태 {manifest.get('status')}")
    change_reasons, change_notes = _check_change(rows, previous)
    region_reasons, region_notes = _check_region(rows, texts, brand_cfg)
    reasons += _check_absence(manifest, previous) + change_reasons + region_reasons + _check_cost(run_dir, rows)
    notes += change_notes + region_notes
    return GateResult(not reasons, reasons, notes)
