"""유료 단계 시작 전 예산 상한. 원장은 Supabase spend_ledger, 경계는 한국시간(UTC+9)이다.

can_start 는 지금까지의 지출에 이번 예상액을 더해 본다(시작 전에 그만큼 잡아 두는 셈).
원장을 믿을 수 없으면 무조건 막는다 — 돈을 쓰는 쪽으로 틀리면 안 된다.
"""
from __future__ import annotations

import math
import os
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Tuple

from common.proc import log

MEASURE_CAP_USD = 8.0
CONTENT_BATCH_CAP_USD = 5.0  # dashboard/lib/clinic/content-batch.ts BATCH_ESTIMATE_USD 와 같아야 한다. 측정 몫을 지킨다
BRAND_MONTH_CAP_USD = 20.0  # 병원별 월 합계. 환경변수 BRAND_MONTH_CAP_USD 가 우선한다(모든 병원 공통).
DAILY_TOTAL_CAP_USD = 100.0  # 전 브랜드 합계. 환경변수 DAILY_TOTAL_CAP_USD 가 우선한다.
# 질문을 승인하기 전의 유료 작업(조사·질문 생성)이 하루에 쓸 수 있는 몫. 가입 폭주가 승인한 병원의 측정 몫을 먹지 못하게 한다.
DAILY_UNAPPROVED_CAP_USD = 10.0  # 환경변수 DAILY_UNAPPROVED_CAP_USD 가 우선한다.
UNAPPROVED_STAGES = ("generate", "research")

# Supabase PostgREST 기본 응답 상한과 같다. 잘린 합계로 통과시키지 않도록 꽉 차면 막는다.
PAGE_LIMIT = 1000

KST = timezone(timedelta(hours=9))


def _usd_env(name: str, default: float) -> float:
    raw = os.environ.get(name, "").strip()
    if raw:
        try:
            value = float(raw)
            if math.isfinite(value) and value >= 0:
                return value
        except ValueError:
            pass
        log(f"{name} 값이 잘못됨({raw!r}) — 기본 ${default:g} 적용")
    return default


def _daily_cap() -> float:
    return _usd_env("DAILY_TOTAL_CAP_USD", DAILY_TOTAL_CAP_USD)


def _month_cap() -> float:
    return _usd_env("BRAND_MONTH_CAP_USD", BRAND_MONTH_CAP_USD)


def _unapproved_cap() -> float:
    return _usd_env("DAILY_UNAPPROVED_CAP_USD", DAILY_UNAPPROVED_CAP_USD)


def _boundaries(now: datetime) -> Tuple[datetime, datetime]:
    """now 가 속한 KST 월·일의 시작 시각."""
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    local = now.astimezone(KST)
    day = local.replace(hour=0, minute=0, second=0, microsecond=0)
    return day.replace(day=1), day


def _timestamp(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _sum_spend(db: Any, since: datetime, **filters: str) -> float:
    params: Dict[str, str] = {
        "select": "cost_usd", "created_at": f"gte.{_timestamp(since)}",
        "limit": str(PAGE_LIMIT), **filters,
    }
    rows = db.select("spend_ledger", params)
    if len(rows) >= PAGE_LIMIT:
        raise RuntimeError(f"원장 행이 {PAGE_LIMIT}건 이상이라 합계를 믿을 수 없음")
    total = 0.0
    for row in rows:
        value = float(row["cost_usd"])
        if not math.isfinite(value) or value < 0:
            raise ValueError("원장에 잘못된 금액")
        total += value
    return round(total, 4)


def can_start(db: Any, slug: str, estimate_usd: float, now: datetime) -> Tuple[bool, str]:
    """(시작 가능 여부, 막힌 이유). 통과면 이유는 빈 문자열."""
    try:
        estimate = float(estimate_usd)
    except (TypeError, ValueError):
        return False, f"예상 비용을 해석할 수 없어 시작하지 않음: {estimate_usd!r}"
    if not math.isfinite(estimate) or estimate < 0:
        return False, f"예상 비용을 해석할 수 없어 시작하지 않음: {estimate_usd!r}"

    if estimate > MEASURE_CAP_USD:
        return False, f"1회 측정 상한 ${MEASURE_CAP_USD:g} 초과(설정된 비용 상한 ${estimate:g})"

    month_start, day_start = _boundaries(now)
    try:
        month_spent = _sum_spend(db, month_start, brand_slug=f"eq.{slug}")
        day_spent = _sum_spend(db, day_start)
    except Exception as exc:
        return False, f"비용 원장을 읽지 못해 시작하지 않음: {type(exc).__name__}: {exc}"[:500]

    month_cap = _month_cap()
    if round(month_spent + estimate, 4) > month_cap:
        return False, (
            f"이번 달 병원 상한 ${month_cap:g} 초과 예상"
            f"(사용 ${month_spent:.2f} + 예상 ${estimate:.2f})"
        )
    daily_cap = _daily_cap()
    if round(day_spent + estimate, 4) > daily_cap:
        return False, f"오늘 전체 상한 ${daily_cap:g} 초과 예상(사용 ${day_spent:.2f} + 예상 ${estimate:.2f})"
    return True, ""


def can_start_unapproved(db: Any, slug: str, estimate_usd: float, now: datetime) -> Tuple[bool, str]:
    """질문 승인 전 작업(조사·질문 생성)용. can_start 에 더해 하루 승인 전 몫을 본다. 막히면 호출자는 미룬다."""
    allowed, reason = can_start(db, slug, estimate_usd, now)
    if not allowed:
        return False, reason
    _, day_start = _boundaries(now)
    try:
        spent = _sum_spend(db, day_start, stage=f"in.({','.join(UNAPPROVED_STAGES)})")
    except Exception as exc:
        return False, f"비용 원장을 읽지 못해 시작하지 않음: {type(exc).__name__}: {exc}"[:500]
    cap = _unapproved_cap()
    estimate = float(estimate_usd)
    if round(spent + estimate, 4) > cap:
        return False, f"오늘 승인 전 작업 몫 ${cap:g} 초과 예상(사용 ${spent:.2f} + 예상 ${estimate:.2f})"
    return True, ""


def content_batch_left_usd(db: Any, slug: str, now: datetime) -> float:
    """이번 달 일괄 생성 상한 중 남은 금액. 재시도를 합쳐 달마다 상한까지만 쓴다. 원장을 못 읽으면 예외."""
    month_start, _ = _boundaries(now)
    spent = _sum_spend(db, month_start, brand_slug=f"eq.{slug}", stage="eq.content")
    return max(0.0, round(CONTENT_BATCH_CAP_USD - spent, 4))


FACT_CHECK_MONTH_CAP_USD = 1.0  # AI 오답 감시(stage='fact_check') 병원 월 상한. 측정 몫을 지킨다


def fact_check_left_usd(db: Any, slug: str, now: datetime) -> float:
    """이번 달(KST) AI 오답 감시 상한 중 남은 금액. content_batch_left_usd 와 같은 방식. 원장을 못 읽으면 예외."""
    month_start, _ = _boundaries(now)
    spent = _sum_spend(db, month_start, brand_slug=f"eq.{slug}", stage="eq.fact_check")
    return max(0.0, round(FACT_CHECK_MONTH_CAP_USD - spent, 4))


MAP_CHECK_MONTH_CAP_USD = 0.07  # 지도 점검(stage='map_check', 구글 Places) 병원 월 상한 = 요청 2건($0.035×2)


def map_check_left_usd(db: Any, slug: str, now: datetime) -> float:
    """이번 달(KST) 지도 점검 상한 중 남은 금액. fact_check_left_usd 와 같은 방식. 원장을 못 읽으면 예외."""
    month_start, _ = _boundaries(now)
    spent = _sum_spend(db, month_start, brand_slug=f"eq.{slug}", stage="eq.map_check")
    return max(0.0, round(MAP_CHECK_MONTH_CAP_USD - spent, 4))


def record_spend(db: Any, slug: str, stage: str, cost_usd: float) -> None:
    """실제 쓴 금액을 원장에 남긴다. 0원은 남기지 않는다. DB 오류는 호출자에게 올린다."""
    cost = float(cost_usd)
    if not math.isfinite(cost) or cost < 0:
        raise ValueError(f"잘못된 비용: {cost_usd!r}")
    if cost == 0:
        return
    db.insert("spend_ledger", [{"brand_slug": slug, "stage": stage, "cost_usd": round(cost, 4)}])
