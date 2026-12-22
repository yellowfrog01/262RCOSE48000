"""ops.tick — 고객사 운영 일꾼.

상시 일꾼(ops/worker.py)이 60초마다, launchd 가 매시간(백업) 부른다. 동시에 한 번만 돈다.
Supabase 의 brand_onboarding · brand_ops · ops_requests 를
읽어 브랜드별 "다음 일"을 실행하고, 결과를 ops_events 와 brand_ops.next_action 에
남긴다. 상태판(dashboard 루트 화면, admin 전용)은 그 값을 그대로 보여준다.

    PYTHONPATH=. .venv/bin/python3 -m ops.tick              # 전체 브랜드 1 tick
    PYTHONPATH=. .venv/bin/python3 -m ops.tick --brand x    # 한 브랜드만
    PYTHONPATH=. .venv/bin/python3 -m ops.tick --dry-run    # 실행 없이 계획만 출력
    PYTHONPATH=. .venv/bin/python3 -m ops.tick --digest     # 아침 요약(알림·메일)

상태 → 자동 동작 (docs/architecture/ops_loop.md 의 표와 같아야 한다)

  created/researching     기다림 (onboard.ts 가 research 를 돌린다)
  research_failed         사람: 조사 재시도
  awaiting_customer       기다림. 48h 넘으면 사람: 리마인드 카톡
  submitted               사람: 측정 설계 확정 (/<slug>/onboarding/confirm). 고객 제출은 이제 자동 설계로
                          바로 generating 으로 가므로, 예전 행만 여기 머문다
  operator_confirming     사람: 측정 설계 확정
  generating              자동: onboard-generate.ts (팩트북·config·02·DB 시드)
  prompts_review          고객이 '확인' 버튼을 눌러야 audit_ready, 시간이 지나도 안 넘어감. 2·5일 재촉 메일, 7일 운영자 알림
  audit_ready/auditing    자동: 로컬에 미발행 run 이 있으면 파싱·집계만, 없으면 측정(03)부터 → gate
  gate                    자동: 공개 게이트(ops/gate.py). 통과 → 발행(07) → live + 결과 메일. 걸리면 held.
                          일꾼이 여기서 죽으면 다시 재지 않고 last_audit_run_id 로 평가부터 잇는다
  held                    사람: 공개 또는 폐기(release_hold 요청). 자동 측정·재알림 없음
  live                    cycle_enabled 이고 next_audit_at 이 지났으면 재측정 → 게이트 → 발행.
                          재측정 중에도 live 를 유지하고, 걸리면 held(고객은 지난 발행본을 계속 본다)

사람이 하는 일은 상태판 버튼(ops_requests)으로만 들어온다. 유료 단계는
audit_pipeline.run 의 체크포인트·비용 게이트·brand lock 을 그대로 쓴다.
"""
from __future__ import annotations

import argparse
import contextlib
import csv
import fcntl
import json
import math
import os
import re
import subprocess
import sys
import traceback
import unicodedata
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple

from audit_pipeline import run as audit_run
from common.paths import clinic_data_dir
from common.proc import log
from ops import budget_guard, engine_preflight, gate, inquiry_summary, notify, site_cycle
from ops.db import OpsDb
from pipeline.run_paths import resolve_run_dir
from tech_audit._config import get as cfg_get

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BRANDS_DIR = str(clinic_data_dir())
DASHBOARD_DIR = os.path.join(REPO_ROOT, "dashboard")
LOCK_PATH = os.path.join(REPO_ROOT, "ops", ".tick.lock")
DASHBOARD_URL = os.environ.get("OPS_DASHBOARD_URL", "")


def dashboard_link(path: str = "") -> str:
    """대시보드 URL. OPS_DASHBOARD_URL 이 비어 있으면 깨진 상대 링크 대신 빈 문자열."""
    base = (DASHBOARD_URL or "").rstrip("/")
    return f"{base}/{path.lstrip('/')}" if base else ""


def _with_link(text: str, path: str) -> str:
    link = dashboard_link(path)
    return f"{text} ({link})" if link else text

REMIND_AFTER_HOURS = 48           # 고객 답변 없이 이만큼 지나면 리마인드 필요
MAX_CONSECUTIVE_FAILURES = 3      # 이만큼 연속 실패하면 blocked (사람이 unblock)
RETRY_BACKOFF_HOURS = 1.0         # 실패 뒤 자동 재시도 간격. 60초 일꾼이 유료 단계를 연달아 치지 않게 한다
GENERATE_TIMEOUT_S = 1800
EXPORT_TIMEOUT_S = 300
PUBLISH_TIMEOUT_S = 1800

# 상태판이 "사람이 해야 할 일"로 표시하는 next_action 코드 —
# dashboard/lib/ops/contracts.ts HUMAN_ACTIONS 와 같아야 한다.
BUDGET_BLOCKED = "budget_blocked"
GENERATE_BUDGET_USD = 2.0         # 02 --budget-usd 하드캡. 후보 60개 실측은 45콜 $0.48
GENERATE_ESTIMATE_USD = GENERATE_BUDGET_USD  # 상한까지 쓸 수 있으므로 그만큼 잡아 둔다
# 30문항 x 2회 x 3엔진 = 180콜(max_calls 기본값). 비어 있으면 config 에 켜진 엔진 전부가 돌아 계획이 틀어진다.
# 0024 의 brand_ops.engines 기본값과 같다.
CLINIC_ENGINES = "openai,gemini,searchapi"
PROMPTS_MAILED_EVENT = "prompts_ready.mailed"
PROMPTS_MAIL_FAILED_EVENT = "generate.mail_failed"
# 질문 확인 대기 재촉. 기준 시각은 prompts_review_started_at. 아무것도 자동으로 넘어가지 않는다.
PROMPTS_REMINDER_STAGES = (  # (event kind, 경과 시간) — 오름차순
    ("prompts_reminder.day2", 2 * 24),
    ("prompts_reminder.day5", 5 * 24),
)
PROMPTS_REMINDER_MAIL_FAILED_EVENT = "prompts_reminder.mail_failed"
PROMPTS_STALE_ALERT_EVENT = "prompts_review.stale_alert"
PROMPTS_STALE_ALERT_HOURS = 7 * 24
EXPECTED_PROMPT_COUNT = 30        # dashboard/lib/onboarding/prompt-limits.ts CLINIC_PROMPT_COUNT 와 같아야 한다
PROMPTS_INVALID_EVENT = "prompts_invalid.blocked"
INFO_REMINDER_EVENT = "info_needed.mailed"
INFO_REMINDER_MAX = 3
# 측정 전 엔진 점검(ops/engine_preflight.py)에서 크레딧·키 문제로 시작하지 않음. 사람이 충전·수정해야 풀린다.
CREDIT_BLOCKED = "engine_credit_low"
CREDIT_RECHECK_HOURS = 1.0        # 그동안은 점검 API 도 다시 부르지 않는다. 상태판 '지금 측정'은 바로 다시 본다
HUMAN_ACTIONS = {"research_failed", "remind_customer", "confirm_design", "blocked", "held", CREDIT_BLOCKED}
# 엔진 하나라도 실패한 run 은 자동 발행하지 않는다. held_reason 이 이 머리말로 시작하면 엔진 실패 보류다.
ENGINE_FAILED_PREFIX = "엔진 실패"
ENGINE_FAILED_ALERTED_EVENT = "engine.failed_alerted"  # :<run_id> — 자동 재시도할 실패도 run 마다 한 번 알린다
ENGINE_HELD_EVENT = "engine.held"                      # :<run_id>
PARTIAL_PUBLISH_EVENT = "publish.partial_engines"      # :<run_id>
TERMINAL_ENGINE_CAUSES = frozenset({"credit", "key"})  # 기다려도 안 풀린다 — 자동 재시도하지 않고 바로 보류
ENGINE_CAUSE_LABELS = {
    "credit": "크레딧 부족", "key": "키 오류·누락", "rate_limit": "호출 한도 429",
    "budget": "예산 상한", "other": "기타 오류",
}
# 운영자 선택지 — run_audit 요청의 payload.mode. 보류 중에도 받는다(다른 run_audit 은 거절).
RESUME_FAILED_MODE = "resume_failed"      # 같은 run 재개: 성공한 호출은 다시 부르지 않는다
PUBLISH_PARTIAL_MODE = "publish_partial"  # 같은 run 을 성공 엔진만으로 마저 집계해 이번 달만 발행
ENGINE_HOLD_MODES = frozenset({RESUME_FAILED_MODE, PUBLISH_PARTIAL_MODE})
PARTIAL_PUBLISH_ESTIMATE_USD = 1.0        # 새 03 호출 없이 04 파싱만 다시 한다
# brand_ops.engines 로 받을 수 있는 엔진(03 API 엔진). common/registry.json 정본, rufus 는 브라우저 수집이라 제외.
ALLOWED_ENGINES = frozenset({"openai", "anthropic", "gemini", "perplexity", "searchapi"})
# 공개 게이트. 이벤트 종류에 run_id 를 붙여 run 마다 한 번을 지킨다.
GATE_HELD_EVENT = "gate.held"
GATE_ALERTED_EVENT = "gate.alerted"
BLOCKED_ALERTED_EVENT = "blocked.alerted"
RESULTS_MAILED_EVENT = "results_ready.mailed"
RESULTS_MAIL_FAILED_EVENT = "results_ready.mail_failed"
DISCARDED_MARKER = ".gate_discarded"  # 폐기한 run 표시. 없으면 tick 이 그 run 을 다시 채택한다
UNPUBLISHED_STATUSES = frozenset({"audit_ready", "auditing", "gate", "held"})  # 발행되면 live 로 가는 상태

# 상태 전이 직후 기본 next_action. tick_brand 가 같은 상태에서 쓰는 값과 같게 둔다(상태판이 한 tick 늦지 않게).
_NEXT_FOR_STATUS: Dict[str, Tuple[str, str]] = {
    "created": ("wait_research", "사전 조사 진행 중"),
    "researching": ("wait_research", "사전 조사 진행 중"),
    "research_failed": ("research_failed", "조사 실패 — onboard.ts --research-only 로 재시도"),
    "awaiting_customer": ("wait_customer", "고객 정보 확인 대기"),
    "submitted": ("confirm_design", "고객 답변 도착 — 측정 설계 확정 필요"),
    "operator_confirming": ("confirm_design", "고객 답변 도착 — 측정 설계 확정 필요"),
    "generating": ("generating", "팩트북·질문 생성 대기"),
    "prompts_review": ("prompts_review", "고객 질문 확인 대기 — 확인 버튼을 누르면 측정 시작"),
    "audit_ready": ("audit", "측정 시작 예정"),
    "auditing": ("auditing", "측정·파싱·집계 실행 중"),
    "gate": ("gate", "공개 점검 중"),
    "held": ("held", "공개 보류"),
    "live": ("wait_cycle", "발행 완료 — 다음 재측정 대기"),
}


def next_action_for(status: str) -> Tuple[str, str]:
    return _NEXT_FOR_STATUS.get(status, ("unknown", f"상태 해석 불가: {status}"))


ONBOARDING_COLUMNS = (
    "brand_slug,display_name,status,submitted_at,confirmed_at,"
    "prompts_review_started_at,prompts_approved_at,version,updated_at,created_at"
)
OPS_COLUMNS = "*"


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def now() -> datetime:
    return datetime.now(timezone.utc)


def iso(dt: Optional[datetime]) -> Optional[str]:
    return dt.astimezone(timezone.utc).isoformat() if dt else None


def parse_ts(value: Any) -> Optional[datetime]:
    if not value:
        return None
    text = str(value).strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def hours_since(value: Any) -> Optional[float]:
    dt = parse_ts(value)
    if not dt:
        return None
    return (now() - dt).total_seconds() / 3600.0


def tail(text: str, n: int = 12) -> str:
    lines = [line for line in (text or "").splitlines() if line.strip()]
    return "\n".join(lines[-n:])


def run_cmd(
    args: List[str], *, cwd: str, timeout: int, env: Optional[Dict[str, str]] = None,
) -> Tuple[bool, str]:
    try:
        proc = subprocess.run(
            args, cwd=cwd, capture_output=True, text=True, timeout=timeout,
            env=env if env is not None else os.environ.copy(),
        )
    except subprocess.TimeoutExpired:
        return False, f"타임아웃 {timeout}s: {' '.join(args[:3])}"
    except OSError as exc:
        return False, f"실행 실패: {exc}"
    output = (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")
    return proc.returncode == 0, tail(output)


# ---------------------------------------------------------------------------
# world model
# ---------------------------------------------------------------------------


@dataclass
class BrandView:
    slug: str
    onboarding: Optional[Dict[str, Any]]
    brand: Optional[Dict[str, Any]]
    ops: Dict[str, Any] = field(default_factory=dict)

    @property
    def name(self) -> str:
        if self.onboarding and self.onboarding.get("display_name"):
            return str(self.onboarding["display_name"])
        if self.brand and self.brand.get("name"):
            return str(self.brand["name"])
        return self.slug

    @property
    def brand_dir(self) -> str:
        return os.path.join(BRANDS_DIR, self.slug)

    @property
    def cfg_path(self) -> str:
        return os.path.join(self.brand_dir, "brand_config.json")

    @property
    def results_dir(self) -> str:
        return os.path.join(self.brand_dir, "results")

    @property
    def status(self) -> str:
        """온보딩 행이 있으면 그 상태, 없으면 발행 이력으로 live/unknown."""
        if self.onboarding:
            return str(self.onboarding.get("status") or "created")
        if self.brand and self.brand.get("latest_published_run_id"):
            return "live"
        return "unknown"

    @property
    def published_run_id(self) -> str:
        return str((self.brand or {}).get("latest_published_run_id") or "")


class World:
    def __init__(self, db: OpsDb, only: Optional[str] = None, create_dirs: bool = True) -> None:
        self.db = db
        self.only = only
        self.create_dirs = create_dirs
        self.views: List[BrandView] = []
        self.load()

    def load(self) -> None:
        params_ob: Dict[str, str] = {"select": ONBOARDING_COLUMNS, "order": "brand_slug"}
        params_br: Dict[str, str] = {
            "select": "slug,name,status,latest_published_run_id",
            "order": "slug",
        }
        params_ops: Dict[str, str] = {"select": OPS_COLUMNS}
        if self.only:
            params_ob["brand_slug"] = f"eq.{self.only}"
            params_br["slug"] = f"eq.{self.only}"
            params_ops["brand_slug"] = f"eq.{self.only}"
        onboarding = {r["brand_slug"]: r for r in self.db.select("brand_onboarding", params_ob)}
        brands = {r["slug"]: r for r in self.db.select("brands", params_br)}
        ops = {r["brand_slug"]: r for r in self.db.select("brand_ops", params_ops)}

        slugs = set(onboarding) | {
            slug for slug, row in brands.items() if str(row.get("status") or "active") == "active"
        }
        views: List[BrandView] = []
        for slug in sorted(slugs):
            if not self.ensure_brand_dir(slug):
                continue
            view = BrandView(slug=slug, onboarding=onboarding.get(slug), brand=brands.get(slug))
            view.ops = ops.get(slug) or self.ensure_ops_row(slug)
            views.append(view)
        self.views = views

    def ensure_brand_dir(self, slug: str) -> bool:
        """새 가입 병원은 작업 폴더가 없다. 만들지 못하면(또는 dry-run 이면) 이번 tick 에서 건너뛴다."""
        if not slug or os.path.basename(slug) != slug or slug.startswith(".") or "\\" in slug:
            log(f"* {slug!r}: 폴더 이름으로 쓸 수 없는 slug — 건너뜀")
            return False
        path = os.path.join(BRANDS_DIR, slug)
        if os.path.isdir(path):
            return True
        if not self.create_dirs:
            log(f"* {slug}: 작업 폴더 없음 — 건너뜀")
            return False
        try:
            os.makedirs(path, exist_ok=True)
        except OSError as exc:
            log(f"* {slug}: 작업 폴더 생성 실패 {exc} — 건너뜀")
            return False
        return True

    def ensure_ops_row(self, slug: str) -> Dict[str, Any]:
        rows = self.db.upsert("brand_ops", [{"brand_slug": slug}], on_conflict="brand_slug")
        return rows[0] if rows else {"brand_slug": slug}


# ---------------------------------------------------------------------------
# persistence helpers
# ---------------------------------------------------------------------------


# 웹 가입·재설정이 남기는 요청 — tick 이 아니라 별도 worker(Task 4)가 처리한다.
# tick 은 건드리지 않고 pending 으로 둔다(알 수 없는 종류/브랜드 디렉터리 없음으로 failed 처리하면 안 됨).
WORKER_REQUEST_KINDS = frozenset({
    "start_research", "send_password_reset", "process_inquiries", "release_hold", "generate_content",
})
# 사람이 보드에서 닫는 요청. tick·일꾼 모두 처리하지 않는다. 운영자 알림만 tick 이 보낸다.
BOARD_REQUEST_KINDS = frozenset({"info_change_request"})
INFO_CHANGE_ALERTED_EVENT = "info_change.alerted"
CONTENT_RELEASE_EVENT = "content.release_requested"
CONTENT_RETRY_HOURS = 6
RESEARCH_STALE_HOURS = 1
RESEARCH_STALE_EVENT = "research.stale_alerted"
_SECRET_KEYS = frozenset({"token", "password", "secret", "api_key", "authorization"})


def redact_secrets(value: Any) -> Any:
    """로그·ops_events 로 가는 payload 에서 token 등 비밀 값을 지운다(중첩 포함)."""
    if isinstance(value, dict):
        return {k: ("[redacted]" if str(k).lower() in _SECRET_KEYS else redact_secrets(v))
                for k, v in value.items()}
    if isinstance(value, list):
        return [redact_secrets(v) for v in value]
    return value


def tick_requests(pending: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """tick 이 처리할 요청만 남긴다(worker 전용 종류 제외)."""
    skip = WORKER_REQUEST_KINDS | BOARD_REQUEST_KINDS
    return [r for r in pending if str(r.get("kind") or "") not in skip]


class Ops:
    def __init__(self, db: OpsDb, dry_run: bool = False) -> None:
        self.db = db
        self.dry_run = dry_run

    def event(
        self, slug: Optional[str], kind: str, message: str, *,
        level: str = "info", payload: Optional[Dict[str, Any]] = None,
    ) -> None:
        prefix = {"info": "·", "warn": "!", "error": "✗", "action": "▶"}.get(level, "·")
        log(f"{prefix} {slug or '-'}: {message}")
        if self.dry_run:
            return
        try:
            self.db.insert("ops_events", [{
                "brand_slug": slug, "level": level, "kind": kind,
                "message": message[:2000], "payload": redact_secrets(payload or {}),
            }])
        except Exception as exc:  # 기록 실패가 일을 멈추면 안 된다
            log(f"  (ops_events 기록 실패: {exc})")

    def patch_ops(self, view: BrandView, data: Dict[str, Any]) -> None:
        if self.dry_run:
            view.ops.update(data)
            return
        rows = self.db.patch("brand_ops", {"brand_slug": f"eq.{view.slug}"}, data)
        if rows:
            view.ops = rows[0]
        else:
            view.ops.update(data)

    def set_next(self, view: BrandView, code: str, note: str = "", at: Optional[datetime] = None) -> None:
        self.patch_ops(view, {
            "next_action": code,
            "next_action_note": note or None,
            "next_action_at": iso(at),
            "last_tick_at": iso(now()),
        })

    def transition(
        self, view: BrandView, from_statuses: List[str], to: str, patch: Optional[Dict[str, Any]] = None,
    ) -> bool:
        """brand_onboarding 낙관 잠금 전이 — dashboard/lib/onboarding/index.ts transitionOnboarding 과 동일 계약."""
        row = view.onboarding
        if not row:
            return False
        if self.dry_run:
            log(f"  [dry-run] {view.slug}: {row.get('status')} → {to}")
            return True
        version = int(row.get("version") or 1)
        data = dict(patch or {})
        data.update({"status": to, "version": version + 1})
        rows = self.db.patch(
            "brand_onboarding",
            {
                "brand_slug": f"eq.{view.slug}",
                "version": f"eq.{version}",
                "status": f"in.({','.join(from_statuses)})",
            },
            data,
        )
        if not rows:
            self.event(view.slug, "transition.conflict",
                       f"{row.get('status')}→{to} 전이 실패(동시 변경) — 다음 tick 에 재시도", level="warn")
            return False
        view.onboarding = rows[0]
        self.event(view.slug, "transition", f"온보딩 상태 {row.get('status')} → {to}", level="action")
        # 상태판이 다음 tick 까지 옛 동작을 보여 주지 않게 바로 맞춘다. 뒤에서 더 자세한 값으로 덮을 수 있다.
        self.set_next(view, *next_action_for(to))
        return True

    def record_failure(self, view: BrandView, stage: str, error: str) -> None:
        failures = int(view.ops.get("consecutive_failures") or 0) + 1
        data: Dict[str, Any] = {"consecutive_failures": failures, "last_failure_at": iso(now())}
        level = "warn"
        if failures >= MAX_CONSECUTIVE_FAILURES:
            if not view.ops.get("blocked_reason"):  # blocked_at 이 이 건의 식별자다. 또 실패해도 그대로 둔다
                data["blocked_reason"] = f"{stage}: {error}"[:1000]
                data["blocked_at"] = iso(now())
            level = "error"
        self.patch_ops(view, data)
        self.event(view.slug, f"{stage}.failed",
                   f"{stage} 실패 ({failures}/{MAX_CONSECUTIVE_FAILURES}): {error}",
                   level=level, payload={"error": error})
        alert_blocked_once(self, view)

    def clear_failures(self, view: BrandView) -> None:
        if int(view.ops.get("consecutive_failures") or 0) or view.ops.get("blocked_reason"):
            self.patch_ops(view, {"consecutive_failures": 0, "blocked_reason": None, "blocked_at": None})


# ---------------------------------------------------------------------------
# local facts
# ---------------------------------------------------------------------------


def alert_blocked_once(ops: Ops, view: BrandView) -> None:
    """막힌 건마다 운영자 알림 한 번. 못 보냈으면 기록을 안 남겨 다음 tick 이 다시 보낸다."""
    reason = view.ops.get("blocked_reason")
    if ops.dry_run or not reason:
        return
    kind = f"{BLOCKED_ALERTED_EVENT}:{view.ops.get('blocked_at') or ''}"
    try:
        if _event_exists(ops, view.slug, kind):
            return
    except Exception as exc:  # 기록을 못 읽으면 보내지 않는다 — 중복 알림을 막는 쪽으로 틀린다
        log(f"  {view.slug}: 막힘 알림 기록을 못 읽어 건너뜀: {type(exc).__name__}: {exc}")
        return
    if notify.alert_operator(
        f"[clinic-auto] 연속 실패로 멈춤: {view.name}",
        _with_link(f"{reason}\n\n상태판에서 확인 후 막힘을 해제해 주세요", view.slug),
    ):
        ops.event(view.slug, kind, "연속 실패 — 운영자 알림", level="warn")


def dashboard_job_alive(view: BrandView) -> bool:
    """대시보드 감사 버튼(03 subprocess)이 살아 있으면 True — 같은 브랜드에 유료 감사를 두 개 띄우지 않는다."""
    job_path = os.path.join(view.results_dir, ".audit_job.json")
    if not os.path.isfile(job_path):
        return False
    try:
        job = json.loads(Path(job_path).read_text(encoding="utf-8"))
        pid = int(job.get("pid") or 0)
        if job.get("status") != "running" or pid <= 0:
            return False
        os.kill(pid, 0)
        return True
    except (OSError, ValueError, json.JSONDecodeError):
        return False


def local_unpublished_run(view: BrandView) -> str:
    """latest_run.txt 가 가리키는 run 이 완료됐는데 아직 발행되지 않았으면 그 run_id."""
    run_id = audit_run._resolve_latest_run_id(view.results_dir)
    if not run_id:
        return ""
    if run_id in {view.published_run_id, str(view.ops.get("last_published_run_id") or "")}:
        return ""
    run_dir = resolve_run_dir(os.path.join(view.results_dir, "runs"), run_id, require_directory=True)
    if not run_dir or os.path.exists(os.path.join(run_dir, DISCARDED_MARKER)):
        return ""
    manifest_path = os.path.join(run_dir, "manifest.json")
    try:
        manifest = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return ""
    if manifest.get("status") not in {"complete", "partial"}:
        return ""
    if not audit_run._select_run_trace_raw(run_dir):
        return ""
    return run_id


def seed_run_parsed(view: BrandView, run_id: str) -> str:
    """수동 실행이 results/ 에 남긴 parsed CSV 를 run 디렉터리로 옮겨 04 가 재사용하게 한다.

    04 는 --parsed 파일의 행을 (run_id, call_key, engine) 키와 파서 버전·브랜드 컨텍스트
    해시로 검증해 그대로 재사용한다(parse_reused=Y). 그래서 이미 파싱된 run 은 채택해도
    파싱 비용이 거의 0 이다. 조건이 안 맞는 행만 04 가 다시 파싱한다.
    """
    run_dir = resolve_run_dir(os.path.join(view.results_dir, "runs"), run_id, require_directory=True)
    if not run_dir:
        return ""
    target = os.path.join(run_dir, "parsed_results_all.csv")
    if os.path.isfile(target):
        return "run 디렉터리에 이미 있음"
    import csv
    import shutil
    for name in ("parsed_results_all.csv", "parsed_results.csv"):
        src = os.path.join(view.results_dir, name)
        if not os.path.isfile(src):
            continue
        try:
            with open(src, encoding="utf-8", newline="") as fh:
                run_ids = {row.get("run_id", "") for row in csv.DictReader(fh)}
        except (OSError, csv.Error):
            continue
        if run_ids and run_ids == {run_id}:
            shutil.copyfile(src, target)
            return f"{name} → run 디렉터리 복사 (04 재사용 대상)"
    return ""


def geo_checkpoint_status(view: BrandView) -> Dict[str, str]:
    state = audit_run._read_state(view.brand_dir)
    stages = state.get("stages") or {}
    return {k: str(v.get("status") or "") for k, v in stages.items() if k.startswith("geo.")}


def reset_geo_checkpoints(view: BrandView) -> bool:
    """새 측정 사이클 전에 지난 사이클의 geo.* 성공 체크포인트를 history 로 옮긴다.

    입력 해시가 같으면 오케스트레이터가 "이미 성공"으로 건너뛰기 때문이다.
    실패/차단/실행중 체크포인트가 있으면 건드리지 않는다(재개·--force 정책 유지).
    """
    state = audit_run._read_state(view.brand_dir)
    stages = state.get("stages") or {}
    geo = {k: v for k, v in stages.items() if k.startswith("geo.")}
    if not geo:
        return True
    if any(str(v.get("status")) in {"failed", "blocked", "running"} for v in geo.values()):
        return False
    # 단계 사이에서 죽으면 running 표시가 없다. 일꾼이 결과를 받아 적지 못한 run 은 끝난 사이클이 아니다.
    audit_run_id = str((geo.get("geo.03") or {}).get("run_id") or "")
    if audit_run_id and audit_run_id != str(view.ops.get("last_audit_run_id") or ""):
        return False
    history = state.setdefault("history", [])
    history.append({"archived_at": iso(now()), "stages": geo})
    for key in geo:
        stages.pop(key, None)
    state["stages"] = stages
    audit_run._write_state(view.brand_dir, state)
    return True


def geo_cfg_for(
    view: BrandView, *, max_calls: Optional[int] = None, adopt_run_id: str = "",
    engines: str = "", resume_run_id: str = "",
) -> Dict[str, Any]:
    ops = view.ops
    cfg: Dict[str, Any] = {
        "enabled": True,
        "max_calls": int(max_calls or ops.get("max_calls") or 180),
        "max_cost_usd": float(ops.get("max_cost_usd") or budget_guard.MEASURE_CAP_USD),
        "engines": engines or str(ops.get("engines") or CLINIC_ENGINES),
        "regenerate_prompts": False,
    }
    if adopt_run_id:
        cfg["adopt_run_id"] = adopt_run_id
    if resume_run_id:
        # 엔진 목록이 바뀌어 geo.03 입력 해시가 달라져도 새 run 이 아니라 이 run 을 잇는다(성공분 재과금 없음).
        cfg["resume"] = resume_run_id
    return cfg


# ---------------------------------------------------------------------------
# engines — 측정 전 점검, 측정 뒤 엔진별 실패 판정
# ---------------------------------------------------------------------------


def engine_list(value: Any) -> List[str]:
    out: List[str] = []
    for item in str(value or "").split(","):
        name = item.strip().lower()
        if name and name not in out:
            out.append(name)
    return out


def cycle_engines(view: BrandView) -> List[str]:
    return engine_list(view.ops.get("engines") or CLINIC_ENGINES)


def _run_manifest(view: BrandView, run_id: str) -> Optional[Dict[str, Any]]:
    run_dir = resolve_run_dir(os.path.join(view.results_dir, "runs"), run_id, require_directory=True) if run_id else ""
    if not run_dir:
        return None
    try:
        data = json.loads(Path(run_dir, "manifest.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


_KEY_IN_TEXT = re.compile(r"(api[_-]?key=)[^&\s]+", re.IGNORECASE)


def classify_engine_cause(info: Dict[str, Any]) -> str:
    """manifest 의 엔진 기록(circuit_break_reason·status_counts)으로 원인을 고른다."""
    reason = str(info.get("circuit_break_reason") or "").lower()
    if any(m in reason for m in ("credit", "insufficient_quota", "billing")):
        return "credit"
    if any(m in reason for m in ("401", "403", "unauthorized", "authentication", "invalid api key",
                                 "invalid_api_key", "permission")):
        return "key"
    if "429" in reason or "rate" in reason:
        return "rate_limit"
    if (info.get("status_counts") or {}).get("skipped_budget"):
        return "budget"
    return "other"


def engine_failures(
    view: BrandView, run_id: str, requested: List[str],
) -> Tuple[Dict[str, str], List[str], Dict[str, str]]:
    """(실패 엔진→원인, 성공 엔진, 실패 엔진→세부). 측정이 끝나지 않아 manifest 로 알 수 없으면 셋 다 비운다.

    요청했는데 run 에 아예 없는 엔진(03 이 키·SDK 누락으로 뺀 것)도 실패다 — 조용히 빠진 채 발행되면 안 된다.
    """
    manifest = _run_manifest(view, run_id)
    if not manifest or manifest.get("status") not in {"complete", "partial", "unusable"}:
        return {}, [], {}
    engines = manifest.get("engines") or {}
    coverage = manifest.get("coverage") or {}
    if not isinstance(engines, dict) or not isinstance(coverage, dict):  # 옛 형식 — 엔진별로 가릴 수 없다
        return {}, [], {}
    failed: Dict[str, str] = {}
    details: Dict[str, str] = {}
    succeeded: List[str] = []
    for engine in list(dict.fromkeys([*requested, *engines])):
        info = engines.get(engine)
        if not isinstance(info, dict):
            if engine in requested:
                failed[engine] = "key"
                details[engine] = "이번 run 에 이 엔진이 없음(키·SDK·설정 누락)"
            continue
        if (coverage.get(engine) or {}).get("usable") is False:
            failed[engine] = classify_engine_cause(info)
            text = str(info.get("circuit_break_reason") or "") or json.dumps(
                info.get("status_counts") or {}, ensure_ascii=False)
            details[engine] = _KEY_IN_TEXT.sub(r"\1[redacted]", text)[:240]
        else:
            succeeded.append(engine)
    return failed, succeeded, details


def engine_hold_reason(failed: Dict[str, str], succeeded: List[str]) -> str:
    parts = ", ".join(f"{e}({ENGINE_CAUSE_LABELS.get(c, c)})" for e, c in failed.items())
    return f"{ENGINE_FAILED_PREFIX}: {parts} · 성공 엔진: {', '.join(succeeded) or '없음'}"


def is_engine_hold(view: BrandView) -> bool:
    return str(view.ops.get("held_reason") or "").startswith(ENGINE_FAILED_PREFIX)


def _calls_per_engine(view: BrandView, engines: List[str], max_calls: Optional[int]) -> int:
    total = int(max_calls or view.ops.get("max_calls") or 180)
    return int(math.ceil(total / max(1, len(engines))))


def engines_ready(
    ops: Ops, view: BrandView, engines: List[str], max_calls: Optional[int], *, recheck: bool = False,
) -> bool:
    """측정 전 점검. 크레딧 부족·키 거부면 시작하지 않고(실패로 세지 않음) 운영자에게 한 번 알린다.

    막힌 동안은 CREDIT_RECHECK_HOURS 마다만 다시 본다. 충전하면 사람이 누르지 않아도 다음 확인에서 풀린다.
    """
    if "searchapi" not in engines or ops.dry_run:
        return True
    already = view.ops.get("next_action") == CREDIT_BLOCKED
    if already and not recheck:
        at = parse_ts(view.ops.get("next_action_at"))
        if at is not None and now() < at:
            return False
    result = engine_preflight.check_engines(engines, _calls_per_engine(view, engines, max_calls))
    if result.ok:
        if result.detail:
            log(f"  {view.slug}: 엔진 점검 — {result.detail}")
        return True
    ops.set_next(view, CREDIT_BLOCKED, result.detail, at=now() + timedelta(hours=CREDIT_RECHECK_HOURS))
    if not already:
        label = ENGINE_CAUSE_LABELS.get(result.cause, result.cause)
        ops.event(view.slug, "engine.preflight_blocked", f"측정 보류({label}): {result.detail}", level="warn",
                  payload={"cause": result.cause})
        notify.alert_operator(
            f"[clinic-auto] 측정 보류 — 엔진 {label}: {view.name}",
            _with_link(f"{result.detail}\n\n고치면 {CREDIT_RECHECK_HOURS:g}시간 안에 자동으로 다시 확인해 측정합니다. "
                       "바로 시작하려면 상태판에서 '지금 측정'을 누르세요.", view.slug),
        )
    return False


def resumable_failed_run(view: BrandView, engines: List[str]) -> str:
    """실패로 멈춘 run 이 이번 엔진 목록을 모두 쟀으면 그 run_id. 엔진을 줄여도 새 run 을 만들지 않고 잇는다."""
    stages = audit_run._read_state(view.brand_dir).get("stages") or {}
    cp = stages.get("geo.03") or {}
    if str(cp.get("status") or "") not in {"failed", "blocked"}:
        return ""
    run_id = str(cp.get("run_id") or "")
    if not run_id or run_id in {view.published_run_id, str(view.ops.get("last_published_run_id") or "")}:
        return ""
    run_dir = resolve_run_dir(os.path.join(view.results_dir, "runs"), run_id, require_directory=True)
    if not run_dir or os.path.exists(os.path.join(run_dir, DISCARDED_MARKER)):
        return ""
    measured = set(((_run_manifest(view, run_id) or {}).get("engines") or {}).keys())
    if not engines or not measured or not set(engines) <= measured:
        return ""
    return run_id


def archive_geo_checkpoints(view: BrandView, run_id: str) -> None:
    """폐기한 run 의 geo.* 체크포인트(실패 포함)를 history 로 옮긴다. 다음 측정이 그 run 을 잇지 않게 한다."""
    state = audit_run._read_state(view.brand_dir)
    stages = state.get("stages") or {}
    if not run_id or str((stages.get("geo.03") or {}).get("run_id") or "") != run_id:
        return
    geo = {k: v for k, v in stages.items() if k.startswith("geo.")}
    if any(str(v.get("status")) == "running" for v in geo.values()):
        return
    state.setdefault("history", []).append({"archived_at": iso(now()), "reason": "discarded", "stages": geo})
    for key in geo:
        stages.pop(key, None)
    state["stages"] = stages
    audit_run._write_state(view.brand_dir, state)


# ---------------------------------------------------------------------------
# actions
# ---------------------------------------------------------------------------


def export_caches(view: BrandView) -> Tuple[bool, str]:
    """DB 정본 → brand_config.json / prompts.csv 실행 캐시. 대시보드 감사 시작 API 와 같은 preflight."""
    for script in ("export_brand_config.py", "export_prompts.py"):
        ok, out = run_cmd(
            [sys.executable, os.path.join(REPO_ROOT, "pipeline", "tools", script), "--brand", view.slug],
            cwd=REPO_ROOT, timeout=EXPORT_TIMEOUT_S,
        )
        if not ok:
            return False, f"{script}: {out}"
    return True, ""


def _prompt_key(text: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", text or "").split()).lower()


def check_prompts_csv(view: BrandView) -> Tuple[bool, str]:
    """유료 호출 전 마지막 방어선: 측정에 쓸 prompts.csv 가 활성 30개이고 겹치는 질문이 없는지 본다.

    승인 클릭과 고객 수정이 겹쳐 30개가 깨졌어도 돈이 나가지 않게 한다.
    """
    path = os.path.join(view.brand_dir, "prompts.csv")
    try:
        with open(path, encoding="utf-8-sig", newline="") as handle:
            rows = list(csv.DictReader(handle))
    except OSError as exc:
        return False, f"prompts.csv 를 읽지 못함: {type(exc).__name__}"
    if len(rows) != EXPECTED_PROMPT_COUNT:
        return False, f"prompts.csv 질문이 {len(rows)}개입니다(정확히 {EXPECTED_PROMPT_COUNT}개여야 측정)"
    ids = [str(r.get("prompt_id") or "").strip() for r in rows]
    texts = [_prompt_key(str(r.get("prompt_text") or "")) for r in rows]
    if len(set(ids)) != len(ids) or len(set(texts)) != len(texts) or "" in ids or "" in texts:
        return False, "prompts.csv 에 겹치거나 빈 질문이 있습니다"
    return True, ""


def publish_run(view: BrandView, run_id: str, reason: str) -> Tuple[bool, str]:
    # 07 은 같은 출처(프로세스 환경 우선)의 URL·키·ENV 묶음을 찾는다. 샘플 config.py 의 dev 가 환경변수를 이기면 발행이 영영 막힌다.
    env = os.environ.get("SUPABASE_ENV", "").strip() or str(cfg_get("SUPABASE_ENV", "prod") or "prod")
    args = [
        sys.executable, os.path.join(REPO_ROOT, "pipeline", "07_publish.py"),
        "--brand", view.cfg_path, "--run-id", run_id, "--env", env,
        "--trigger", "scheduled", "--notes", f"ops.tick: {reason}"[:200],
    ]
    return run_cmd(args, cwd=REPO_ROOT, timeout=PUBLISH_TIMEOUT_S)


def budget_allows(
    ops: Ops, view: BrandView, *, max_calls: Optional[int] = None, estimate: Optional[float] = None,
    unapproved: bool = False,
) -> bool:
    """막히면 사유를 next_action 에 남기고 운영자에게 한 번만 알린다. 실패로 세지 않는다.

    unapproved: 질문 승인 전 작업(질문 생성). 하루 승인 전 몫을 함께 본다. 막히면 다음 tick 이 다시 확인한다.
    """
    if estimate is None:
        estimate = geo_cfg_for(view, max_calls=max_calls)["max_cost_usd"]
    check = budget_guard.can_start_unapproved if unapproved else budget_guard.can_start
    allowed, reason = check(ops.db, view.slug, estimate, now())
    if allowed:
        return True
    already_blocked = view.ops.get("next_action") == BUDGET_BLOCKED
    ops.set_next(view, BUDGET_BLOCKED, reason)
    if not already_blocked:
        ops.event(view.slug, "budget.blocked", f"측정 보류: {reason}", level="warn")
        notify.alert_operator(f"[clinic-auto] 예산 상한으로 측정 보류: {view.name}", reason)
    return False


def record_cycle_spend(ops: Ops, view: BrandView, cost: float, *, stage: str = "geo") -> None:
    """실제 비용을 원장에 남긴다. 기록을 못 하면 상한이 지출을 과소평가하므로 사람에게 알린다."""
    try:
        budget_guard.record_spend(ops.db, view.slug, stage, cost)
    except Exception as exc:
        message = f"비용 ${cost:.4f} 원장 기록 실패: {type(exc).__name__}: {exc}"
        ops.event(view.slug, "budget.record_failed", message, level="error")
        notify.alert_operator(f"[clinic-auto] 비용 원장 기록 실패: {view.name}", message)


def consume_force(ops: Ops, view: BrandView) -> bool:
    """force 1회권을 유료 단계 전에 DB 에서 지운다. 지우지 못했으면 시작하면 안 된다.

    force 는 성공 체크포인트도 새 예산으로 다시 돌린다. 켜 둔 채 프로세스가 죽으면 원장 기록도
    실패 기록도 없이 재시작마다 다시 쓰게 된다. 지워 두면 재시작은 running 체크포인트에서 막힌다.
    """
    try:
        rows = ops.db.patch("brand_ops", {"brand_slug": f"eq.{view.slug}"}, {"force_next": False})
    except Exception as exc:
        rows = []
        log(f"  force_next 해제 실패: {type(exc).__name__}: {exc}")
    if not rows:
        ops.event(view.slug, "cycle.force_not_cleared", "force_next 를 지우지 못해 사이클을 시작하지 않음", level="error")
        return False
    view.ops = rows[0]
    return True


def execute_cycle(
    ops: Ops, view: BrandView, *, mode: str, reason: str,
    max_calls: Optional[int] = None, force: bool = False,
    resume_run_id: str = "", engines_override: str = "", dropped_engines: Optional[List[str]] = None,
    recheck_engines: bool = False,
) -> bool:
    """측정(또는 기존 run 채택) → 파싱·집계 → 발행. 성공하면 True.

    mode = "fresh": 03 부터 새 run.  "adopt": 로컬 최신 미발행 run 을 채택해 04~07 만.
    resume_run_id: 새 run 대신 이 run 을 잇는다. 없어도 실패로 멈춘 run 이 이번 엔진을 모두 쟀으면 그 run 을 잇는다.
    engines_override: 이번 한 번만 쓸 엔진(성공 엔진만 발행). dropped_engines 가 있으면 일부 엔진 발행으로 기록한다.
    recheck_engines: 크레딧 점검 대기 시간을 무시하고 바로 다시 본다(상태판 요청).
    """
    if dashboard_job_alive(view):
        ops.set_next(view, "auditing_dashboard", "대시보드에서 시작한 감사가 실행 중 — 끝나면 다음 tick 에 이어서 처리")
        return False
    if ops.dry_run:
        log(f"  [dry-run] {view.slug}: {mode} 사이클 실행 ({reason})")
        return True
    # 실제 잠금은 아래에서 다시 잡는다. 여기서는 60초마다 export·이벤트를 반복하지 않으려고 미리 본다.
    with audit_run._brand_lock(view.brand_dir) as free:
        if not free:
            ops.set_next(view, "auditing", "다른 오케스트레이터가 이 브랜드를 처리 중")
            return False
    partial = bool(dropped_engines)
    if not budget_allows(ops, view, max_calls=max_calls,
                         estimate=PARTIAL_PUBLISH_ESTIMATE_USD if partial else None):
        return False

    adopt_run_id = local_unpublished_run(view) if mode == "adopt" else ""
    if mode == "adopt" and not adopt_run_id:
        ops.event(view.slug, "cycle.skip", "채택할 미발행 run 이 없어 새 측정으로 전환", level="warn")
        mode = "fresh"
    if adopt_run_id:
        seeded = seed_run_parsed(view, adopt_run_id)
        if seeded:
            ops.event(view.slug, "cycle.seed_parsed", f"기존 파싱 결과 재사용 준비: {seeded}")

    engines = engine_list(engines_override) or cycle_engines(view)
    if not adopt_run_id and not resume_run_id:
        resume_run_id = resumable_failed_run(view, engines)
        if resume_run_id:
            ops.event(view.slug, "cycle.resume_run",
                      f"실패로 멈춘 run 을 이번 엔진({','.join(engines)})으로 잇는다 run={resume_run_id} — 성공분 재과금 없음",
                      payload={"run_id": resume_run_id, "engines": engines})
    if not adopt_run_id and not partial and not engines_ready(ops, view, engines, max_calls, recheck=recheck_engines):
        return False

    if mode == "fresh" and not resume_run_id and not force and not reset_geo_checkpoints(view):
        # 실패/실행중 체크포인트가 남아 있으면 오케스트레이터의 재개 정책에 맡긴다.
        ops.event(view.slug, "cycle.resume", "지난 실행의 미완 체크포인트가 있어 같은 run 을 재개")

    label = "기존 run 채택" if adopt_run_id else ("기존 run 재개" if resume_run_id else "새 측정")
    ops.event(view.slug, "cycle.start", f"{label} 시작 — {reason}",
              level="action", payload={"mode": mode, "adopt_run_id": adopt_run_id, "max_calls": max_calls,
                                       "resume_run_id": resume_run_id, "engines": engines})
    ops.patch_ops(view, {"last_audit_started_at": iso(now()), "next_action": "auditing",
                         "next_action_note": "측정·파싱·집계 실행 중", "last_tick_at": iso(now())})

    if not adopt_run_id and not resume_run_id:
        # 새 측정만 DB 정본 → 실행 캐시 export. 채택·재개는 그 run 을 만든 로컬
        # prompts.csv/config 를 그대로 써야 04 가 행을 버리지 않고 03 이 성공분을 다시 부르지 않는다.
        ok, err = export_caches(view)
        if not ok:
            ops.record_failure(view, "export", err)
            return False

    valid, problem = check_prompts_csv(view)
    if not valid:
        # 실패가 아니다(재시도·연속 실패 집계 안 함). 질문을 고치면 다음 tick 에 스스로 풀린다.
        try:
            first = not _event_exists(ops, view.slug, PROMPTS_INVALID_EVENT)
        except Exception:
            first = False
        if first:
            ops.event(view.slug, PROMPTS_INVALID_EVENT, f"측정 보류: {problem}", level="warn")
            notify.alert_operator(f"[clinic-auto] 질문 목록 이상으로 측정 보류: {view.name}", problem)
        ops.set_next(view, "blocked", f"측정 보류: {problem}")
        return False

    geo_cfg = geo_cfg_for(view, max_calls=max_calls, adopt_run_id=adopt_run_id,
                          engines=",".join(engines), resume_run_id=resume_run_id)
    with audit_run._brand_lock(view.brand_dir) as acquired:
        if not acquired:
            ops.set_next(view, "auditing", "다른 오케스트레이터가 이 브랜드를 처리 중")
            return False
        # 사이트 진단은 이번 달 첫 측정 앞에서만, 예산·질문 점검을 통과한 뒤 유료 단계 직전에 돈다.
        # 실패해도 측정은 계속한다(예외는 site_cycle 안에서 이벤트로만 남는다).
        if view.onboarding and view.status == "audit_ready":
            # 고객 화면이 "실행 중"으로 바뀐다. 전이가 겹쳐 실패해도 측정은 막지 않는다. gate 는 두 상태 다 받는다.
            ops.transition(view, ["audit_ready"], "auditing")
        site_cycle.maybe_run_site_audit(ops, view)
        if force and not consume_force(ops, view):
            return False
        try:
            snapshot = audit_run._resolve_effective_config_snapshot(view.cfg_path)
            outcome = audit_run._run_geo(
                view.brand_dir, view.slug, view.cfg_path, geo_cfg,
                force=force, config_snapshot=snapshot,
            )
        except Exception as exc:  # 오케스트레이터 내부 예외도 실패로 기록
            outcome = {"ok": False, "error": f"{type(exc).__name__}: {exc}", "run_id": "", "cost": 0.0}
            log(traceback.format_exc())

    run_id = str(outcome.get("run_id") or adopt_run_id or resume_run_id or "")
    cost = float(outcome.get("cost") or 0.0)
    record_cycle_spend(ops, view, cost)
    failed, succeeded, details = engine_failures(view, run_id, engines) if run_id else ({}, [], {})
    if not outcome.get("ok"):
        error = str(outcome.get("error") or "unknown")
        ops.patch_ops(view, {"last_audit_run_id": run_id or None, "last_audit_cost_usd": cost})
        if failed:
            handle_engine_failure(ops, view, run_id, failed, succeeded, details, engines, error)
        else:
            ops.record_failure(view, "geo", error)
        return False
    ops.event(view.slug, "geo.ok", f"측정·파싱·집계 완료 run={run_id} (이번 실행 비용 ${cost:.2f})",
              payload={"run_id": run_id, "cost_usd": cost})
    ops.patch_ops(view, {"last_audit_run_id": run_id, "last_audit_cost_usd": cost})
    if failed:
        # 03 이 키·SDK 누락으로 엔진을 조용히 빼고 끝났다. 엔진이 빠지면 다음 달과 기준이 달라진다.
        handle_engine_failure(ops, view, run_id, failed, succeeded, details, engines, "요청한 엔진이 run 에 없음")
        return False
    if partial:
        ops.event(view.slug, f"{PARTIAL_PUBLISH_EVENT}:{run_id}",
                  f"이번 달만 일부 엔진으로 발행 run={run_id} — 사용 {','.join(engines)}, 제외 {','.join(dropped_engines or [])}",
                  level="warn", payload={"run_id": run_id, "engines": engines, "dropped": list(dropped_engines or [])})

    return gate_then_publish(ops, view, run_id, reason)


def handle_engine_failure(
    ops: Ops, view: BrandView, run_id: str, failed: Dict[str, str], succeeded: List[str],
    details: Dict[str, str], engines: List[str], error: str,
) -> None:
    """엔진 하나라도 실패한 run 은 발행하지 않는다. 운영자에게 바로 알린다.

    크레딧·키처럼 기다려도 안 풀리는 원인이거나 자동 재시도를 다 썼으면 보류(held)하고 운영자가 고르게 한다:
    실패 엔진만 재개 / 이번 달만 성공 엔진으로 발행 / 폐기. 그 밖(429·일시 오류)은 1시간 뒤 같은 run 을 잇는다.
    """
    if "searchapi" in failed and failed["searchapi"] not in TERMINAL_ENGINE_CAUSES and not ops.dry_run:
        # searchapi 는 크레딧이 바닥나도 429 만 준다. 남은 크레딧을 보면 원인을 가릴 수 있다.
        check = engine_preflight.check_searchapi(_calls_per_engine(view, engines, None))
        if not check.ok:
            failed["searchapi"], details["searchapi"] = check.cause, check.detail
    reason = engine_hold_reason(failed, succeeded)
    payload = {"run_id": run_id, "failed": failed, "succeeded": succeeded, "details": details}
    terminal = any(cause in TERMINAL_ENGINE_CAUSES for cause in failed.values())
    exhausted = int(view.ops.get("consecutive_failures") or 0) + 1 >= MAX_CONSECUTIVE_FAILURES
    if terminal or exhausted:
        held_kind = f"{ENGINE_HELD_EVENT}:{run_id}"
        if not ops.dry_run and not _event_exists(ops, view.slug, held_kind):
            ops.event(view.slug, held_kind, f"엔진 실패로 보류 run={run_id}: {reason}", level="error", payload=payload)
        hold_run(ops, view, run_id, [reason], "live" if _published_run(view) else "first")
        return
    ops.record_failure(view, "geo", f"{reason} — {error}")
    alerted_kind = f"{ENGINE_FAILED_ALERTED_EVENT}:{run_id}"
    if ops.dry_run or _event_exists(ops, view.slug, alerted_kind):
        return
    lines = "\n".join(f"- {e}: {ENGINE_CAUSE_LABELS.get(c, c)} — {details.get(e, '')}" for e, c in failed.items())
    if notify.alert_operator(
        f"[clinic-auto] 측정 중 엔진 실패(자동 재시도 예정): {view.name}",
        _with_link(f"run={run_id}\n{lines}\n성공 엔진: {', '.join(succeeded) or '없음'}\n\n"
                   f"{RETRY_BACKOFF_HOURS:g}시간 뒤 실패한 호출만 다시 합니다(성공분 재과금 없음). "
                   f"{MAX_CONSECUTIVE_FAILURES}번째 실패면 보류하고 다시 알립니다.", view.slug),
    ):
        ops.event(view.slug, alerted_kind, "엔진 실패 — 운영자 알림", level="warn", payload=payload)


def resume_held_run(ops: Ops, view: BrandView, *, partial: bool) -> Tuple[bool, Dict[str, Any]]:
    """엔진 실패로 보류된 run 에 대한 운영자 선택. 같은 run_id 를 잇는다(성공한 호출은 다시 부르지 않는다).

    partial=False: 지금 엔진 목록으로 실패한 호출만 다시 한다(충전·키 수정 뒤).
    partial=True: 성공한 엔진만으로 그 run 을 마저 집계해 이번 달만 발행한다. 03 새 호출 없음.
                  발행본의 audit_runs.engines 와 notes, ops_events 에 일부 엔진이 남는다.
    """
    run_id = str(view.ops.get("last_audit_run_id") or "")
    if not is_held(view) or not is_engine_hold(view) or not run_id:
        return False, {"error": "not_engine_hold"}
    dropped: List[str] = []
    engines_override = ""
    if partial:
        failed, succeeded, _ = engine_failures(view, run_id, [])
        if not succeeded:
            return False, {"error": "no_successful_engine"}
        engines_override = ",".join(succeeded)
        dropped = sorted(failed)
    target = "live" if _published_run(view) else "auditing"
    data: Dict[str, Any] = {"held_reason": None, "consecutive_failures": 0, "blocked_reason": None, "blocked_at": None}
    if target == "live":
        # 이번 시도가 예산 등으로 시작조차 못 해도 tick 이 다음 주기까지 기다리지 않고 다시 잇는다.
        data["next_audit_at"] = iso(now())
    ops.patch_ops(view, data)
    if view.onboarding and view.status != target and not ops.transition(view, [view.status], target):
        return False, {"error": "transition_conflict"}
    force = not partial and geo_checkpoint_status(view).get("geo.03") == "blocked"
    if force:
        ops.patch_ops(view, {"force_next": True})
    what = f"성공 엔진({engines_override})으로 발행" if partial else "실패 엔진만 재개"
    ops.event(view.slug, "engine.hold_released", f"엔진 실패 보류 해제 — {what} run={run_id}", level="action",
              payload={"run_id": run_id, "partial": partial, "dropped": dropped})
    reason = (f"이번 달만 일부 엔진으로 발행(제외: {', '.join(dropped)})" if partial
              else "상태판 요청(실패 엔진만 재개)")
    ok = execute_cycle(ops, view, mode="fresh", reason=reason, force=force, resume_run_id=run_id,
                       engines_override=engines_override, dropped_engines=dropped, recheck_engines=True)
    return ok, {"run_id": run_id, "partial": partial, **_budget_result(view)}


def evaluate_gate(view: BrandView, run_id: str) -> gate.GateResult:
    """이번 run 과 지난 발행 run 을 찾아 게이트에 넘긴다. 입력을 못 찾으면 막는다."""
    runs_dir = os.path.join(view.results_dir, "runs")
    run_dir = resolve_run_dir(runs_dir, run_id, require_directory=True)
    try:
        with open(view.cfg_path, encoding="utf-8") as handle:
            brand_cfg = json.load(handle)
    except (OSError, ValueError):
        brand_cfg = None
    if not run_dir or not isinstance(brand_cfg, dict):
        return gate.GateResult(False, [gate.INPUT_UNREADABLE])
    published = _published_run(view)
    previous: Optional[Dict[str, Any]] = None
    if published and published != run_id:
        previous = {
            "run_id": published,
            "run_dir": resolve_run_dir(runs_dir, published, require_directory=True),
        }
    return gate.evaluate_measurement_gate(run_dir, previous, brand_cfg)


def _published_run(view: BrandView) -> str:
    return view.published_run_id or str(view.ops.get("last_published_run_id") or "")


def gate_then_publish(ops: Ops, view: BrandView, run_id: str, reason: str) -> bool:
    """측정이 끝난 run 을 게이트에 넣고 통과하면 발행한다. 첫 측정만 gate 상태를 거친다.

    운영 중 병원은 live 를 유지한다(대시보드가 가려지면 안 된다). 평가·발행은 brand lock 안에서 한다.
    잠금을 못 잡았거나 중간에 죽으면 다음 tick 이 측정 없이 여기부터 잇는다.
    """
    if view.onboarding and view.status in {"audit_ready", "auditing"}:
        if not ops.transition(view, ["audit_ready", "auditing"], "gate"):
            return False
    with audit_run._brand_lock(view.brand_dir) as acquired:
        if not acquired:
            ops.set_next(view, "gate", "다른 작업이 끝나면 공개 점검을 이어서 합니다")
            return False
        return gate_locked(ops, view, run_id, reason)


def gate_locked(ops: Ops, view: BrandView, run_id: str, reason: str) -> bool:
    """brand lock 을 이미 잡은 쪽(gate_then_publish, 상태판 재점검 worker)이 부른다."""
    if run_id in {view.published_run_id, str(view.ops.get("last_published_run_id") or "")}:
        # 이미 발행된 run(발행 직후 죽었거나 일꾼 밖에서 발행됨). 다시 평가하지도 발행하지도 않는다.
        return publish_and_finish(ops, view, run_id, reason)
    origin = "first" if view.status == "gate" else "live"
    ops.set_next(view, "gate", f"공개 점검 중 run={run_id}")
    try:
        result = evaluate_gate(view, run_id)
    except Exception as exc:  # 점검이 터졌으면 공개하지 않는다
        log(traceback.format_exc())
        result = gate.GateResult(False, [f"{gate.INPUT_UNREADABLE}: {type(exc).__name__}"])
    ops.event(view.slug, "gate.evaluated",
              f"공개 점검 {'통과' if result.ok else '보류'} run={run_id}",
              level="info" if result.ok else "warn",
              payload={"run_id": run_id, "ok": result.ok, "reasons": result.reasons, "notes": result.notes})
    if result.ok:
        return publish_and_finish(ops, view, run_id, reason)
    hold_run(ops, view, run_id, result.reasons, origin)
    return False


def hold_run(ops: Ops, view: BrandView, run_id: str, reasons: List[str], origin: str) -> None:
    """발행하지 않고 멈춘다. held_reason 을 먼저 쓴다 — 상태 전이가 실패해도 측정이 다시 돌면 안 된다."""
    reason = "; ".join(reasons)[:1000]
    ops.patch_ops(view, {"held_reason": reason})
    held_kind = f"{GATE_HELD_EVENT}:{run_id}"
    if not _event_exists(ops, view.slug, held_kind):
        ops.event(view.slug, held_kind, f"공개 보류 run={run_id}: {reason}", level="error",
                  payload={"run_id": run_id, "origin": origin, "reasons": reasons})
    wait_on_hold(ops, view)


def wait_on_hold(ops: Ops, view: BrandView) -> None:
    """held 동안 tick 이 하는 일 전부. 상태·알림이 빠졌으면 채우고 그 밖엔 기다린다."""
    reason = str(view.ops.get("held_reason") or "공개 보류 사유 없음")
    if view.onboarding and view.status != "held":
        ops.transition(view, [view.status], "held")
    ops.set_next(view, "held", _with_link(f"공개 보류: {reason}", view.slug))
    if ops.dry_run:
        return
    run_id = str(view.ops.get("last_audit_run_id") or "")
    alerted_kind = f"{GATE_ALERTED_EVENT}:{run_id}"
    try:
        if _event_exists(ops, view.slug, alerted_kind):
            return
    except Exception as exc:  # 기록을 못 읽으면 보내지 않는다 — 중복 알림을 막는 쪽으로 틀린다
        log(f"  {view.slug}: 보류 알림 기록을 못 읽어 건너뜀: {type(exc).__name__}: {exc}")
        return
    if reason.startswith(ENGINE_FAILED_PREFIX):
        subject = f"[clinic-auto] 엔진 실패로 측정 보류(자동 발행·재시도 멈춤): {view.name}"
        choice = ("상태판에서 골라 주세요: ① 충전·키 수정 뒤 '실패 엔진만 재개'(성공분 재과금 없음) "
                  "② '이번 달만 성공 엔진으로 발행' ③ 폐기")
    else:
        subject = f"[clinic-auto] 측정 결과 공개 보류: {view.name}"
        choice = "상태판에서 공개 또는 폐기를 골라 주세요"
    if notify.alert_operator(subject, _with_link(f"run={run_id}\n{reason}\n\n{choice}", view.slug)):
        ops.event(view.slug, alerted_kind, "공개 보류 — 운영자 알림", level="warn", payload={"run_id": run_id})


def publish_and_finish(ops: Ops, view: BrandView, run_id: str, reason: str) -> bool:
    """발행(이미 됐으면 건너뜀) → 기록 → live → 결과 메일. 어느 단계에서 죽어도 다시 불러 끝낼 수 있다."""
    if run_id not in {view.published_run_id, str(view.ops.get("last_published_run_id") or "")}:
        ok, out = publish_run(view, run_id, reason)
        if not ok:
            ops.record_failure(view, "publish", out)
            return False
        ops.event(view.slug, "publish.ok", f"발행 완료 run={run_id} — 대시보드에 반영됨", level="action",
                  payload={"run_id": run_id})
    published_at = now()
    interval = int(view.ops.get("audit_interval_days") or 30)
    ops.patch_ops(view, {
        "last_published_run_id": run_id,
        "last_published_at": iso(published_at),
        "report_due_run_id": run_id,  # 결과 메일이 아직 안 나간 run. 메일이 나가면 비운다
        "next_audit_at": iso(published_at + timedelta(days=interval)),
        "consecutive_failures": 0, "blocked_reason": None, "blocked_at": None, "force_next": False,
    })
    if view.brand is not None:
        view.brand["latest_published_run_id"] = run_id
    if view.onboarding and view.status in UNPUBLISHED_STATUSES:
        if not ops.transition(view, [view.status], "live"):
            return False  # 다음 tick 또는 요청 재시도가 이어서 끝낸다
    if view.ops.get("held_reason"):
        ops.patch_ops(view, {"held_reason": None})
    mail_results_ready(ops, view, run_id)
    ops.set_next(view, "wait_cycle", f"발행 완료 run={run_id}", at=parse_ts(view.ops.get("next_audit_at")))
    return True


def release_hold(ops: Ops, view: BrandView, action: str) -> Dict[str, Any]:
    """보류된 run 을 사람이 공개하거나 버린다. brand lock 안에서 부른다(ops/worker.py)."""
    if view.status != "held" and not view.ops.get("held_reason"):
        return {"skipped": f"status={view.status}"}
    run_id = str(view.ops.get("last_audit_run_id") or "")
    if action == "publish":
        ops.event(view.slug, "gate.released", f"보류 run 공개 요청 run={run_id}", level="action",
                  payload={"run_id": run_id})
        if not publish_and_finish(ops, view, run_id, "상태판 요청(보류 해제)"):
            raise RuntimeError(f"보류 run 공개 실패 run={run_id}")
        return {"published": run_id}

    run_dir = resolve_run_dir(os.path.join(view.results_dir, "runs"), run_id, require_directory=True)
    if run_dir:
        Path(run_dir, DISCARDED_MARKER).write_text(iso(now()) or "", encoding="utf-8")
    # 엔진 실패로 멈춘 run 은 실패 체크포인트가 남아 있어, 그대로 두면 다음 측정이 버린 run 을 잇는다.
    archive_geo_checkpoints(view, run_id)
    target = "live" if _published_run(view) else "audit_ready"
    if view.onboarding and view.status != target and not ops.transition(view, [view.status], target):
        raise RuntimeError("보류 폐기 상태 전이 실패")
    next_at = now() + timedelta(days=int(view.ops.get("audit_interval_days") or 30))
    ops.patch_ops(view, {"held_reason": None, "next_audit_at": iso(next_at), "consecutive_failures": 0,
                         "blocked_reason": None, "blocked_at": None})
    ops.event(view.slug, "gate.discarded", f"보류 run 폐기 run={run_id} → {target}", level="action",
              payload={"run_id": run_id, "to": target})
    ops.set_next(view, "wait_cycle" if target == "live" else "audit", f"보류 run 폐기 run={run_id}", at=next_at)
    return {"discarded": run_id, "to": target}


def ready_unpublished_run(view: BrandView) -> str:
    """운영 중 병원의 측정이 끝났는데 공개 점검·발행 전에 멈춘 run. 다시 재면 돈을 두 번 쓴다."""
    run_id = str(view.ops.get("last_audit_run_id") or "")
    if not run_id or run_id in {view.published_run_id, str(view.ops.get("last_published_run_id") or "")}:
        return ""
    run_dir = resolve_run_dir(os.path.join(view.results_dir, "runs"), run_id, require_directory=True)
    if not run_dir or os.path.exists(os.path.join(run_dir, DISCARDED_MARKER)):
        return ""
    stages = (audit_run._read_state(view.brand_dir).get("stages") or {})
    if str((stages.get("geo.03") or {}).get("run_id") or "") != run_id:
        return ""
    for stage in ("geo.03", "geo.04", "geo.05", "geo.06"):
        if str((stages.get(stage) or {}).get("status") or "") != "success":
            return ""
    return run_id


def _read_invocation_json(path: str, invocation_id: str) -> Optional[Dict[str, Any]]:
    """이번 실행이 남긴 기록만 인정한다. 지난 실행의 파일을 다시 청구하면 안 된다."""
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return None
    if isinstance(data, dict) and data.get("generation_invocation_id") == invocation_id:
        return data
    return None


def generation_cost(view: BrandView, invocation_id: str) -> float:
    """이번 02 실행의 비용.

    02 는 첫 유료 호출 직전에 attempt 파일을 남긴다(GENERATION_PAID_START 와 같은 시점). 그 파일이 있는데
    최종 기록이 없으면(강제 종료 등) 얼마 썼는지 모르므로 하드캡으로 잡는다. 둘 다 없으면 설정 오류·키 누락처럼
    돈을 쓰기 전에 끝난 것이다. 파일로 판단하는 까닭은 타임아웃이면 출력이 남지 않기 때문이다.
    """
    finished = _read_invocation_json(
        os.path.join(view.brand_dir, "prompt_generation_invocation.json"), invocation_id)
    if finished is not None:
        return 0.0 if finished.get("reused") else float(finished.get("cost_usd") or 0.0)
    started = _read_invocation_json(
        os.path.join(view.brand_dir, "prompt_generation_attempt.json"), invocation_id)
    return GENERATE_BUDGET_USD if started is not None else 0.0


def _event_exists(ops: Ops, slug: str, kind: str) -> bool:
    return bool(ops.db.select("ops_events", {
        "select": "kind", "brand_slug": f"eq.{slug}", "kind": f"eq.{kind}", "limit": "1",
    }))


def mail_results_ready(ops: Ops, view: BrandView, run_id: str) -> None:
    """발행된 run 마다 결과 메일 한 번. 못 보내면 report_due_run_id 를 남겨 다음 tick 이 다시 시도하고 사람에게는 한 번 알린다."""
    if ops.dry_run:
        return
    mailed_kind = f"{RESULTS_MAILED_EVENT}:{run_id}"
    failed_kind = f"{RESULTS_MAIL_FAILED_EVENT}:{run_id}"
    try:
        if _event_exists(ops, view.slug, mailed_kind):
            ops.patch_ops(view, {"report_due_run_id": None})
            return
        already_alerted = _event_exists(ops, view.slug, failed_kind)
    except Exception as exc:
        log(f"  {view.slug}: 결과 메일 기록을 못 읽어 건너뜀: {type(exc).__name__}: {exc}")
        return
    problem = ""
    try:
        base = os.environ.get("CLINIC_APP_URL", "").strip().rstrip("/")
        rows = ops.db.select("accounts", {"select": "email", "brand_slug": f"eq.{view.slug}", "limit": "1"})
        email = str(rows[0].get("email") or "") if rows else ""
        if not base:
            problem = "CLINIC_APP_URL 미설정"
        elif not email:
            problem = "고객 계정 메일 없음"
        elif not notify.send_customer_mail(
            email, "results_ready", {"clinic_name": view.name, "url": f"{base}/{view.slug}"},
        ):
            problem = "메일 발송 실패"
    except Exception as exc:
        problem = f"{type(exc).__name__}: {exc}"[:300]
    if not problem:
        ops.event(view.slug, mailed_kind, f"결과 메일 보냄 run={run_id}", level="action", payload={"run_id": run_id})
        ops.patch_ops(view, {"report_sent_at": iso(now()), "report_due_run_id": None})
    elif not already_alerted:
        ops.event(view.slug, failed_kind, f"결과 메일 못 보냄: {problem}", level="warn", payload={"run_id": run_id})
        notify.alert_operator(f"[clinic-auto] 결과 메일 실패: {view.name}", problem)


def mail_prompts_ready(ops: Ops, view: BrandView) -> None:
    """고객에게 질문 준비 메일을 브랜드당 한 번. 안 나가면 다음 tick 에 다시 시도하고 사람에게는 한 번만 알린다.

    메일이 안 나가도 생성은 끝난 것이다. 발송 기록을 못 읽으면 보내지 않는다 — 중복 발송을 막는 쪽으로 틀린다.
    """
    if ops.dry_run:
        return
    try:
        if _event_exists(ops, view.slug, PROMPTS_MAILED_EVENT):
            return
        already_alerted = _event_exists(ops, view.slug, PROMPTS_MAIL_FAILED_EVENT)
    except Exception as exc:
        log(f"  {view.slug}: 질문 준비 메일 기록을 못 읽어 건너뜀: {type(exc).__name__}: {exc}")
        return
    problem = ""
    try:
        base = os.environ.get("CLINIC_APP_URL", "").strip().rstrip("/")
        rows = ops.db.select("accounts", {"select": "email", "brand_slug": f"eq.{view.slug}", "limit": "1"})
        email = str(rows[0].get("email") or "") if rows else ""
        if not base:
            problem = "CLINIC_APP_URL 미설정"
        elif not email:
            problem = "고객 계정 메일 없음"
        elif not notify.send_customer_mail(
            email, "prompts_ready", {"clinic_name": view.name, "url": f"{base}/{view.slug}/prompts"},
        ):
            problem = "메일 발송 실패"
    except Exception as exc:
        problem = f"{type(exc).__name__}: {exc}"[:300]
    if not problem:
        ops.event(view.slug, PROMPTS_MAILED_EVENT, "질문 준비 메일 보냄", level="action")
    elif not already_alerted:
        ops.event(view.slug, PROMPTS_MAIL_FAILED_EVENT, f"질문 준비 메일 못 보냄: {problem}", level="warn")
        notify.alert_operator(f"[clinic-auto] 질문 준비 메일 실패: {view.name}", problem)


def remind_prompts_review(ops: Ops, view: BrandView) -> None:
    """질문 확인을 안 누른 고객에게 2일·5일째 한 번씩 메일, 7일째 운영자에게 한 번 알린다. 상태는 건드리지 않는다.

    60초마다 불리므로 단계별 ops_events 기록으로 멱등을 지킨다. 한참 멈췄다 돌아와도 가장 최근 단계 하나만 보낸다.
    발송에 실패하면 기록하지 않아 다음 tick 에 다시 시도하고, 사람에게는 한 번만 알린다.
    """
    if ops.dry_run:
        return
    started = parse_ts((view.onboarding or {}).get("prompts_review_started_at"))
    if not started:
        return
    elapsed = (now() - started).total_seconds() / 3600.0
    try:
        due = [kind for kind, hours in PROMPTS_REMINDER_STAGES if elapsed >= hours]
        if due and elapsed < PROMPTS_STALE_ALERT_HOURS and not _event_exists(ops, view.slug, due[-1]):
            _send_prompts_reminder(ops, view, due[-1])
        if elapsed >= PROMPTS_STALE_ALERT_HOURS and not _event_exists(ops, view.slug, PROMPTS_STALE_ALERT_EVENT):
            if notify.alert_operator(
                f"[clinic-auto] 질문 확인 {elapsed/24:.0f}일째 대기: {view.name}",
                _with_link("고객이 질문 확인 버튼을 누르지 않았습니다. 직접 연락해 주세요", f"{view.slug}/prompts"),
            ):
                ops.event(view.slug, PROMPTS_STALE_ALERT_EVENT, "질문 확인 7일 경과 — 운영자 알림", level="warn")
    except Exception as exc:
        log(f"  {view.slug}: 질문 확인 재촉 건너뜀: {type(exc).__name__}: {exc}")


def _send_prompts_reminder(ops: Ops, view: BrandView, kind: str) -> None:
    problem = ""
    try:
        base = os.environ.get("CLINIC_APP_URL", "").strip().rstrip("/")
        rows = ops.db.select("accounts", {"select": "email", "brand_slug": f"eq.{view.slug}", "limit": "1"})
        email = str(rows[0].get("email") or "") if rows else ""
        if not base:
            problem = "CLINIC_APP_URL 미설정"
        elif not email:
            problem = "고객 계정 메일 없음"
        elif not notify.send_customer_mail(
            email, "prompts_reminder", {"clinic_name": view.name, "url": f"{base}/{view.slug}/prompts"},
        ):
            problem = "메일 발송 실패"
    except Exception as exc:
        problem = f"{type(exc).__name__}: {exc}"[:300]
    if not problem:
        ops.event(view.slug, kind, "질문 확인 재촉 메일 보냄", level="action")
    elif not _event_exists(ops, view.slug, PROMPTS_REMINDER_MAIL_FAILED_EVENT):
        ops.event(view.slug, PROMPTS_REMINDER_MAIL_FAILED_EVENT, f"질문 확인 재촉 메일 못 보냄: {problem}", level="warn")
        notify.alert_operator(f"[clinic-auto] 질문 확인 재촉 메일 실패: {view.name}", problem)


def remind_customer_info(ops: Ops, view: BrandView) -> None:
    """정보 입력을 기다리는 병원에 간격을 두고 자동 메일을 보낸다. 몇 번 보내도 답이 없으면 그때 사람이 본다."""
    waited = hours_since((view.onboarding or {}).get("updated_at")) or 0.0
    since_remind = hours_since(view.ops.get("last_reminder_at"))
    due = waited >= REMIND_AFTER_HOURS and (since_remind is None or since_remind >= REMIND_AFTER_HOURS)
    if not due:
        ops.set_next(view, "wait_customer", "고객이 대시보드에서 정보 확인 중")
        return
    if ops.dry_run:
        log(f"  [dry-run] {view.slug}: 정보 입력 재촉 메일")
        return
    sent = ops.db.select("ops_events", {
        "select": "kind", "brand_slug": f"eq.{view.slug}", "kind": f"eq.{INFO_REMINDER_EVENT}",
    })
    if len(sent) >= INFO_REMINDER_MAX:
        ops.set_next(view, "remind_customer",
                     f"고객 정보 확인 {waited/24:.0f}일째 미응답 — 자동 메일 {INFO_REMINDER_MAX}회 후 사람 확인 필요")
        return
    base = os.environ.get("CLINIC_APP_URL", "").strip().rstrip("/")
    rows = ops.db.select("accounts", {"select": "email", "brand_slug": f"eq.{view.slug}", "limit": "1"})
    email = str(rows[0].get("email") or "") if rows else ""
    mailed = bool(base and email) and notify.send_customer_mail(
        email, "info_needed", {"clinic_name": view.name, "url": f"{base}/{view.slug}/onboarding"},
    )
    if not mailed:
        ops.set_next(view, "remind_customer", "정보 입력 재촉 메일을 보내지 못함 — 사람 확인 필요")
        return
    ops.event(view.slug, INFO_REMINDER_EVENT, "정보 입력 재촉 메일 보냄", level="action")
    ops.patch_ops(view, {"last_reminder_at": iso(now())})
    ops.set_next(view, "wait_customer", "정보 입력 재촉 메일 보냄, 답 기다리는 중")


def run_generate(ops: Ops, view: BrandView) -> bool:
    if ops.dry_run:
        log(f"  [dry-run] {view.slug}: onboard-generate.ts 실행")
        return True
    if not budget_allows(ops, view, estimate=GENERATE_ESTIMATE_USD, unapproved=True):
        return False
    # 문의 요약이 있으면 02 가 읽는 brands/<slug>/inquiries.json 을 요약과 맞춘다(요약만으로 만든 파일).
    # 첨부가 꺼진 병원은 동기화하지 않고, 남은 요약이 있으면 지운다.
    if view.ops.get("inquiry_enabled") is not True:
        inquiry_summary.purge_stored_summary(ops.db, view.slug, Path(view.brand_dir))
    elif inquiry_summary.sync_signals_from_db(ops.db, view.slug, Path(view.brand_dir)):
        ops.event(view.slug, "inquiry.signals", "문의 요약을 질문 생성 입력에 반영", level="info")
    ops.event(view.slug, "generate.start", "팩트북·config·질문 생성 시작 (onboard-generate.ts)", level="action")
    ops.set_next(view, "generating", "생성 실행 중")
    invocation_id = f"tick-{uuid.uuid4().hex}"
    ok, out = run_cmd(
        ["npx", "tsx", "scripts/onboard-generate.ts", "--brand", view.slug,
         "--budget-usd", f"{GENERATE_BUDGET_USD:g}", "--invocation-id", invocation_id],
        cwd=DASHBOARD_DIR, timeout=GENERATE_TIMEOUT_S,
    )
    record_cycle_spend(ops, view, generation_cost(view, invocation_id), stage="generate")
    if not ok:
        ops.record_failure(view, "generate", out)
        return False
    ops.clear_failures(view)
    # 상태(generating → prompts_review)는 스크립트가 DB 에서 바꿨다. 다시 읽어 같은 tick 에 next_action 을 맞춘다.
    refresh_onboarding(ops, view)
    ops.event(view.slug, "generate.ok", "생성 완료 → 질문 검수 시작(고객 확인 대기)", level="action")
    mail_prompts_ready(ops, view)
    return True


def refresh_onboarding(ops: Ops, view: BrandView) -> None:
    """다른 프로세스(스크립트·화면)가 바꾼 온보딩 행을 다시 읽는다. 못 읽으면 그대로 둔다(다음 tick 이 맞춘다)."""
    try:
        rows = ops.db.select("brand_onboarding", {"select": ONBOARDING_COLUMNS, "brand_slug": f"eq.{view.slug}"})
    except Exception as exc:
        log(f"  {view.slug}: 온보딩 행 다시 읽기 실패: {type(exc).__name__}")
        return
    if rows:
        view.onboarding = rows[0]


# ---------------------------------------------------------------------------
# requests (상태판 버튼)
# ---------------------------------------------------------------------------


def _budget_result(view: BrandView) -> Dict[str, Any]:
    if view.ops.get("next_action") == BUDGET_BLOCKED:
        return {"error": view.ops.get("next_action_note")}
    if view.ops.get("held_reason"):
        return {"held": view.ops.get("held_reason")}
    return {}


def handle_request(ops: Ops, view: BrandView, req: Dict[str, Any]) -> None:
    kind = str(req.get("kind") or "")
    payload = req.get("payload") or {}
    rid = req.get("id")

    def finish(status: str, result: Optional[Dict[str, Any]] = None) -> None:
        if ops.dry_run:
            return
        ops.db.patch("ops_requests", {"id": f"eq.{rid}"},
                     {"status": status, "finished_at": iso(now()), "result": result or {}})

    if not ops.dry_run:
        ops.db.patch("ops_requests", {"id": f"eq.{rid}"}, {"status": "running", "started_at": iso(now())})
    ops.event(view.slug, "request.start", f"요청 처리: {kind}", level="action", payload={"request_id": rid, "payload": payload})
    try:
        if kind == "run_audit" and str(payload.get("mode") or "") in ENGINE_HOLD_MODES:
            # 엔진 실패 보류에 대한 운영자 선택. 보류를 풀고 같은 tick 안에서 바로 이어 간다.
            ok, result = resume_held_run(ops, view, partial=payload.get("mode") == PUBLISH_PARTIAL_MODE)
            finish("done" if ok else "failed", result)
        elif kind in {"run_audit", "postprocess_publish"} and is_held(view):
            # 보류 중인 run 을 사람이 먼저 공개하거나 폐기해야 한다. last_audit_run_id 를 덮어쓰면 보류 run 을 잃는다.
            ops.event(view.slug, "request.skip", f"{kind}: 공개 보류 중이라 실행하지 않음", level="warn")
            finish("failed", {"error": "held"})
        elif kind == "run_audit":
            mode = str(payload.get("mode") or "fresh")
            max_calls = payload.get("max_calls")
            ok = execute_cycle(ops, view, mode=mode, reason="상태판 요청(지금 측정)",
                               max_calls=int(max_calls) if max_calls else None,
                               force=bool(view.ops.get("force_next")), recheck_engines=True)
            finish("done" if ok else "failed", _budget_result(view))
        elif kind == "postprocess_publish":
            # 사용자는 "측정 비용 없음"을 보고 눌렀다 — 채택할 run 이 없으면 새 측정으로 넘어가지 않는다.
            if not local_unpublished_run(view):
                ops.event(view.slug, "request.skip", "발행할 미발행 run 이 로컬에 없음", level="warn")
                finish("failed", {"error": "no_unpublished_run"})
            else:
                ok = execute_cycle(ops, view, mode="adopt", reason="상태판 요청(기존 run 발행)")
                finish("done" if ok else "failed", _budget_result(view))
        elif kind == "unblock":
            ops.patch_ops(view, {"blocked_reason": None, "blocked_at": None,
                                 "consecutive_failures": 0, "force_next": True})
            ops.event(view.slug, "unblock", "차단 해제 — 다음 실행은 --force 로 1회 재시도", level="action")
            finish("done")
        elif kind == "pause_cycle":
            ops.patch_ops(view, {"cycle_enabled": False})
            finish("done")
        elif kind == "resume_cycle":
            ops.patch_ops(view, {"cycle_enabled": True})
            finish("done")
        elif kind == "report_sent":
            ops.patch_ops(view, {"report_sent_at": iso(now()), "report_due_run_id": None})
            ops.event(view.slug, "report.sent", "리포트 발송 체크됨", level="action")
            finish("done")
        elif kind == "reminder_sent":
            ops.patch_ops(view, {"last_reminder_at": iso(now())})
            ops.event(view.slug, "reminder.sent", "고객 리마인드 발송 체크됨", level="action")
            finish("done")
        elif kind == "set_limits":
            allowed = {"max_calls", "max_cost_usd", "audit_interval_days", "next_audit_at", "engines"}
            data = {k: v for k, v in payload.items() if k in allowed}
            if "engines" in data:
                engines = engine_list(data["engines"] if isinstance(data["engines"], str)
                                      else ",".join(str(e) for e in data["engines"] or []))
                if not engines or not set(engines) <= ALLOWED_ENGINES:
                    finish("failed", {"error": f"엔진 목록이 올바르지 않음: {data['engines']!r}"})
                    return
                data["engines"] = ",".join(engines)
                # 엔진을 줄여도 실패로 멈춘 run 이 있으면 다음 측정은 그 run 을 잇는다(resumable_failed_run).
                ops.event(view.slug, "engines.changed",
                          f"측정 엔진 변경: {view.ops.get('engines') or CLINIC_ENGINES} → {data['engines']}",
                          level="action", payload={"from": view.ops.get("engines"), "to": data["engines"]})
            if data:
                ops.patch_ops(view, data)
            finish("done", {"applied": data})
        else:
            finish("failed", {"error": f"알 수 없는 요청 종류: {kind}"})
    except Exception as exc:
        log(traceback.format_exc())
        ops.event(view.slug, "request.error", f"요청 {kind} 처리 중 예외: {exc}", level="error")
        finish("failed", {"error": str(exc)})


# ---------------------------------------------------------------------------
# per-brand automatic step
# ---------------------------------------------------------------------------


def waiting_after_failure(ops: Ops, view: BrandView) -> bool:
    """최근 실패한 브랜드는 잠시 재시도하지 않는다. 사람이 unblock 하면 실패 수가 0 이 되어 바로 풀린다."""
    if int(view.ops.get("consecutive_failures") or 0) <= 0:
        return False
    since = hours_since(view.ops.get("last_failure_at"))
    if since is None or since >= RETRY_BACKOFF_HOURS:
        return False
    ops.set_next(view, "retry_wait", f"직전 실패 — {RETRY_BACKOFF_HOURS:g}시간 뒤 자동 재시도")
    return True


def is_held(view: BrandView) -> bool:
    return view.status == "held" or bool(view.ops.get("held_reason"))


def kst_month(dt: datetime) -> str:
    return dt.astimezone(budget_guard.KST).strftime("%Y-%m")


def kst_day(dt: datetime) -> str:
    return dt.astimezone(budget_guard.KST).strftime("%Y-%m-%d")


def maybe_enqueue_content(ops: Ops, view: BrandView) -> None:
    """이번 달(KST) 첫 발행이 끝난 병원에 월간 콘텐츠 요청을 넣는다.

    재측정이 막혀 있어도 이미 공개된 진단으로 글을 쓸 수 있으므로 측정 상태와 무관하다.
    last_content_batch_at 은 일꾼이 그 달을 끝냈을 때만 찍는다. 그전에는 열린 요청이 없고 최근 6시간 안에
    넣은 요청도 없을 때 다시 넣는다(재시도 소진 뒤 복구). 일괄 생성이 멱등이고 달 상한이 있어 안전하다.
    """
    if not view.onboarding or view.status != "live":
        return
    published = parse_ts(view.ops.get("last_published_at"))
    if published is None:
        return
    month = kst_month(now())
    if kst_month(published) != month:
        return
    last = parse_ts(view.ops.get("last_content_batch_at"))
    request = {"brand_slug": view.slug, "kind": "generate_content", "status": "pending", "payload": {"month": month}}
    if last is not None and kst_month(last) == month:
        # 공개 게이트를 켜면 기다리던 이번 달 글을 비용 없이 공개한다. 달마다 한 번만 시도한다.
        release_kind = f"{CONTENT_RELEASE_EVENT}:{month}"
        if (
            view.ops.get("content_hold_reason") != "awaiting_medical_eval"
            or os.environ.get("CLINIC_CONTENT_AUTOPUBLISH") != "1"
            or ops.dry_run
            or _event_exists(ops, view.slug, release_kind)
        ):
            return
        ops.db.insert("ops_requests", [request])
        ops.event(view.slug, release_kind, f"공개 게이트 켜짐 — {month} 콘텐츠 공개 요청", level="action")
        return
    if ops.dry_run:
        log(f"  [dry-run] {view.slug}: {month} 콘텐츠 일괄 생성 요청")
        return
    base = {"select": "id", "brand_slug": f"eq.{view.slug}", "kind": "eq.generate_content", "limit": "1"}
    if ops.db.select("ops_requests", {**base, "status": "in.(pending,running)"}):
        return
    cooldown_start = iso(now() - timedelta(hours=CONTENT_RETRY_HOURS))
    if ops.db.select("ops_requests", {**base, "created_at": f"gte.{cooldown_start}"}):
        return
    ops.db.insert("ops_requests", [request])
    ops.event(view.slug, "content.enqueued", f"{month} 콘텐츠 일괄 생성 요청", level="action", payload={"month": month})


# ---------------------------------------------------------------------------
# AI 오답 감시(fact_watch) — 유료 단계라 스위치(CLINIC_FACT_WATCH=1)가 켜졌을 때만 돈다.
# 어떤 실패도 밖으로 내보내지 않는다(측정·발행·메일·콘텐츠 요청과 무관). 고객에게는 아무것도 보내지 않는다.
# ---------------------------------------------------------------------------

FACT_WATCH_ENV = "CLINIC_FACT_WATCH"
FACT_WATCH_ESTIMATE_USD = 0.5      # can_start 예상액이자 1회 실행 상한
FACT_WATCH_MAX_CALLS = 120
FACT_WATCH_MAX_ATTEMPTS = 3
FACT_WATCH_RETRY_HOURS = 1.0
FACT_WATCH_PER_TICK = 3            # tick 한 번에 실행하는 병원 수 상한(재대조는 세지 않는다)
FACT_WATCH_MIN_BUDGET_USD = 0.01   # 남은 월 몫이 이보다 적으면 실행하지 않는다
FACT_WATCH_BUDGET_EVENT = "fact_watch.budget_blocked"          # :<run_id>
FACT_WATCH_FAILED_ALERTED_EVENT = "fact_watch.failed_alerted"  # :<run_id>
FACT_WATCH_WRONG_EVENT = "fact_watch.wrong_found"              # :<run_id>
_fact_watch_table_missing_logged = False


def maybe_fact_watch(ops: Ops, view: BrandView) -> None:
    """발행된 최신 회차의 AI 답변을 병원 정보와 대조한다(fact_watch). 스위치가 꺼져 있으면 아무 일도 하지 않는다."""
    global _fact_watch_table_missing_logged
    if os.environ.get(FACT_WATCH_ENV) != "1":
        return
    if is_held(view) or view.ops.get("blocked_reason"):  # 보류·차단된 병원에서는 새 유료 단계를 돌리지 않는다
        return
    try:
        from fact_watch import store as fw_store
    except Exception as exc:
        log(f"  {view.slug}: AI 오답 감시 모듈을 읽지 못함: {type(exc).__name__}")
        return
    try:
        _fact_watch(ops, view)
    except Exception as exc:
        if fw_store.missing_table(exc):  # 0027 미적용 — 기능을 조용히 끈다
            if not _fact_watch_table_missing_logged:
                log("AI 오답 감시 표 없음 — 0027_ai_fact_watch.sql 적용 전까지 건너뜀")
                _fact_watch_table_missing_logged = True
            return
        log(f"  {view.slug}: AI 오답 감시 실패: {type(exc).__name__}: {str(exc)[:200]}")


def _fact_watch(ops: Ops, view: BrandView) -> None:
    from fact_watch import contracts as fw_contracts, extract as fw_extract, run as fw_run, store as fw_store
    from fact_watch.reference import reference_from_onboarding, reference_hash

    if not view.onboarding or view.status != "live":
        return
    run_id = _published_run(view)
    if not run_id:
        return
    run_dir = resolve_run_dir(os.path.join(view.results_dir, "runs"), run_id, require_directory=True)
    if not run_dir:
        log(f"  {view.slug}: AI 오답 감시 — 발행 회차 {run_id} 폴더가 이 머신에 없음")
        return
    existing = fw_store.load_check(ops.db, view.slug, run_id)
    onboarding = fw_store.load_onboarding(ops.db, view.slug) or dict(view.onboarding)
    try:
        brand_cfg = json.loads(Path(view.cfg_path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        brand_cfg = {}
    if not isinstance(brand_cfg, dict):
        brand_cfg = {}
    reference = reference_from_onboarding(onboarding, brand_cfg)
    ref_hash = reference_hash(reference)
    competitors = fw_run.competitor_names(brand_cfg)
    prompts_csv = os.path.join(view.brand_dir, "prompts.csv")
    status = str(existing.get("status") or "") if existing else ""

    if status == "done":
        stale = existing.get("reference_hash") != ref_hash or any(
            f.get("comparator_version") != fw_contracts.COMPARATOR_VERSION for f in existing.get("findings") or [])
        if stale:
            _fact_watch_recompare(ops, view, run_id, run_dir, existing, reference, competitors, prompts_csv)
        return
    if status in {"failed", "pending"}:
        if int(existing.get("attempts") or 0) >= FACT_WATCH_MAX_ATTEMPTS:
            _fact_watch_alert_failed(ops, view, run_id, existing)
            return
        since = hours_since(existing.get("last_attempt_at"))
        if since is not None and since < FACT_WATCH_RETRY_HOURS:
            return
    elif status not in {"", "skipped"}:
        return

    if not fw_run.has_reference(reference):  # 돈을 써도 전부 '기준 없음'이 된다 — 부르지 않는다
        if status == "skipped":
            return
        if ops.dry_run:
            log(f"  [dry-run] {view.slug}: AI 오답 감시 기준 없음 — 건너뜀 run={run_id}")
            return
        fw_store.save_check(ops.db, fw_run.run_check(
            slug=view.slug, run_id=run_id, run_dir=run_dir, reference=reference, client=None,
            budget_usd=0.0, max_calls=0, prior=existing))
        log(f"  {view.slug}: AI 오답 감시 기준 없음 — 건너뜀(run={run_id})")
        return

    started = int(getattr(ops, "_fact_watch_runs", 0) or 0)
    if started >= FACT_WATCH_PER_TICK:
        log(f"  {view.slug}: AI 오답 감시 — 이번 tick 상한 {FACT_WATCH_PER_TICK}곳 도달, 다음 tick 에")
        return
    if ops.dry_run:
        log(f"  [dry-run] {view.slug}: AI 오답 감시 실행 run={run_id}")
        return

    at = now()
    allowed, reason = budget_guard.can_start(ops.db, view.slug, FACT_WATCH_ESTIMATE_USD, at)
    left = 0.0
    if allowed:
        try:
            left = budget_guard.fact_check_left_usd(ops.db, view.slug, at)
        except Exception as exc:
            allowed, reason = False, f"비용 원장을 읽지 못해 시작하지 않음: {type(exc).__name__}"
        else:
            if left < FACT_WATCH_MIN_BUDGET_USD:
                allowed = False
                reason = (f"이번 달 오답 감시 상한 ${budget_guard.FACT_CHECK_MONTH_CAP_USD:g} 소진"
                          f"(남은 ${left:.2f})")
    if not allowed:
        kind = f"{FACT_WATCH_BUDGET_EVENT}:{run_id}"
        if not _event_exists(ops, view.slug, kind):  # 회차당 한 번만 남긴다
            ops.event(view.slug, kind, f"AI 오답 감시 건너뜀(예산): {reason}", level="warn",
                      payload={"run_id": run_id, "reason": reason})
        return

    ops._fact_watch_runs = started + 1  # type: ignore[attr-defined]
    retrying = status in {"failed", "pending"}
    prior = existing if retrying else None
    attempts = (int(existing.get("attempts") or 0) if retrying else 0) + 1
    model = fw_extract.extract_model()
    pending_row = {
        "brand_slug": view.slug, "run_id": run_id, "status": "pending", "attempts": attempts,
        "last_attempt_at": iso(at), "model": model, "extractor_version": fw_contracts.EXTRACTOR_VERSION,
        "reference_hash": ref_hash, "reference_snapshot": reference,
    }
    fw_store.save_check(ops.db, pending_row)  # 중간에 죽어도 시도로 센다. 못 쓰면 돈을 쓰지 않는다
    meter: Dict[str, float] = {"cost_usd": 0.0}
    try:
        client = fw_extract.make_client()
        row = fw_run.run_check(
            slug=view.slug, run_id=run_id, run_dir=run_dir, reference=reference, client=client,
            budget_usd=min(FACT_WATCH_ESTIMATE_USD, left), max_calls=FACT_WATCH_MAX_CALLS, competitors=competitors,
            prior=prior, attempts=attempts, model=model,
            cache_path=fw_run.default_cache_path(view.brand_dir, run_id), prompts_csv=prompts_csv, meter=meter)
    except Exception as exc:
        prior_cost = float((prior or {}).get("cost_usd") or 0)
        row = {**pending_row, "status": "failed", "error": f"run_error:{type(exc).__name__}"[:200],
               "cost_usd": round(prior_cost + float(meter.get("cost_usd") or 0), 4)}
    cost = float(meter.get("cost_usd") or 0)
    try:
        budget_guard.record_spend(ops.db, view.slug, "fact_check", cost)  # 실패한 시도라도 쓴 돈은 남긴다
    except Exception as exc:
        ops.event(view.slug, "fact_watch.spend_record_failed",
                  f"AI 오답 감시 비용 원장 기록 실패(${cost:.4f}): {type(exc).__name__}", level="error")
    fw_store.save_check(ops.db, row)
    ops.event(view.slug, "fact_watch.checked",
              f"AI 오답 감시 {row['status']} — 답변 {row.get('answers_checked', 0)}/{row.get('answers_total', 0)}"
              f" 확인, ${cost:.4f}" + (f" ({row['error']})" if row.get("error") else ""),
              payload={"run_id": run_id, "status": row["status"], "attempts": attempts, "cost_usd": round(cost, 4)})
    if row["status"] in {"failed", "pending"} and attempts >= FACT_WATCH_MAX_ATTEMPTS:
        _fact_watch_alert_failed(ops, view, run_id, row)
    if row.get("findings"):
        _fact_watch_report_wrong(ops, view, run_id, row["findings"])


def _fact_watch_recompare(ops: Ops, view: BrandView, run_id: str, run_dir: str, existing: Dict[str, Any],
                          reference: Dict[str, Any], competitors: List[str], prompts_csv: str) -> None:
    """기준이나 대조 규칙이 바뀌었다 — 저장된 claims 로 LLM 없이 findings 를 다시 만든다(비용 0)."""
    from fact_watch import run as fw_run, store as fw_store
    from fact_watch.reference import reference_hash

    if ops.dry_run:
        log(f"  [dry-run] {view.slug}: AI 오답 감시 재대조 run={run_id}")
        return
    try:
        answers = {a["call_key"]: a for a in fw_run.load_answers(run_dir, prompts_csv)}
    except fw_run.AnswersUnreadable:
        answers = None
    claims, findings = fw_run.recompare(reference, existing.get("claims") or [], answers=answers,
                                        competitors=competitors)
    fw_store.save_check(ops.db, {
        "brand_slug": view.slug, "run_id": run_id, "reference_hash": reference_hash(reference),
        "reference_snapshot": reference, "claims": claims, "findings": findings,
    })
    ops.event(view.slug, "fact_watch.recompared", f"AI 오답 감시 재대조(기준·규칙 변경) run={run_id}",
              payload={"run_id": run_id})
    _fact_watch_report_wrong(ops, view, run_id, findings)


def _fact_watch_alert_failed(ops: Ops, view: BrandView, run_id: str, row: Dict[str, Any]) -> None:
    """3회 실패하면 운영자에게 한 번 알린다. 못 보냈으면 기록을 안 남겨 다음 tick 이 다시 보낸다."""
    kind = f"{FACT_WATCH_FAILED_ALERTED_EVENT}:{run_id}"
    if ops.dry_run or _event_exists(ops, view.slug, kind):
        return
    if notify.alert_operator(
        f"[clinic-auto] AI 오답 감시 {FACT_WATCH_MAX_ATTEMPTS}회 실패: {view.name}",
        _with_link(f"run={run_id}\n{row.get('error') or ''}\n\n자동 재시도는 멈췄습니다.", view.slug),
    ):
        ops.event(view.slug, kind, f"AI 오답 감시 {FACT_WATCH_MAX_ATTEMPTS}회 실패 — 운영자 알림", level="warn",
                  payload={"run_id": run_id, "error": row.get("error")})


def _fact_watch_report_wrong(ops: Ops, view: BrandView, run_id: str, findings: List[Dict[str, Any]]) -> None:
    """숨기지 않은 1·2단계 finding 이 직전 확인 회차에 없던 것이면 운영 이벤트를 회차당 한 번 남긴다(발송 없음)."""
    from fact_watch import store as fw_store

    kind = f"{FACT_WATCH_WRONG_EVENT}:{run_id}"
    dismissed = fw_store.load_dismissed_keys(ops.db, view.slug)
    keys = fw_store.wrong_keys(findings, dismissed)
    if not keys:
        return
    previous = next((r for r in fw_store.load_checks(ops.db, view.slug, status="done")
                     if str(r.get("run_id")) != run_id), None)
    seen = set(fw_store.wrong_keys((previous or {}).get("findings") or []))
    new = [k for k in keys if k not in seen]
    if not new or _event_exists(ops, view.slug, kind):
        return
    ops.event(view.slug, kind, f"AI 답변에 틀린 병원 정보 {len(new)}건 새로 발견(숨기지 않은 1·2단계 {len(keys)}건)",
              level="warn", payload={"run_id": run_id, "wrong": len(keys), "new": len(new), "keys": new[:20]})


# ---------------------------------------------------------------------------
# 지도 정보 일치 점검(map_audit) — 지도 API 키가 하나라도 있을 때만 돈다(키가 없으면 DB 도 읽지 않는다).
# 월 1회(KST 달), 실패하면 하루 1회 재시도. 구글(유료)은 예산 게이트를 지난다. 어떤 실패도 밖으로 내보내지 않는다.
# 고객에게는 아무것도 보내지 않는다 — 결과는 수정 목록(map: 항목)에만 보인다.
# ---------------------------------------------------------------------------

MAP_CHECK_PER_TICK = 5                         # tick 한 번에 점검하는 병원 수 상한(병원당 HTTP 최대 6건)
MAP_CHECK_ATTEMPT_EVENT = "map_check.attempted"  # :<KST 날짜> — 하루 1회 제한 표지(호출 전에 남긴다)
_map_check_column_missing_logged = False


def _map_column_missing(exc: BaseException) -> bool:
    text = str(exc)
    return "last_map_check_at" in text and any(
        sign in text for sign in ("PGRST204", "42703", "does not exist", "Could not find"))


def _log_map_column_missing() -> None:
    global _map_check_column_missing_logged
    if not _map_check_column_missing_logged:
        log("지도 점검 열 없음 — 0029_map_check.sql 적용 전까지 건너뜀")
        _map_check_column_missing_logged = True


def maybe_map_check(ops: Ops, view: BrandView) -> None:
    """병원 상호·주소·전화가 지도(네이버·카카오·구글)에 병원 정보와 같게 올라가 있는지 월 1회 점검한다."""
    try:
        from map_audit import platforms as map_platforms

        if not map_platforms.available_platforms():
            return
    except Exception as exc:
        log(f"  {view.slug}: 지도 점검 모듈을 읽지 못함: {type(exc).__name__}")
        return
    if is_held(view) or view.ops.get("blocked_reason"):  # 보류·차단된 병원에서는 점검(구글 유료 포함)하지 않는다
        return
    try:
        _map_check(ops, view)
    except Exception as exc:
        if _map_column_missing(exc):
            _log_map_column_missing()
            return
        log(f"  {view.slug}: 지도 점검 실패: {type(exc).__name__}")  # 예외 문자열은 남기지 않는다


def _map_check(ops: Ops, view: BrandView) -> None:
    from fact_watch import store as fw_store
    from fact_watch.reference import reference_from_onboarding
    from map_audit import collect as map_collect

    if not view.onboarding or view.status != "live":
        return
    if "last_map_check_at" not in view.ops:  # 0029 미적용 — 시각을 찍을 수 없으면 매시 다시 돌게 되므로 돌지 않는다
        _log_map_column_missing()
        return
    at = now()
    if not site_cycle.is_due(view.ops.get("last_map_check_at"), at):
        return
    if ops.dry_run:
        log(f"  [dry-run] {view.slug}: 지도 정보 점검")
        return
    started = int(getattr(ops, "_map_check_runs", 0) or 0)
    if started >= MAP_CHECK_PER_TICK:
        log(f"  {view.slug}: 지도 점검 — 이번 tick 상한 {MAP_CHECK_PER_TICK}곳 도달, 다음 tick 에")
        return
    marker = f"{MAP_CHECK_ATTEMPT_EVENT}:{kst_day(at)}"
    if _event_exists(ops, view.slug, marker):  # 오늘 이미 시도했다(전부 실패했으면 내일 다시)
        return
    onboarding = fw_store.load_onboarding(ops.db, view.slug) or dict(view.onboarding)
    try:
        brand_cfg = json.loads(Path(view.cfg_path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        brand_cfg = {}
    if not isinstance(brand_cfg, dict):
        brand_cfg = {}
    reference = reference_from_onboarding(onboarding, brand_cfg)
    if not map_collect.reference_ready(reference):  # 검색할 수 없다 — 호출·기록 없이 끝(기준이 생기면 그 tick 에 돈다)
        log(f"  {view.slug}: 지도 점검 — 병원 이름·주소(시군구) 기준 없음, 건너뜀")
        return

    # 호출 전 표지. 못 쓰면 하루 1회 제한을 지킬 수 없으니 부르지 않는다(예외가 그대로 올라가 위에서 잡힌다).
    ops.db.insert("ops_events", [{"brand_slug": view.slug, "level": "info", "kind": marker,
                                  "message": "지도 정보 점검 시작", "payload": {}}])
    ops._map_check_runs = started + 1  # type: ignore[attr-defined]

    def spend(cost: float) -> None:
        try:
            budget_guard.record_spend(ops.db, view.slug, "map_check", cost)
        except Exception as exc:
            ops.event(view.slug, "map_check.spend_record_failed",
                      f"지도 점검 비용 원장 기록 실패(${cost:.4f}): {type(exc).__name__}", level="error")

    report = map_collect.run_map_check(
        reference, name=onboarding.get("display_name") or brand_cfg.get("brand_name"),
        google_gate=map_collect.db_google_gate(ops.db, view.slug, at), on_google_spend=spend, now=at,
        log=lambda msg: log(f"  {view.slug}: {msg}"))
    # 확인 못 한 플랫폼은 직전 보고서의 마지막 확인 결과를 이어받는다. 확인된 것이 하나도 없으면 쓰지 않는다.
    written = map_collect.finalize_report(view.brand_dir, report, now=at)
    # 이벤트는 이번 시도 결과만 센다(이어받은 플랫폼은 이번 상태 = last_attempt_state).
    states = {p: v.get("last_attempt_state") or v.get("state") for p, v in report["platforms"].items()}
    carried = sorted(p for p, v in report["platforms"].items() if v.get("carried"))
    fresh = [f for f in report["findings"] if f.get("platform") not in carried]
    wrong = sum(1 for f in fresh if f.get("verdict") == "wrong")
    check = sum(1 for f in fresh if f.get("verdict") == "needs_check")
    if map_collect.checked_now(report):  # 이어받은 것은 세지 않는다
        ops.patch_ops(view, {"last_map_check_at": report["checked_at"]})
    ops.event(view.slug, "map_check.checked",
              "지도 정보 점검 — " + ", ".join(f"{p} {s}" for p, s in states.items())
              + f" · 다름 {wrong}건 · 확인 필요 {check}건"
              + (f" · 지난 결과 이어받음: {', '.join(carried)}" if carried else ""),
              level="warn" if wrong else "info",
              payload={"states": states, "wrong": wrong, "needs_check": check, "carried": carried})
    if not written:
        return
    synced, out = site_cycle.sync_status(view)
    if not synced:
        ops.event(view.slug, "map_check.sync_failed", f"지도 점검 결과 동기화 실패: {out}"[:500], level="warn")


def alert_info_change_requests(ops: Ops, only: Optional[str] = None) -> None:
    """병원이 보낸 정보 변경 요청마다 운영자 알림 한 번. 못 보냈으면 다음 tick 이 다시 보낸다."""
    if ops.dry_run:
        return
    params = {"select": "id,brand_slug,note", "kind": f"in.({','.join(sorted(BOARD_REQUEST_KINDS))})", "status": "eq.pending"}
    if only:
        params["brand_slug"] = f"eq.{only}"
    for req in ops.db.select("ops_requests", params):
        slug = str(req.get("brand_slug") or "")
        kind = f"{INFO_CHANGE_ALERTED_EVENT}:{req.get('id')}"
        if _event_exists(ops, slug, kind):
            continue
        if notify.alert_operator(f"[clinic-auto] 병원 정보 변경 요청: {slug}", _with_link(str(req.get("note") or ""), "")):
            ops.event(slug, kind, "병원 정보 변경 요청 — 운영자 알림", level="action")


def alert_research_stale(ops: Ops, view: BrandView) -> None:
    """가입 후 한 시간이 지나도 조사가 끝나지 않으면 운영자에게 한 번 알린다. 고객은 그동안 정보 입력 화면을 못 본다."""
    started = parse_ts((view.onboarding or {}).get("created_at"))
    if ops.dry_run or started is None or now() - started < timedelta(hours=RESEARCH_STALE_HOURS):
        return
    try:
        if _event_exists(ops, view.slug, RESEARCH_STALE_EVENT):
            return
    except Exception as exc:  # 기록을 못 읽으면 보내지 않는다 — 중복 알림을 막는 쪽으로 틀린다
        log(f"  {view.slug}: 조사 지연 알림 기록을 못 읽어 건너뜀: {type(exc).__name__}")
        return
    if notify.alert_operator(
        f"[clinic-auto] 사전 조사 지연: {view.name}",
        _with_link(f"가입 후 {RESEARCH_STALE_HOURS}시간이 지나도 조사가 끝나지 않았습니다. 일꾼과 예산 상한을 확인해 주세요", view.slug),
    ):
        ops.event(view.slug, RESEARCH_STALE_EVENT, "사전 조사 지연 — 운영자 알림", level="warn")


def tick_brand(ops: Ops, view: BrandView) -> None:
    status = view.status
    ob = view.onboarding or {}
    o = view.ops
    blocked = bool(o.get("blocked_reason"))

    if o.get("inquiry_enabled") is not True and not ops.dry_run:  # 철회: 저장된 문의 요약을 지운다
        try:
            inquiry_summary.purge_stored_summary(ops.db, view.slug, Path(view.brand_dir))
        except Exception as exc:
            log(f"  {view.slug}: 문의 요약 정리 실패: {type(exc).__name__}")

    try:
        maybe_enqueue_content(ops, view)
    except Exception as exc:  # 다음 tick 이 다시 시도한다. 측정 판단을 막지 않는다.
        log(f"  {view.slug}: 콘텐츠 요청 실패: {type(exc).__name__}: {exc}")

    try:
        maybe_fact_watch(ops, view)
    except Exception as exc:  # 스위치(CLINIC_FACT_WATCH=1)가 꺼져 있으면 아무 일도 하지 않는다. 어떤 실패도 뒤를 막지 않는다.
        log(f"  {view.slug}: AI 오답 감시 실패: {type(exc).__name__}")

    try:
        maybe_map_check(ops, view)
    except Exception as exc:  # 지도 키가 없으면 아무 일도 하지 않는다. 어떤 실패도 뒤를 막지 않는다.
        log(f"  {view.slug}: 지도 점검 실패: {type(exc).__name__}")

    # 발행은 이미 끝난 일이다. 뒤의 측정이 막히거나 보류돼도 결과 메일은 나가야 한다.
    if o.get("report_due_run_id"):
        mail_results_ready(ops, view, str(o.get("report_due_run_id")))
    if is_held(view):
        wait_on_hold(ops, view)
        return
    if blocked:
        alert_blocked_once(ops, view)
        ops.set_next(view, "blocked", str(o.get("blocked_reason")))
        return

    if status in {"created", "researching"}:
        alert_research_stale(ops, view)
        ops.set_next(view, "wait_research", "사전 조사 진행 중")
    elif status == "research_failed":
        ops.set_next(view, "research_failed", "조사 실패 — onboard.ts --research-only 로 재시도")
    elif status == "awaiting_customer":
        remind_customer_info(ops, view)
    elif status in {"submitted", "operator_confirming"}:
        ops.set_next(view, "confirm_design",
                     _with_link("고객 답변 도착 — 측정 설계 확정 필요", f"{view.slug}/onboarding/confirm"))
    elif status == "generating":
        # 문의 파일이 방금 올라와 요약 중이면 최대 10분 기다린다. 그 뒤에는 요약 없이 생성한다.
        if inquiry_summary.should_wait_for_upload(ops.db, view.slug):
            ops.set_next(view, "wait_inquiries", "문의 요약 대기 (최대 10분)")
            return
        if waiting_after_failure(ops, view):
            return
        run_generate(ops, view)
        if view.ops.get("next_action") == BUDGET_BLOCKED:
            return
        if view.status == "generating":
            ops.set_next(view, "generating", "생성 재시도 대기")
        else:
            ops.set_next(view, *next_action_for(view.status))
    elif status == "prompts_review":
        # 생성이 전이 직후 죽었어도 메일은 나가야 한다. 이미 보냈으면 아무 일도 없다.
        mail_prompts_ready(ops, view)
        remind_prompts_review(ops, view)
        ops.set_next(view, "prompts_review", "고객 질문 확인 대기 — 확인 버튼을 누르면 측정 시작")
    elif status in {"audit_ready", "auditing"}:
        if waiting_after_failure(ops, view):
            return
        mode = "adopt" if local_unpublished_run(view) else "fresh"
        execute_cycle(ops, view, mode=mode, reason="온보딩 첫 측정",
                      force=bool(o.get("force_next")))
    elif status == "gate":
        # 일꾼이 점검 중 죽었거나 발행이 실패했다. 다시 재지 않고 같은 run 으로 잇는다.
        if waiting_after_failure(ops, view):
            return
        run_id = str(o.get("last_audit_run_id") or "")
        if ops.dry_run:
            log(f"  [dry-run] {view.slug}: 공개 점검 재개 run={run_id}")
        elif run_id:
            gate_then_publish(ops, view, run_id, "온보딩 첫 측정(공개 점검 재개)")
        else:
            hold_run(ops, view, "", [gate.INPUT_UNREADABLE], "first")
    elif status == "live":
        ready = ready_unpublished_run(view)
        if ready:
            if waiting_after_failure(ops, view):
                return
            if ops.dry_run:
                log(f"  [dry-run] {view.slug}: 공개 점검 재개 run={ready}")
            else:
                gate_then_publish(ops, view, ready, "정기 재측정(공개 점검 재개)")
            return
        next_at = parse_ts(o.get("next_audit_at"))
        if not o.get("cycle_enabled"):
            ops.set_next(view, "paused", "정기 재측정 일시정지")
            return
        if next_at is None:
            base = parse_ts(o.get("last_published_at")) or now()
            next_at = base + timedelta(days=int(o.get("audit_interval_days") or 30))
            ops.patch_ops(view, {"next_audit_at": iso(next_at)})
            ops.event(view.slug, "cycle.schedule", f"다음 재측정 예약 {next_at.date()}")
        if now() >= next_at:
            if waiting_after_failure(ops, view):
                return
            execute_cycle(ops, view, mode="fresh", reason="정기 재측정", force=bool(o.get("force_next")))
        else:
            ops.set_next(view, "wait_cycle", f"다음 재측정 {next_at.astimezone().strftime('%m/%d')}", at=next_at)
    else:
        ops.set_next(view, "unknown", f"상태 해석 불가: {status}")


# ---------------------------------------------------------------------------
# digest
# ---------------------------------------------------------------------------


def build_digest(world: World, db: OpsDb) -> str:
    lines = [f"[clinic-auto 운영 요약 {datetime.now().strftime('%Y-%m-%d %H:%M')}]", ""]
    human = [v for v in world.views if str(v.ops.get("next_action")) in HUMAN_ACTIONS]
    auto = [v for v in world.views if v not in human]
    lines.append(f"사람이 할 일 ({len(human)})")
    for v in human:
        lines.append(f" - {v.name}: {v.ops.get('next_action_note') or v.ops.get('next_action')}")
    if not human:
        lines.append(" - 없음")
    lines.append("")
    lines.append(f"자동 진행 ({len(auto)})")
    for v in auto:
        lines.append(f" - {v.name} [{v.status}]: {v.ops.get('next_action_note') or v.ops.get('next_action')}")
    since = iso(now() - timedelta(hours=24)) or ""
    errors = db.select("ops_events", {
        "select": "brand_slug,message,created_at", "level": "in.(warn,error)",
        "created_at": f"gte.{since}", "order": "created_at.desc", "limit": "10",
    })
    lines.append("")
    lines.append(f"최근 24h 경고/오류 ({len(errors)})")
    for e in errors:
        lines.append(f" - {e.get('brand_slug') or '-'}: {e.get('message')}")
    kakao = kakao_health()
    if kakao:
        lines.append("")
        lines.append(f"카톡 수집 ({len(kakao)})")
        lines.extend(f" - {k}" for k in kakao)
    lines.append("")
    if dashboard_link():
        lines.append(f"상태판: {dashboard_link()}")
    return "\n".join(lines)


def kakao_health() -> List[str]:
    """카톡 수집기(kakao/state/queue.db) 문제 목록. 수집기를 안 쓰는 맥이면 빈 목록."""
    try:
        from kakao.collect import STATE_DIR, health_lines
        from kakao.store import Store
        path = STATE_DIR / "queue.db"
        if not path.exists():
            return []
        store = Store(path)
        try:
            return health_lines(store)
        finally:
            store.close()
    except Exception as exc:
        return [f"상태 확인 실패: {type(exc).__name__}: {exc}"]


def send_digest(text: str) -> None:
    subject = text.splitlines()[0]
    # 1) macOS 알림
    try:
        subprocess.run(
            ["osascript", "-e",
             f'display notification "상태판을 확인하세요" with title "{subject}"'],
            timeout=10, capture_output=True,
        )
    except Exception:
        pass
    # 2) 메일 (CLINIC_SMTP_*; OPS_DIGEST_TO 미설정이면 발신 주소로 자기 발송)
    if notify.alert_operator(subject, text):
        log("요약 메일 발송")


# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------


@contextlib.contextmanager
def _tick_lock() -> Iterator[bool]:
    os.makedirs(os.path.dirname(LOCK_PATH), exist_ok=True)
    with open(LOCK_PATH, "a+", encoding="utf-8") as handle:
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield False
            return
        yield True


def _load_world(db: OpsDb, **kwargs: Any) -> Optional[World]:
    try:
        return World(db, **kwargs)
    except RuntimeError as exc:
        if "brand_ops" in str(exc) or "ops_" in str(exc):
            log(f"정본 테이블 없음 — dashboard/supabase/migrations/0022_brand_ops.sql 을 먼저 적용하세요 ({exc})")
            return None
        raise


# 로그인·재설정·가입 시도 기록. 제한 창(15분·하루) 밖 행은 계산에서만 빠지고 남는다.
# Vercel cron(dashboard/lib/ops/worker-health.ts sweep, 같은 24시간)이 지우지만, cron 이 안 돌아도 쌓이지 않게
# 일꾼도 하루 한 번(KST) 지운다.
ATTEMPT_TABLES = ("auth_attempts", "signup_attempts")
ATTEMPT_RETENTION_HOURS = 24
ATTEMPTS_SWEPT_EVENT = "attempts.swept"


def sweep_attempts_daily(ops: Ops) -> None:
    if ops.dry_run:
        return
    kind = f"{ATTEMPTS_SWEPT_EVENT}:{kst_day(now())}"
    try:
        if ops.db.select("ops_events", {"select": "kind", "kind": f"eq.{kind}", "limit": "1"}):
            return
    except Exception as exc:
        log(f"! 시도 기록 정리 확인 실패: {type(exc).__name__}")
        return
    cutoff = iso(now() - timedelta(hours=ATTEMPT_RETENTION_HOURS)) or ""
    removed: Dict[str, int] = {}
    for table in ATTEMPT_TABLES:
        try:
            removed[table] = len(ops.db.delete(table, {"created_at": f"lt.{cutoff}"}))
        except Exception as exc:  # 다음 tick 이 다시 한다(기록을 남기지 않았으므로)
            log(f"! {table} 정리 실패: {type(exc).__name__}")
            return
    ops.event(None, kind, f"오래된 시도 기록 정리: {removed}", payload=removed)


def run_pass(db: OpsDb, *, only: Optional[str] = None, dry_run: bool = False, quiet: bool = False) -> int:
    """tick 1회. 다른 tick 이 돌고 있으면 건너뛴다. quiet 면(60초 일꾼) 한 일이 없을 때 기록을 남기지 않는다."""
    with _tick_lock() as acquired:
        if not acquired:
            if not quiet:
                log("다른 tick 이 실행 중 — 이번 tick 건너뜀")
            return 0

        world = _load_world(db, only=only, create_dirs=not dry_run)
        if world is None:
            return 2

        ops = Ops(db, dry_run=dry_run)
        if not quiet:
            log(f"tick 시작 — 브랜드 {len(world.views)}개{' (dry-run)' if dry_run else ''}")
        summary: Dict[str, Any] = {"brands": {}, "requests": 0}

        # 0) 24시간이 지난 문의 글은 처리 중 크래시·고아여도 여기서 지운다. 실패해도 tick 은 계속 돈다.
        if not dry_run:
            try:
                inquiry_summary.cleanup_expired_uploads(db)
            except Exception as exc:
                log(f"! 만료 문의 정리 실패: {type(exc).__name__}")
            sweep_attempts_daily(ops)

        # 1) 상태판 요청 먼저
        params = {"status": "eq.pending", "order": "created_at"}
        if only:
            params["brand_slug"] = f"eq.{only}"
        pending = tick_requests(db.select("ops_requests", params))
        by_slug = {v.slug: v for v in world.views}
        for req in pending:
            view = by_slug.get(str(req.get("brand_slug")))
            if not view:
                if not dry_run:
                    db.patch("ops_requests", {"id": f"eq.{req['id']}"},
                             {"status": "failed", "finished_at": iso(now()),
                              "result": {"error": "이 머신에 브랜드 디렉터리 없음"}})
                continue
            handle_request(ops, view, req)
            summary["requests"] += 1

        try:
            alert_info_change_requests(ops, only)
        except Exception as exc:
            log(f"! 정보 변경 요청 알림 실패: {type(exc).__name__}")

        # 2) 상태별 자동 동작
        for view in world.views:
            try:
                tick_brand(ops, view)
            except Exception as exc:
                log(traceback.format_exc())
                ops.event(view.slug, "tick.error", f"tick 처리 중 예외: {exc}", level="error")
            summary["brands"][view.slug] = {
                "status": view.status, "next_action": view.ops.get("next_action"),
            }

        if not quiet or summary["requests"]:
            ops.event(None, "tick", f"tick 완료 — 브랜드 {len(world.views)}개, 요청 {summary['requests']}건",
                      payload=summary)
        if not quiet:
            log("tick 끝")
    return 0


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="고객사 운영 일꾼 (1 tick)")
    parser.add_argument("--brand", default="", help="이 브랜드만")
    parser.add_argument("--dry-run", action="store_true", help="실행·기록 없이 계획만 출력")
    parser.add_argument("--digest", action="store_true", help="아침 요약 출력 + 알림/메일 (실행 없음)")
    parser.add_argument("--no-send", action="store_true", help="--digest 에서 알림/메일 생략")
    args = parser.parse_args(argv)

    db = OpsDb()
    if args.digest:
        # 읽기 전용이라 tick 잠금을 잡지 않는다. 긴 측정 중에도 아침 요약은 나가야 한다.
        world = _load_world(db, only=args.brand or None, create_dirs=False)
        if world is None:
            return 2
        text = build_digest(world, db)
        print(text)
        if not args.no_send:
            send_digest(text)
        return 0
    return run_pass(db, only=args.brand or None, dry_run=args.dry_run)


if __name__ == "__main__":
    sys.exit(main())
