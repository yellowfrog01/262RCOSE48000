"""ops.worker — launchd KeepAlive 로 상시 도는 일꾼.

5초마다 ops_requests 를 원자적으로 선점해 처리하고, 60초마다 heartbeat 와 tick 1회를 돈다.
tick 은 유료 측정 때문에 몇 시간도 걸리므로 별도 스레드에서 돈다. 그동안에도 대기열과
heartbeat 는 멈추지 않는다. tick 은 한 번에 하나만 돌고(ops.tick.LOCK_PATH), 브랜드별 유료
단계는 brand lock 이 지킨다.

    PYTHONPATH=. .venv/bin/python3 -m ops.worker

새 요청 종류는 HANDLERS 에 넣는다. 핸들러는 (db, req) -> 결과 dict 를 돌려주고, 실패하면 예외를
던진다(재시도 가능). 재시도하면 안 되는 실패는 TerminalFailure. 유료 핸들러는 직접
budget_guard.can_start 와 brand lock 을 거쳐야 한다 — 같은 브랜드 요청도 동시에 돌 수 있다.
핸들러가 없는 종류는 선점하지 않고 pending 으로 둔다.
"""
from __future__ import annotations

import json
import os
import re
import signal
import socket
import subprocess
import sys
import threading
import time
import traceback
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple
from urllib.parse import quote

from audit_pipeline.state import _brand_lock
from common.paths import clinic_data_dir
from common.proc import log
from intake import research
from ops import budget_guard, inquiry_summary, notify, tick
from ops.db import OpsDb

STALE_CLAIM_MINUTES = 15
MAX_ATTEMPTS = 3
RETRY_DELAY_SECONDS = 60          # 재시도 간격 = 이 값 × 시도 횟수
RESET_TOKEN_TTL = timedelta(hours=1)  # dashboard/lib/clinic/password-reset.ts 와 같아야 한다
MAX_IN_FLIGHT = 5
TICK_EVERY_SECONDS = 60.0
UNHANDLED_LOG_SECONDS = 3600.0
SHUTDOWN_GRACE_SECONDS = 20.0     # plist ExitTimeOut 보다 짧아야 한다

Handler = Callable[[Any, Dict[str, Any]], Optional[Dict[str, Any]]]


class TerminalFailure(Exception):
    """다시 시도해도 소용없는 실패."""


class Deferred(Exception):
    """지금은 못 하지만 실패가 아니다(예산·브랜드 락). 시도 횟수를 돌려주고 retry_at 에 다시 시도한다."""

    def __init__(self, reason: str, delay_seconds: float = 3600.0, kind: str = "") -> None:
        super().__init__(reason)
        self.reason = reason
        self.kind = kind
        self.delay_seconds = delay_seconds


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _timestamp(dt: datetime) -> str:
    # PostgREST or/and 필터 안에 넣기 안전하도록 + 없는 Z 표기.
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _secret_values(req: Dict[str, Any]) -> List[str]:
    payload = req.get("payload") or {}
    return [str(v) for k, v in payload.items() if str(k).lower() in tick._SECRET_KEYS and v]


def _scrub(text: str, req: Dict[str, Any]) -> str:
    for secret in _secret_values(req):
        text = text.replace(secret, "[redacted]")
    return text


def _without_secrets(req: Dict[str, Any]) -> Dict[str, Any]:
    payload = dict(req.get("payload") or {})
    for key in payload:
        if str(key).lower() in tick._SECRET_KEYS:
            payload[key] = None
    return payload


# ---------------------------------------------------------------------------
# queue
# ---------------------------------------------------------------------------


def _claimable_filter(now: datetime) -> str:
    """pending(재시도 시각 지남) 이거나, 선점한 지 15분 넘은 running."""
    stale_before = _timestamp(now - timedelta(minutes=STALE_CLAIM_MINUTES))
    at = _timestamp(now)
    return (
        f"(or(status.eq.pending,and(status.eq.running,claimed_at.lt.{stale_before})),"
        f"or(retry_at.is.null,retry_at.lte.{at}))"
    )


def claim_requests(
    db: Any, worker_id: str, limit: int = 5, exclude_ids: Iterable[str] = (),
) -> List[Dict[str, Any]]:
    """조건부 PATCH 로 선점한다. 행이 돌아온 쪽만 이긴 것이다. 두 일꾼이 같이 이길 수 없다.

    exclude_ids 는 이 일꾼이 지금 실행 중인 요청이다. 선점이 낡아 보여도 다시 가져가지 않는다.
    중간에 DB 가 실패하면 이미 이긴 행은 돌려준다(버리면 15분 뒤까지 아무도 처리하지 않는다).
    """
    kinds = sorted(HANDLERS)
    if not kinds or limit <= 0:
        return []
    now = _now()
    claimable = _claimable_filter(now)
    excluded = {str(rid) for rid in exclude_ids}
    candidates = db.select("ops_requests", {
        "select": "id,attempts", "kind": f"in.({','.join(kinds)})", "and": claimable,
        "order": "created_at", "limit": str(limit + len(excluded)),
    })
    claimed: List[Dict[str, Any]] = []
    for row in [r for r in candidates if str(r["id"]) not in excluded][:limit]:
        attempts = int(row.get("attempts") or 0)
        try:
            won = db.patch(
                "ops_requests",
                {"id": f"eq.{row['id']}", "attempts": f"eq.{attempts}", "and": claimable},
                {
                    "status": "running", "claimed_by": worker_id, "claimed_at": _timestamp(now),
                    "started_at": _timestamp(now), "attempts": attempts + 1, "retry_at": None,
                },
            )
        except Exception as exc:
            log(f"! 선점 중단(이미 잡은 {len(claimed)}건은 처리): {type(exc).__name__}")
            break
        claimed.extend(won)
    return claimed


def renew_claims(db: Any, worker_id: str, request_ids: Iterable[str]) -> None:
    """오래 걸리는 핸들러의 선점을 연장한다. 안 하면 15분 뒤 다른 일꾼이 가져간다."""
    ids = list(request_ids)
    if not ids:
        return
    db.patch(
        "ops_requests",
        {"id": f"in.({','.join(ids)})", "claimed_by": f"eq.{worker_id}", "status": "eq.running"},
        {"claimed_at": _timestamp(_now())},
    )


def _update_claimed(db: Any, req: Dict[str, Any], worker_id: str, data: Dict[str, Any]) -> None:
    rows = db.patch(
        "ops_requests",
        {"id": f"eq.{req['id']}", "claimed_by": f"eq.{worker_id}", "status": "eq.running"},
        data,
    )
    if not rows:
        log(f"! 요청 {req['id']}: 선점을 잃어 결과를 쓰지 않음")


def _finish(db: Any, req: Dict[str, Any], worker_id: str, status: str, result: Dict[str, Any]) -> None:
    _update_claimed(db, req, worker_id, {
        "status": status, "finished_at": _timestamp(_now()), "result": result,
        "payload": _without_secrets(req),
    })


def process_request(db: Any, worker_id: str, req: Dict[str, Any]) -> None:
    """선점한 요청 하나를 처리한다. DB 오류 말고는 예외를 밖으로 내보내지 않는다."""
    kind = str(req.get("kind") or "")
    slug = req.get("brand_slug")
    attempts = int(req.get("attempts") or 0)
    ops = tick.Ops(db)

    if attempts > MAX_ATTEMPTS:  # 마지막 시도 중 죽어서 재선점된 경우
        ops.event(slug, "request.exhausted", f"{kind}: 재시도 {MAX_ATTEMPTS}회 소진", level="error",
                  payload={"request_id": req.get("id")})
        if kind == "start_research":
            _research_fallback(db, req, "일꾼이 마지막 시도 중 멈춤")
        _finish(db, req, worker_id, "failed", {"error": "attempts_exhausted"})
        return

    handler = HANDLERS.get(kind)
    try:
        if handler is None:
            raise TerminalFailure(f"핸들러 없음: {kind}")
        result = handler(db, req) or {}
    except Deferred as exc:
        _update_claimed(db, req, worker_id, {
            "status": "pending", "claimed_by": None, "claimed_at": None,
            "attempts": max(0, attempts - 1),  # 실패가 아니므로 시도로 세지 않는다
            "retry_at": _timestamp(_now() + timedelta(seconds=exc.delay_seconds)),
            "result": {"deferred": exc.reason[:500], "deferred_kind": exc.kind},
        })
        return
    except Exception as exc:
        terminal = isinstance(exc, TerminalFailure) or attempts >= MAX_ATTEMPTS
        error = _scrub(f"{type(exc).__name__}: {exc}", req)[:1000]
        if not isinstance(exc, TerminalFailure):
            log(_scrub(traceback.format_exc(), req))
        ops.event(slug, "request.failed", f"{kind} 실패 ({attempts}/{MAX_ATTEMPTS}): {error}",
                  level="error" if terminal else "warn", payload={"request_id": req.get("id")})
        if terminal:
            if kind == "start_research":
                _research_fallback(db, req, error)
            _finish(db, req, worker_id, "failed", {"error": error})
        else:
            _update_claimed(db, req, worker_id, {
                "status": "pending", "claimed_by": None, "claimed_at": None,
                "retry_at": _timestamp(_now() + timedelta(seconds=RETRY_DELAY_SECONDS * attempts)),
                "result": {"error": error},
            })
        return
    _finish(db, req, worker_id, "done", result)


# ---------------------------------------------------------------------------
# handlers
# ---------------------------------------------------------------------------


def _token_expired(req: Dict[str, Any]) -> bool:
    created = tick.parse_ts(req.get("created_at"))
    return bool(created and _now() - created > RESET_TOKEN_TTL)


def handle_send_password_reset(_db: Any, req: Dict[str, Any]) -> Dict[str, Any]:
    payload = req.get("payload") or {}
    token, email = payload.get("token"), payload.get("email")
    if not token or not email:
        raise TerminalFailure("토큰 또는 이메일 없음")
    if _token_expired(req):  # 일꾼이 멈췄다 돌아온 경우 — 죽은 링크를 보내지 않는다
        raise TerminalFailure("토큰 만료")
    base = os.environ.get("CLINIC_APP_URL", "").strip().rstrip("/")
    if not base:
        raise RuntimeError("CLINIC_APP_URL 미설정")
    url = f"{base}/reset-password?token={quote(str(token), safe='')}"
    if not notify.send_customer_mail(str(email), "password_reset", {"url": url}):
        raise RuntimeError("메일 발송 실패")
    return {"mailed": True}


# budget_guard.can_start 용 예약액 = 조사 비용 상한($5). 실측 $2.01·$3.98. 하루 승인 전 몫 $10 이면 조사 2곳까지 예약된다.
RESEARCH_ESTIMATE_USD = research.RESEARCH_COST_CAP_USD
RESEARCH_DEFER_SECONDS = 3600.0
RESEARCH_LOCK_DEFER_SECONDS = 120.0
RESEARCH_BUSY_DEFER_SECONDS = 60.0
RESEARCH_DEFERRED_EVENT = "research.budget_deferred"
# 조사는 한 번에 하나만 돈다. 예산 검사와 원장 기록 사이에 다른 조사가 끼지 않아 상한이 정확하고,
# 가입이 몰려도 일꾼 칸(MAX_IN_FLIGHT)을 다 차지해 재설정 메일·콘텐츠 같은 다른 요청을 막지 못한다.
_research_slot = threading.BoundedSemaphore(1)
_research_alert_lock = threading.Lock()
ONBOARDING_COLUMNS = "brand_slug,status,version"


def _onboarding_row(db: Any, slug: str) -> Optional[Dict[str, Any]]:
    rows = db.select("brand_onboarding", {"brand_slug": f"eq.{slug}", "select": ONBOARDING_COLUMNS})
    return rows[0] if rows else None


def _move_onboarding(
    db: Any, slug: str, from_statuses: List[str], data: Dict[str, Any],
) -> bool:
    """status·version 조건부 PATCH — 고객이 이미 제출했거나 다른 곳에서 바뀌었으면 쓰지 않는다."""
    row = _onboarding_row(db, slug)
    if not row or row.get("status") not in from_statuses:
        return False
    version = int(row.get("version") or 1)
    won = db.patch(
        "brand_onboarding",
        {"brand_slug": f"eq.{slug}", "version": f"eq.{version}",
         "status": f"in.({','.join(from_statuses)})"},
        {**data, "version": version + 1},
    )
    if won and data.get("status"):
        _sync_next_action(db, slug, str(data["status"]))
    return bool(won)


def _sync_next_action(db: Any, slug: str, status: str) -> None:
    """상태를 바꾼 곳에서 상태판의 다음 동작도 같이 맞춘다(tick 을 기다리면 한 단계 늦게 보인다)."""
    code, note = tick.next_action_for(status)
    try:
        db.patch("brand_ops", {"brand_slug": f"eq.{slug}"},
                 {"next_action": code, "next_action_note": note, "next_action_at": None})
    except Exception as exc:  # 다음 tick 이 맞춘다
        log(f"! {slug}: next_action 갱신 실패: {type(exc).__name__}")


def _move_with_retry(
    db: Any, slug: str, from_statuses: List[str], data: Dict[str, Any], tries: int = 4,
) -> str:
    """"moved" | "moved_on"(이미 다른 상태로 넘어감 — 덮어쓰지 않음) | "conflict"(계속 버전 경합)."""
    for _ in range(tries):
        row = _onboarding_row(db, slug)
        if not row or row.get("status") not in from_statuses:
            return "moved_on"
        if _move_onboarding(db, slug, from_statuses, data):
            return "moved"
    return "conflict"


def _reusable_research(slug: str, req: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """이 요청이 만든(요청 생성 이후) 가장 최근의 유효한 research_*.json. 재과금 방지용."""
    created = tick.parse_ts(req.get("created_at"))
    for path in sorted((research.BRANDS_DIR / slug / "intake").glob("research_*.json"), reverse=True):
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
            made = tick.parse_ts(record.get("generated_at"))
            if created and (made is None or made < created):
                continue
            return research._validate_payload(record["research"])
        except Exception:
            continue
    return None


def handle_start_research(db: Any, req: Dict[str, Any]) -> Dict[str, Any]:
    """가입 직후 공개정보 조사. 3번 실패하면 research_failed 로 멈추지 않고 빈 조사로 고객 확인을 연다."""
    slug = str(req.get("brand_slug") or "")
    payload = req.get("payload") or {}
    name = str(payload.get("display_name") or "").strip()
    url = str(payload.get("website_url") or "").strip()
    if not research.SLUG_RE.fullmatch(slug) or not name:
        raise TerminalFailure("slug 또는 병원 이름 없음")
    attempts = int(req.get("attempts") or 0)
    ops = tick.Ops(db)

    row = _onboarding_row(db, slug)
    if row is None:
        raise TerminalFailure(f"brand_onboarding 행 없음: {slug}")
    if row.get("status") not in ("created", "researching"):
        return {"skipped": f"status={row.get('status')}"}  # 이미 처리됨 — 다시 돈을 쓰지 않는다

    if not _research_slot.acquire(blocking=False):
        raise Deferred("다른 병원 조사가 진행 중", RESEARCH_BUSY_DEFER_SECONDS, "concurrency")
    try:
        return _run_research(db, req, slug, name, url, attempts, ops)
    finally:
        _research_slot.release()


def _research_fallback(db: Any, req: Dict[str, Any], failure: str) -> None:
    """조사 요청이 끝내 실패했다. 고객이 '조사 중'에 갇히지 않게 확인 화면을 연다. 예외를 던지지 않는다.

    created·researching 일 때만 쓴다. 고객이 이미 다음 단계로 갔으면 아무것도 바꾸지 않는다.
    앞선 시도가 돈을 쓰고 저장한 조사가 있으면 빈 조사 대신 그것을 쓴다.
    """
    slug = str(req.get("brand_slug") or "")
    if not research.SLUG_RE.fullmatch(slug):
        return
    try:
        found = _reusable_research(slug, req)
        if found is not None:
            found.pop("browser_targets", None)
            data = {"status": "awaiting_customer", "business_type": found.get("business_type"),
                    "research": found, "research_error": None}
        else:
            data = {"status": "awaiting_customer", "research": {},
                    "research_error": f"자동 조사 실패: {failure}"[:500]}
        outcome = _move_with_retry(db, slug, ["researching", "created"], data)
    except Exception as exc:
        log(f"! {slug}: 조사 실패 처리 중 오류: {type(exc).__name__}")
        notify.alert_operator(f"[클리닉 오토] 온보딩 전환 실패: {slug}", f"조사 실패 후 고객 확인을 열지 못함({type(exc).__name__}). 수동 확인 필요.")
        return
    if outcome == "conflict":
        notify.alert_operator(f"[클리닉 오토] 온보딩 전환 실패: {slug}", "조사 실패 후 고객 확인을 열지 못함(버전 경합). 수동 확인 필요.")
    elif outcome == "moved" and found is None:
        notify.alert_operator(f"[클리닉 오토] 자동 조사 실패: {slug}", f"빈 조사로 고객 확인을 엽니다. {failure}"[:800])


def _alert_research_deferred(ops: Any, slug: str, reason: str) -> None:
    """예산으로 조사를 미룰 때 운영자에게 알린다. 가입이 몰려도 하루 한 번이다."""
    kind = f"{RESEARCH_DEFERRED_EVENT}:{tick.kst_day(_now())}"
    with _research_alert_lock:
        if ops.db.select("ops_events", {"select": "kind", "kind": f"eq.{kind}", "limit": "1"}):
            return
        if notify.alert_operator("[클리닉 오토] 사전 조사 보류", f"예산 상한으로 조사를 미룹니다. 처음 막힌 병원: {slug}. {reason}"):
            ops.event(slug, kind, f"사전 조사 보류: {reason}", level="warn")


def _run_research(
    db: Any, req: Dict[str, Any], slug: str, name: str, url: str, attempts: int, ops: Any,
) -> Dict[str, Any]:
    allowed, reason = budget_guard.can_start_unapproved(db, slug, RESEARCH_ESTIMATE_USD, _now())
    if not allowed:
        _alert_research_deferred(ops, slug, reason)
        raise Deferred(f"예산: {reason}", RESEARCH_DEFER_SECONDS, "budget")

    brand_dir = clinic_data_dir() / slug
    brand_dir.mkdir(parents=True, exist_ok=True)
    with _brand_lock(str(brand_dir)) as acquired:
        if not acquired:
            raise Deferred("다른 작업이 이 병원을 처리 중", RESEARCH_LOCK_DEFER_SECONDS, "lock")
        _move_onboarding(db, slug, ["created", "researching"], {
            "status": "researching", "research_started_at": _timestamp(_now()),
        })
        started = time.monotonic()
        cost = 0.0
        failure = ""
        found = _reusable_research(slug, req)  # 앞선 시도가 돈을 쓰고 저장까지 했으면 다시 부르지 않는다
        if found is None:
            try:
                found, cost = research.call_research_api(research.make_client(), name, url, [])
            except research.ResearchCostCapError as exc:
                # 다시 해도 같은 돈을 쓴다. 재시도 없이 바로 빈 조사로 고객 확인을 연다.
                cost, failure = exc.cost, _scrub(str(exc), req)[:400]
                attempts = MAX_ATTEMPTS
            except research.ResearchError as exc:
                cost, failure = exc.cost, _scrub(str(exc), req)[:400]
            except Exception as exc:  # 클라이언트 생성 등 — 비용 0
                failure = f"{type(exc).__name__}: {str(exc)[:300]}"
            if found is not None:  # 결과를 먼저 디스크에 남긴다 — 이후 DB 실패가 재조사를 부르지 않게
                try:
                    research.write_artifacts(slug, name, dict(found), cost, time.monotonic() - started)
                except Exception as exc:
                    log(f"! 조사 결과 파일 저장 실패: {type(exc).__name__}")
            try:
                budget_guard.record_spend(db, slug, "research", cost)
            except Exception as exc:
                notify.alert_operator(
                    f"[클리닉 오토] 비용 원장 기록 실패: {slug}",
                    f"사전 조사 ${cost:.4f} 를 원장에 못 남김: {type(exc).__name__}")

        if found is not None:
            found.pop("browser_targets", None)  # 대시보드 스키마는 strict — 파일 산출물에만 둔다
            outcome = _move_with_retry(db, slug, ["researching"], {
                "status": "awaiting_customer", "business_type": found["business_type"],
                "research": found, "research_error": None,
            })
            if outcome == "conflict":  # 결과는 파일에 있다 — 재시도가 파일을 재사용한다
                raise RuntimeError("온보딩 상태 갱신이 버전 경합으로 실패")
            return {"researched": True, "moved": outcome == "moved", "outcome": outcome,
                    "cost_usd": round(cost, 4)}

    if attempts < MAX_ATTEMPTS:
        raise RuntimeError(f"사전 조사 실패: {failure}")  # 일꾼 재시도 경로
    # 마지막 시도도 실패 — 고객이 막히지 않게 빈 조사로 확인 화면을 연다. 사유는 research_error 에 남긴다.
    outcome = _move_with_retry(db, slug, ["researching", "created"], {
        "status": "awaiting_customer", "research": {},
        "research_error": f"자동 조사 실패: {failure}"[:500],
    })
    if outcome == "conflict":
        notify.alert_operator(f"[클리닉 오토] 온보딩 전환 실패: {slug}", "빈 조사로 고객 확인을 열지 못함(버전 경합). 수동 확인 필요.")
        raise RuntimeError("온보딩 상태 갱신이 버전 경합으로 실패")
    notify.alert_operator(f"[클리닉 오토] 자동 조사 실패: {slug}", f"3회 실패로 빈 조사로 고객 확인을 엽니다. {failure}")
    return {"researched": False, "fallback_empty": True, "error": failure}


RELEASE_LOCK_DEFER_SECONDS = 120.0


def handle_release_hold(db: Any, req: Dict[str, Any]) -> Dict[str, Any]:
    """공개 게이트에 걸린 run 을 사람이 공개(publish, 기본)·폐기(discard)하거나 다시 점검(recheck)한다."""
    slug = str(req.get("brand_slug") or "")
    action = str((req.get("payload") or {}).get("action") or "publish")
    if action not in ("publish", "discard", "recheck"):
        raise TerminalFailure(f"모르는 action: {action}")
    views = tick.World(db, only=slug).views
    if not views:
        raise TerminalFailure(f"병원 없음: {slug}")
    with _brand_lock(views[0].brand_dir) as acquired:
        if not acquired:
            raise Deferred("다른 작업이 이 병원을 처리 중", RELEASE_LOCK_DEFER_SECONDS, "lock")
        view = tick.World(db, only=slug).views[0]  # 잠금을 잡는 동안 바뀌었을 수 있다
        if action in ("recheck", "publish") and tick.is_engine_hold(view):
            # 엔진이 빠진 run 은 04~06 도 돌지 않았다. 공개·재점검 대신 재개·일부 엔진 발행(run_audit)을 쓴다.
            raise TerminalFailure("엔진 실패 보류 — '실패 엔진만 재개'·'성공 엔진으로 발행'·'폐기' 중에서 고르세요")
        if action == "recheck":
            if not tick.is_held(view):
                return {"skipped": f"status={view.status}"}
            run_id = str(view.ops.get("last_audit_run_id") or "")
            if not run_id:
                raise TerminalFailure("다시 점검할 run 이 없음 — 폐기만 할 수 있음")
            passed = tick.gate_locked(tick.Ops(db), view, run_id, "상태판 요청(재점검)")
            return {"rechecked": run_id, "passed": bool(passed)}
        if action == "publish" and tick.is_held(view) and not view.ops.get("last_audit_run_id"):
            raise TerminalFailure("공개할 run 이 없음 — 폐기만 할 수 있음")
        return tick.release_hold(tick.Ops(db), view, action)


CONTENT_BATCH_TIMEOUT_S = 45 * 60
CONTENT_DEFER_SECONDS = tick.CONTENT_RETRY_HOURS * 3600.0
# 고칠 수 있는 원인으로 멈춘 경우. 이 달을 닫지 않고 쿨다운 뒤 다시 시도한다.
CONTENT_RETRIABLE_HOLDS = frozenset({
    "budget_cap", "medical_judge_unavailable", "factbook_unconfirmed", "no_diagnosis", "unpriced_model",
})
CONTENT_SLOTS = 8
CONTENT_LOCK_DEFER_SECONDS = 120.0
CONTENT_MONTH_RE = re.compile(r"\d{4}-(0[1-9]|1[0-2])")
CONTENT_MAILED_EVENT = "content.mailed"
CONTENT_HELD_EVENT = "content.held"


def _run_batch_script(args: List[str], timeout: int) -> Tuple[int, str, str]:
    """(종료 코드, stdout, stderr). stdout 전체가 필요해 tick.run_cmd(뒤 12줄만)를 쓰지 않는다."""
    try:
        proc = subprocess.run(args, cwd=tick.DASHBOARD_DIR, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return -1, "", f"타임아웃 {timeout}s"
    return proc.returncode, proc.stdout or "", proc.stderr or ""


def _content_paid_work_remains(db: Any, slug: str, month: str) -> bool:
    """8칸이 모두 찼으면 공개·메일 재시도뿐이라 돈이 들지 않는다. 못 읽으면 남았다고 본다."""
    try:
        rows = db.select("content_items", {
            "select": "status,version,qa_passed_version,visible_at",
            "brand_slug": f"eq.{slug}", "batch_month": f"eq.{month}",
        })
    except Exception as exc:
        log(f"! {slug}: 콘텐츠 행을 못 읽음: {type(exc).__name__}")
        return True
    filled = sum(
        1 for row in rows
        if (row.get("status") == "cancelled" and row.get("visible_at"))
        or (row.get("status") != "cancelled" and row.get("qa_passed_version") == row.get("version"))
    )
    return filled < CONTENT_SLOTS


def _batch_result(stdout: str) -> Optional[Dict[str, Any]]:
    """스크립트의 마지막 줄 JSON."""
    for line in reversed(stdout.strip().splitlines()):
        try:
            parsed = json.loads(line)
        except ValueError:
            continue
        if isinstance(parsed, dict) and "holdReason" in parsed:
            return parsed
    return None


def _charge_cost_files(db: Any, slug: str, name: str, folder: Path) -> None:
    """남은 비용 파일을 원장에 옮긴다. 정상 종료가 아니면 진행 중이던 호출의 예약액까지 잡는다(과소 청구보다 낫다)."""
    for path in sorted(folder.glob("cost_*.json")):
        try:
            state = json.loads(path.read_text(encoding="utf-8"))
            cost = float(state.get("cost_usd") or 0.0)
            if not state.get("finished"):
                cost += float(state.get("in_flight_usd") or 0.0)
        except (OSError, ValueError, AttributeError) as exc:
            notify.alert_operator(f"[클리닉 오토] 콘텐츠 비용 파일 손상: {slug}", f"{path.name}: {type(exc).__name__}")
            continue
        try:
            budget_guard.record_spend(db, slug, "content", cost)
        except Exception as exc:  # 파일을 남겨 다음 시도가 다시 옮긴다
            notify.alert_operator(
                f"[클리닉 오토] 비용 원장 기록 실패: {name}",
                f"콘텐츠 ${cost:.4f} 를 원장에 못 남김: {type(exc).__name__}")
            continue
        path.unlink(missing_ok=True)


def _hold_content(ops: Any, slug: str, name: str, month: str, reason: str, detail: str = "") -> None:
    """이 달 콘텐츠만 숨긴다(진단 공개는 그대로). 같은 사유는 달마다 한 번만 알린다."""
    ops.db.patch("brand_ops", {"brand_slug": f"eq.{slug}"}, {"content_hold_reason": reason})
    kind = f"{CONTENT_HELD_EVENT}:{month}:{reason}"
    if tick._event_exists(ops, slug, kind):
        return
    ops.event(slug, kind, f"{month} 콘텐츠 보류: {reason} {detail}".strip(), level="warn", payload={"month": month})
    notify.alert_operator(f"[클리닉 오토] {month} 콘텐츠 보류: {name}", f"사유: {reason}\n{detail}".strip())


def _mail_content_ready(ops: Any, slug: str, name: str, month: str) -> None:
    """달마다 한 번. 못 보내면 예외로 올려 요청을 재시도한다(재실행은 비용이 들지 않는다)."""
    kind = f"{CONTENT_MAILED_EVENT}:{month}"
    if tick._event_exists(ops, slug, kind):
        return
    base = os.environ.get("CLINIC_APP_URL", "").strip().rstrip("/")
    if not base:
        raise RuntimeError("CLINIC_APP_URL 미설정")
    rows = ops.db.select("accounts", {"select": "email", "brand_slug": f"eq.{slug}", "limit": "1"})
    email = str(rows[0].get("email") or "") if rows else ""
    if not email:
        raise RuntimeError("고객 계정 메일 없음")
    if not notify.send_customer_mail(email, "content_ready", {"clinic_name": name, "url": f"{base}/{slug}/content"}):
        raise RuntimeError("메일 발송 실패")
    ops.event(slug, kind, f"{month} 콘텐츠 준비 메일 보냄", level="action", payload={"month": month})


def handle_generate_content(db: Any, req: Dict[str, Any]) -> Dict[str, Any]:
    """월간 콘텐츠 일괄 생성. 멱등이라 재시도·재선점되어도 빠진 글만 만든다."""
    slug = str(req.get("brand_slug") or "")
    month = str((req.get("payload") or {}).get("month") or "")
    if not research.SLUG_RE.fullmatch(slug) or not CONTENT_MONTH_RE.fullmatch(month):
        raise TerminalFailure("slug 또는 month 형식 오류")
    if month != tick.kst_month(_now()):  # 예산으로 밀리다 달이 바뀐 요청. 새 달은 새 요청이 맡는다.
        return {"skipped": f"지난 달 요청 {month}"}
    ops = tick.Ops(db)
    rows = db.select("brand_onboarding", {"brand_slug": f"eq.{slug}", "select": "display_name"})
    name = str(rows[0].get("display_name") or slug) if rows else slug

    folder = clinic_data_dir() / slug / "content_batch"
    folder.mkdir(parents=True, exist_ok=True)
    with _brand_lock(str(clinic_data_dir() / slug)) as acquired:
        if not acquired:
            raise Deferred("다른 작업이 이 병원을 처리 중", CONTENT_LOCK_DEFER_SECONDS, "lock")
        _charge_cost_files(db, slug, name, folder)  # 지난 시도가 죽으며 남긴 비용. 예산 판단 전에 반영한다
        budget = 0.0  # 유료 작업이 남지 않았으면 예산과 무관하게 돈다(공개·메일 재시도)
        if _content_paid_work_remains(db, slug, month):
            budget = budget_guard.content_batch_left_usd(db, slug, _now())
            allowed, reason = budget_guard.can_start(db, slug, budget, _now())
            if budget <= 0:
                allowed, reason = False, f"이번 달 일괄 생성 상한 ${budget_guard.CONTENT_BATCH_CAP_USD:g} 소진"
            if not allowed:
                _hold_content(ops, slug, name, month, "budget_cap", reason)
                raise Deferred(f"예산: {reason}", CONTENT_DEFER_SECONDS, "budget")
        cost_file = folder / f"cost_{uuid.uuid4().hex}.json"
        code, stdout, stderr = _run_batch_script(
            ["npx", "tsx", "scripts/clinic-content-batch.ts", "--brand", slug, "--month", month,
             "--budget-usd", f"{budget:.4f}", "--cost-file", str(cost_file),
             "--max-seconds", str(CONTENT_BATCH_TIMEOUT_S - 60)],
            CONTENT_BATCH_TIMEOUT_S,
        )
        _charge_cost_files(db, slug, name, folder)

    result = _batch_result(stdout) if code == 0 else None
    if result is None:
        detail = _scrub(tick.tail(stderr or stdout, 6), req)[:600]
        if int(req.get("attempts") or 0) >= MAX_ATTEMPTS:
            _hold_content(ops, slug, name, month, "generation_failed", detail)
        raise RuntimeError(f"콘텐츠 일괄 생성 실패(종료 코드 {code}): {detail}")

    hold = result.get("holdReason")
    if hold:
        _hold_content(ops, slug, name, month, str(hold), f"통과 부족 {result.get('shortfall')}건")
    if hold in CONTENT_RETRIABLE_HOLDS:
        raise Deferred(f"콘텐츠 보류: {hold}", CONTENT_DEFER_SECONDS, "content_retry")
    # 끝났거나(공개·공개 대기) 후보가 모자라 이 달은 더 할 수 없다. 이제서야 이 달을 닫는다.
    db.patch("brand_ops", {"brand_slug": f"eq.{slug}"}, {"last_content_batch_at": _timestamp(_now())})
    if result.get("visible"):
        _mail_content_ready(ops, slug, name, month)
    return {key: result.get(key) for key in ("visible", "holdReason", "shortfall", "replaced", "costUsd")}


INQUIRY_DEFER_SECONDS = 3600.0
INQUIRY_LOCK_DEFER_SECONDS = 120.0


def handle_process_inquiries(db: Any, req: Dict[str, Any]) -> Dict[str, Any]:
    """마스킹된 문의 글을 요약하고 글을 지운다. 요약 실패는 예외가 아니다 — 글을 지우고 파일 없는 경로로 이어간다."""
    slug = str(req.get("brand_slug") or "")
    upload_id = str((req.get("payload") or {}).get("upload_id") or "")
    if not research.SLUG_RE.fullmatch(slug) or not upload_id:
        raise TerminalFailure("slug 또는 upload_id 없음")
    ops = tick.Ops(db)

    rows = db.select("inquiry_uploads", {"id": f"eq.{upload_id}", "select": "id,brand_slug,status"})
    if not rows or str(rows[0].get("brand_slug")) != slug:  # 없거나 다른 병원의 건 — 건드리지 않는다
        return {"processed": False, "skipped": "업로드 없음"}
    if rows[0].get("status") not in ("pending", "processing"):
        return {"processed": False, "skipped": f"status={rows[0].get('status')}"}

    flag = db.select("brand_ops", {"brand_slug": f"eq.{slug}", "select": "inquiry_enabled"})
    if not flag or flag[0].get("inquiry_enabled") is not True:  # 방어: 라우트가 막았어야 하는 건
        inquiry_summary.fail_upload(db, upload_id, "inquiry_disabled")
        return {"processed": False, "error": "inquiry_disabled"}

    allowed, reason = budget_guard.can_start(db, slug, inquiry_summary.ESTIMATE_USD, _now())
    if not allowed:  # 글은 남겨 둔다. 24시간 안에 못 하면 tick 이 지운다
        raise Deferred(f"예산: {reason}", INQUIRY_DEFER_SECONDS, "budget")

    brand_dir = clinic_data_dir() / slug
    brand_dir.mkdir(parents=True, exist_ok=True)
    with _brand_lock(str(brand_dir)) as acquired:
        if not acquired:
            raise Deferred("다른 작업이 이 병원을 처리 중", INQUIRY_LOCK_DEFER_SECONDS, "lock")
        ok = inquiry_summary.process_upload(db, upload_id)

    state = db.select("inquiry_uploads", {"id": f"eq.{upload_id}", "select": "row_count,error"})
    info = state[0] if state else {}
    if ok:
        ops.event(slug, "inquiry.done", "문의 요약 완료 — 질문 생성에 반영", level="action",
                  payload={"upload_id": upload_id, "rows": info.get("row_count")})
        return {"processed": True, "rows": info.get("row_count")}
    error = str(info.get("error") or "summary_failed")
    ops.event(slug, "inquiry.failed", f"문의 요약 실패({error}) — 글 삭제, 파일 없이 진행", level="warn",
              payload={"upload_id": upload_id})
    inquiry_summary.mail_inquiry_failed(db, slug)
    return {"processed": False, "error": error}


HANDLERS: Dict[str, Handler] = {
    "send_password_reset": handle_send_password_reset,
    "start_research": handle_start_research,
    "release_hold": handle_release_hold,
    "generate_content": handle_generate_content,
    "process_inquiries": handle_process_inquiries,
}


def log_unhandled(db: Any, last_logged: Dict[str, float], now_monotonic: float) -> None:
    """핸들러가 아직 없는 종류의 대기 건을 종류별로 시간당 한 번만 알린다."""
    kinds = sorted(tick.WORKER_REQUEST_KINDS - set(HANDLERS))
    if not kinds:
        return
    rows = db.select("ops_requests", {
        "select": "kind", "status": "eq.pending", "kind": f"in.({','.join(kinds)})",
    })
    counts: Dict[str, int] = {}
    for row in rows:
        counts[str(row.get("kind"))] = counts.get(str(row.get("kind")), 0) + 1
    for kind, count in sorted(counts.items()):
        if now_monotonic - last_logged.get(kind, float("-inf")) >= UNHANDLED_LOG_SECONDS:
            last_logged[kind] = now_monotonic
            log(f"· 핸들러 없는 요청 대기 중: {kind} {count}건")


# ---------------------------------------------------------------------------
# loop
# ---------------------------------------------------------------------------


def beat(db: Any, worker_id: str) -> None:
    db.upsert("worker_heartbeat", [{"worker_id": worker_id, "last_seen_at": _timestamp(_now())}],
              on_conflict="worker_id")


def default_worker_id() -> str:
    return f"{socket.gethostname()}:{os.getpid()}"


def _safely(what: str, fn: Callable[[], Any]) -> Any:
    try:
        return fn()
    except Exception as exc:
        log(f"! {what} 실패: {type(exc).__name__}: {str(exc)[:300]}")
        return None


def _wait(seconds: float, stop: Callable[[], bool]) -> None:
    deadline = time.monotonic() + seconds
    while True:
        left = deadline - time.monotonic()
        if left <= 0 or stop():
            return
        time.sleep(min(left, 0.25))


def run_loop(
    db: Any, *, poll_seconds: float = 5.0, stop: Callable[[], bool],
    worker_id: Optional[str] = None, tick_fn: Optional[Callable[[], Any]] = None,
    tick_every: float = TICK_EVERY_SECONDS, shutdown_grace: float = SHUTDOWN_GRACE_SECONDS,
) -> None:
    wid = worker_id or default_worker_id()
    heartbeat_id = wid.split(":", 1)[0]  # 재시작해도 행이 늘지 않게 프로세스 번호는 뺀다
    run_tick = tick_fn or (lambda: tick.run_pass(db, quiet=True))
    in_flight: Dict[str, threading.Thread] = {}
    tick_thread: Optional[threading.Thread] = None
    next_tick = 0.0
    unhandled_logged: Dict[str, float] = {}

    def run_request(req: Dict[str, Any]) -> None:
        # 여기서 로그에 넣는 것은 예외 종류뿐 — DB 오류 문구에 페이로드가 섞일 수 있다.
        try:
            process_request(db, wid, req)
        except Exception as exc:
            log(f"! 요청 {req.get('id')} 처리 기록 실패: {type(exc).__name__} — 15분 뒤 재선점")

    log(f"일꾼 시작 {wid}")
    while not stop():
        for rid in [rid for rid, t in in_flight.items() if not t.is_alive()]:
            del in_flight[rid]

        mono = time.monotonic()
        if mono >= next_tick:
            next_tick = mono + tick_every
            _safely("heartbeat", lambda: beat(db, heartbeat_id))
            _safely("대기 건 확인", lambda: log_unhandled(db, unhandled_logged, mono))
            if tick_thread is None or not tick_thread.is_alive():
                tick_thread = threading.Thread(
                    target=_safely, args=("tick", run_tick), name="ops-tick", daemon=True)
                tick_thread.start()

        # 선점 전에 먼저 연장한다. 잠자기·긴 장애 뒤에는 살아 있는 요청의 선점도 15분을 넘겨 있다.
        # 연장을 못 했으면 이번 바퀴는 선점하지 않는다(대개 DB 장애라 어차피 실패한다).
        renewed = True
        if in_flight:
            renewed = _safely("선점 연장", lambda: renew_claims(db, wid, list(in_flight)) or True) is True
        claimed: List[Dict[str, Any]] = []
        if renewed:
            capacity = MAX_IN_FLIGHT - len(in_flight)
            running = list(in_flight)
            claimed = _safely(
                "대기열 선점", lambda: claim_requests(db, wid, capacity, exclude_ids=running)) or []
        for req in claimed:
            if str(req["id"]) in in_flight:  # 같은 요청을 두 번 실행하지 않는다
                continue
            thread = threading.Thread(target=run_request, args=(req,), daemon=True,
                                      name=f"ops-request-{req.get('id')}")
            in_flight[str(req["id"])] = thread
            thread.start()

        _wait(poll_seconds, stop)

    # 처리 중인 요청은 잠깐 기다린다. 못 끝난 것은 15분 뒤 재선점된다.
    deadline = time.monotonic() + shutdown_grace
    for thread in in_flight.values():
        thread.join(max(0.0, deadline - time.monotonic()))
    log("일꾼 종료")


def install_signal_handlers() -> threading.Event:
    """SIGTERM·SIGINT 를 받으면 켜지는 이벤트. launchd 재시작이 깔끔히 끝나게 한다."""
    stop_event = threading.Event()

    def on_signal(_signum: int, _frame: Any) -> None:
        stop_event.set()

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    return stop_event


def main() -> int:
    stop_event = install_signal_handlers()
    db = OpsDb()
    run_loop(db, stop=stop_event.is_set)
    return 0


if __name__ == "__main__":
    sys.exit(main())
