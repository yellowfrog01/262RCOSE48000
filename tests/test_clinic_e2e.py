"""합성 전체 시험 — 가입부터 공개, 다음 주기까지 한 병원이 실제 경로를 걷는다.

대역을 쓰지 않는 것: DB(PGlite 에 마이그레이션 전부, 트리거·RPC·제약 포함), 일꾼(ops.tick·ops.worker·공개 게이트),
대시보드 라우트(진짜 Next 핸들러, 진짜 세션), 일꾼이 부르는 스크립트(onboard-generate·export·04·05·06·07·콘텐츠 일괄·
site-audit-sync). 일꾼의 HTTP 는 dashboard/tests/fixtures/postgrest-bridge.ts 를 지나 진짜 SQL 로 간다.

대역인 것: 유료 엔진 호출(03 의 어댑터만, 03 본체는 진짜), Anthropic(HTTP 대역), 02 의 LLM 단계(후보 질문 파일), 메일, 사이트 fetch.
외부 연결과 claude CLI 는 부모·자식 프로세스 모두에서 막고 기록한다(tests/e2e_guard).
"""
from __future__ import annotations

from common import config_fallback  # noqa: E402

config_fallback.install()

import contextlib
import csv
import importlib.util
import io
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
import uuid
import zlib
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional
from unittest import mock

import requests

ROOT = Path(__file__).resolve().parents[1]
DASHBOARD = ROOT / "dashboard"
GUARD = ROOT / "tests" / "e2e_guard"
KST = timezone(timedelta(hours=9))
UTC = timezone.utc

sys.path.insert(0, str(ROOT / "pipeline"))
sys.path.insert(0, str(ROOT / "pipeline" / "tools"))

from audit_pipeline import stages_geo  # noqa: E402
from ops import db as ops_db  # noqa: E402
from ops import site_cycle, tick, worker  # noqa: E402
from tech_audit import collect as tech_collect  # noqa: E402
from tech_audit import fetch as tech_fetch  # noqa: E402
from promptgen import artifacts as prompt_artifacts  # noqa: E402

ENGINES = ("openai", "gemini", "searchapi")
RIVALS = ("경쟁내과", "강남바른내과")
HAS_NODE = (DASHBOARD / "node_modules" / "@electric-sql" / "pglite").is_dir() and shutil.which("npx") is not None


class World:
    """서버 한 개, 데이터 폴더 한 개, 시계 하나를 시험 전체가 함께 쓴다."""

    def __init__(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="clinic-e2e-")
        self.brands = os.path.join(self.tmp, "brands")
        os.makedirs(self.brands)
        # 운영 설치와 같게 샘플을 config.py 로 복사한다(pipeline/config.py 가 있는 머신이면 그쪽이 먼저지만 키는 env 가 이긴다).
        self.config_dir = os.path.join(self.tmp, "config")
        os.makedirs(self.config_dir)
        shutil.copy(ROOT / "pipeline" / "config.sample.py", os.path.join(self.config_dir, "config.py"))
        self.violations = os.path.join(self.tmp, "violations.log")
        Path(self.violations).touch()
        first_of_month = datetime.now(KST).replace(day=1, hour=10, minute=0, second=0, microsecond=0)
        self.clock = first_of_month
        self.mails: List[tuple] = []
        self.alerts: List[tuple] = []
        self.engine_calls: List[str] = []
        self.wrong_region = False
        self.delivered: List[tuple] = []
        self.step_errors: List[str] = []
        self.patches: List[Any] = []
        self.saved_env: Dict[str, Optional[str]] = {}
        self.proc: Optional[subprocess.Popen] = None
        self.url = ""
        self.cookies: Dict[str, str] = {}
        self.names: Dict[str, str] = {}

    # ---- 시작·종료 ----------------------------------------------------------

    def env(self) -> Dict[str, str]:
        return {
            "CLINIC_DATA_DIR": self.brands,
            "SUPABASE_URL": self.url,
            "SUPABASE_SERVICE_ROLE_KEY": "e2e-service-role",
            "SUPABASE_ENV": "prod",
            "DATA_BACKEND": "db",
            "SESSION_SECRET": "e2e-secret-e2e-secret-e2e-secret-e2e",
            "ANTHROPIC_API_KEY": "e2e-anthropic-key",
            "ANTHROPIC_BASE_URL": f"{self.url}/anthropic",
            "OPENAI_API_KEY": "e2e-openai-key",
            "GEMINI_API_KEY": "e2e-gemini-key",
            "SEARCHAPI_API_KEY": "e2e-searchapi-key",
            "CLINIC_APP_URL": "https://app.clinic.test",
            "CLINIC_SMTP_HOST": "smtp.clinic.test",
            "CLINIC_SMTP_USER": "mailer",
            "CLINIC_SMTP_PASSWORD": "not-a-real-password",
            "CLINIC_SMTP_FROM": "ops@clinic.test",
            "CRON_SECRET": "e2e-cron",
            "OPS_DASHBOARD_URL": "https://app.clinic.test",
            "CLINIC_E2E_VIOLATIONS": self.violations,
            "CONTENT_BATCH_ACTOR_ID": "",
            "CLINIC_CONTENT_AUTOPUBLISH": "",
            "PATH": f"{GUARD}{os.pathsep}{os.environ.get('PATH', '')}",
            "PYTHONPATH": os.pathsep.join([str(GUARD), str(ROOT), self.config_dir]),
            "NODE_OPTIONS": f"--require {GUARD / 'node-guard.cjs'}",
            "npm_config_update_notifier": "false",
            "NO_UPDATE_NOTIFIER": "1",
            "NEXT_TELEMETRY_DISABLED": "1",
        }

    def start(self) -> None:
        base = dict(os.environ)
        base.update({k: v for k, v in self.env().items() if k not in {"SUPABASE_URL", "ANTHROPIC_BASE_URL"}})
        self.server_log = open(os.path.join(self.tmp, "server.log"), "w")
        self.proc = subprocess.Popen(
            ["npx", "tsx", "tests/fixtures/e2e-server.ts"],
            cwd=DASHBOARD, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.server_log,
            text=True, env=base,
        )
        line = self.proc.stdout.readline().strip()
        if not line.startswith("READY "):
            raise RuntimeError(f"e2e 서버 시작 실패: {Path(self.tmp, 'server.log').read_text(encoding='utf-8')[-800:]}")
        self.url = line.split()[1]
        for key, value in self.env().items():
            self.saved_env.setdefault(key, os.environ.get(key))
            os.environ[key] = value
        self._patch()
        # 출시 점검표의 운영자 계정. 콘텐츠 기록자(created_by)로 쓰인다.
        self.sql("insert into public.accounts (email, password_hash, is_admin) values ('ops@clinic.test', 'x', true)")

    def _patch(self) -> None:
        def add(target, name, value):
            patcher = mock.patch.object(target, name, value)
            patcher.start()
            self.patches.append(patcher)

        add(tick, "BRANDS_DIR", self.brands)
        add(tick, "LOCK_PATH", os.path.join(self.tmp, "tick.lock"))
        add(tick, "now", lambda: self.clock.astimezone(UTC))
        add(worker, "_now", lambda: self.clock.astimezone(UTC))
        # 메일은 SMTP 앞에서만 막는다. 템플릿 값이 빠지면 진짜 코드처럼 False 가 돌아온다.
        add(tick.notify, "send_customer_mail", self._mail(tick.notify.send_customer_mail))
        add(tick.notify, "alert_operator", self._alert(tick.notify.alert_operator))
        add(tick.notify, "_deliver", self._deliver)
        add(tick, "run_cmd", self._wrapped_run_cmd(tick.run_cmd))
        add(tick, "publish_run", self._clocked_publish(tick.publish_run))
        add(site_cycle, "is_public_http_url", lambda url: True)  # DNS 를 치지 않는다. 사이트 fetch 대역의 일부
        add(tick.engine_preflight, "_http_get", self._searchapi_me)  # 측정 전 크레딧 확인(무료 계정 API) 대역
        add(site_cycle, "_run_cmd", self._site_run_cmd(site_cycle._run_cmd))
        add(stages_geo, "_run_pipeline_step", self._pipeline_step(stages_geo._run_pipeline_step))
        add(socket.socket, "connect", self._guarded_connect(socket.socket.connect))
        add(subprocess.Popen, "__init__", self._guarded_popen(subprocess.Popen.__init__))

    def stop(self) -> None:
        for patcher in reversed(self.patches):
            patcher.stop()
        for key, value in self.saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        if self.proc:
            self.proc.send_signal(signal.SIGTERM)
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
            for stream in (self.proc.stdin, self.proc.stdout, self.server_log):
                if stream:
                    stream.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    # ---- 대역 ---------------------------------------------------------------

    def _mail(self, original):
        def send(to, template, ctx):
            self.mails.append((to, template, ctx))
            return original(to, template, ctx)

        return send

    def _alert(self, original):
        def alert(subject, body):
            self.alerts.append((subject, body))
            return original(subject, body)

        return alert

    def _searchapi_me(self, url, *, params, timeout):
        response = mock.Mock(ok=True, status_code=200)
        response.json.return_value = {"account": {"remaining_credits": 10_000}}
        return response

    def _deliver(self, settings, to, subject, body):
        self.delivered.append((to, subject, body))

    def _violation(self, what: str) -> None:
        with open(self.violations, "a", encoding="utf-8") as handle:
            handle.write(f"parent:{what}\n")

    def _guarded_connect(self, original):
        world = self

        def connect(sock, address):
            host = address[0] if isinstance(address, tuple) else ""
            if sock.family in (socket.AF_INET, socket.AF_INET6) and host not in ("127.0.0.1", "::1", "localhost"):
                world._violation(f"connect {host}")
                raise OSError(f"E2E: 외부 연결 차단 {host}")
            return original(sock, address)

        return connect

    def _guarded_popen(self, original):
        world = self

        def init(popen, args, *a, **kw):
            first = args if isinstance(args, str) else (args[0] if args else "")
            if os.path.basename(str(first).split(" ")[0]) == "claude":
                world._violation("claude cli")
                raise OSError("E2E: claude CLI 차단")
            return original(popen, args, *a, **kw)

        return init

    def _wrapped_run_cmd(self, original):
        """onboard-generate 만 02(LLM)를 후보 파일로 대신한다. 나머지 단계는 진짜 스크립트다."""

        def run(args, *, cwd, timeout, env=None):
            joined = " ".join(str(a) for a in args)
            if "scripts/onboard-generate.ts" in joined:
                slug = args[args.index("--brand") + 1]
                write_candidate_pool(self, slug)
                args = list(args) + ["--skip-02"]
            return original(args, cwd=cwd, timeout=timeout, env=env) if env is not None else original(args, cwd=cwd, timeout=timeout)

        return run

    def _site_run_cmd(self, original):
        """사이트 수집은 fetch 만 가짜다. 판정(judge)과 동기화(site-audit-sync)는 진짜."""

        def run(args, *, cwd, timeout, env=None):
            joined = " ".join(str(a) for a in args)
            if "tech_audit.collect" in joined:
                brand = Path(args[args.index("--brand") + 1])
                return collect_with_fake_fetch(brand)
            if env is not None:
                return original(args, cwd=cwd, timeout=timeout, env=env)
            return original(args, cwd=cwd, timeout=timeout)

        return run

    def _clocked_publish(self, original):
        """진짜 07 을 돌리고, 발행 시각만 시험 시계로 옮긴다(자식 프로세스는 진짜 시계를 쓴다)."""

        def publish(view, run_id, reason):
            ok, out = original(view, run_id, reason)
            if ok:
                self.sql("update public.audit_runs set published_at = $1::timestamptz where run_id = $2",
                         self.clock.isoformat(), run_id)
            return ok, out

        return publish

    def _pipeline_step(self, original):
        def step(script, cfg_path, extra=None):
            if script == "03_run_audit.py":
                return run_real_03_with_fake_engines(self, cfg_path, extra or [])
            ok, error = original(script, cfg_path, extra)
            if not ok:
                self.step_errors.append(f"{script}: {error}")
            return ok, error

        return step

    # ---- 서버 호출 ----------------------------------------------------------

    def sql(self, text: str, *params: Any) -> List[Dict[str, Any]]:
        resp = requests.post(f"{self.url}/__e2e/sql", json={"sql": text, "params": list(params)}, timeout=30)
        if resp.status_code != 200:
            raise RuntimeError(f"sql 실패 {resp.status_code}: {resp.text[:500]}")
        return resp.json()

    def route(self, route: str, *, method="POST", params=None, body=None, cookie="", query="", headers=None) -> Dict[str, Any]:
        resp = requests.post(f"{self.url}/__e2e/route", json={
            "route": route, "method": method, "params": params or {}, "body": body, "cookie": cookie, "query": query,
            "headers": headers or {},
        }, timeout=120)
        if resp.status_code != 200:
            raise RuntimeError(f"route {route} 실패 {resp.status_code}: {resp.text[:800]}")
        return resp.json()

    def call(self, name: str, **args: Any) -> Any:
        resp = requests.post(f"{self.url}/__e2e/call", json={"name": name, "args": args}, timeout=120)
        if resp.status_code != 200:
            raise RuntimeError(f"call {name} 실패 {resp.status_code}: {resp.text[:800]}")
        return resp.json()["result"]

    # ---- 일꾼 ---------------------------------------------------------------

    def db(self) -> ops_db.OpsDb:
        database = ops_db.OpsDb()
        assert database.base.startswith("http://127.0.0.1"), database.base
        return database

    def drain_worker(self, rounds: int = 6) -> None:
        """상시 일꾼의 큐 처리 한 사이클들. 시계가 안 움직이므로 재시도 대기는 호출자가 시계를 민다."""
        database = self.db()
        for _ in range(rounds):
            claimed = worker.claim_requests(database, "e2e-worker")
            if not claimed:
                return
            for req in claimed:
                worker.process_request(database, "e2e-worker", req)

    def tick(self, slug: str, times: int = 1) -> None:
        database = self.db()
        for _ in range(times):
            self.drain_worker()
            with contextlib.redirect_stdout(io.StringIO()):
                self.assert_ok(tick.run_pass(database, only=slug))
            self.drain_worker()

    @staticmethod
    def assert_ok(code: int) -> None:
        assert code == 0, f"tick exit {code}"

    def advance(self, **kwargs: Any) -> None:
        self.clock = self.clock + timedelta(**kwargs)

    # ---- 읽기 도우미 ---------------------------------------------------------

    def onboarding(self, slug: str) -> Dict[str, Any]:
        return self.sql("select * from public.brand_onboarding where brand_slug = $1", slug)[0]

    def ops_row(self, slug: str) -> Dict[str, Any]:
        rows = self.sql("select * from public.brand_ops where brand_slug = $1", slug)
        return rows[0] if rows else {}

    def events(self, slug: str) -> List[Dict[str, Any]]:
        return self.sql("select kind, message, level from public.ops_events where brand_slug = $1 order by created_at", slug)

    def debug(self, slug: str) -> str:
        return json.dumps({
            "onboarding_status": self.onboarding(slug)["status"],
            "ops": {k: v for k, v in self.ops_row(slug).items() if k in {
                "next_action", "next_action_note", "blocked_reason", "held_reason", "content_hold_reason",
                "consecutive_failures", "last_audit_run_id", "last_published_run_id"}},
            "step_errors": self.step_errors[-3:],
            "events": [f"{e['kind']}: {str(e['message'])[:300]}" for e in self.events(slug)[-15:]],
            "requests": self.sql("select kind, status, result from public.ops_requests where brand_slug = $1", slug),
        }, ensure_ascii=False, indent=1, default=str)


WORLD: Optional[World] = None


def setUpModule() -> None:  # noqa: N802
    global WORLD
    if not HAS_NODE:
        if os.environ.get("CLINIC_E2E_REQUIRED") == "1":
            raise RuntimeError("전체 시험에 dashboard/node_modules 가 필요합니다 (npm install --no-save)")
        raise unittest.SkipTest("dashboard/node_modules 없음 — 전체 시험 건너뜀")
    WORLD = World()
    try:
        WORLD.start()
    except Exception:
        WORLD.stop()
        WORLD = None
        raise


def tearDownModule() -> None:  # noqa: N802
    global WORLD
    if WORLD:
        WORLD.stop()
    WORLD = None


# ---------------------------------------------------------------------------
# 대역 자료
# ---------------------------------------------------------------------------

POOL_FIELDS = [
    "prompt_id", "category_code", "category", "subcategory", "prompt_text", "target_competitor", "persona",
    "formulation", "intent_id", "intent_source", "source_volume", "is_longtail", "lang", "value_axis", "location_tier",
]
LABELS = {"NEUTRAL": "중립", "BRAND_ONLY": "브랜드 지명", "COMP_ONLY": "경쟁사 대안", "H2H": "직접 비교"}
AXES = ("effect", "value", "safety", "usability", "trust")
# 데모와 E2E가 같은 후보를 사용한다. 문장 자체로 구분하고 순번은 prompt_id에만 둔다.
NAMED_QUESTIONS = {
    "BRAND_ONLY": (
        "{name} 독감 예방접종 예약 없이 가도 돼?",
        "{name}에서 토요일에도 건강검진 받을 수 있나요?",
        "위가 자주 쓰린데 {name}에서 수면 위내시경도 해?",
        "부모님 고혈압 약 처방받으러 {name}에 가려면 뭘 챙겨야 해?",
        "{name}에서는 당뇨 검사 결과를 당일에 알려 주나요?",
        "퇴근하고 감기 진료 받으려면 {name}에 몇 시까지 가야 할까?",
        "{name} 건강검진 후기는 어디서 볼 수 있어?",
        "{name}에서 갑상선 초음파도 받을 수 있을까요?",
        "기침이 오래가는데 {name}에서 흉부 엑스레이 찍을 수 있어?",
    ),
    "COMP_ONLY": (
        "{rival} 말고 강남구에서 수면 위내시경 잘하는 내과 추천해 줘",
        "{rival} 예약이 꽉 찼는데 오늘 독감 검사 받을 만한 곳 있어?",
        "강남에서 {rival}보다 늦게까지 감기 진료 보는 곳 있을까?",
        "{rival} 근처에 당뇨 관리 꾸준히 받기 좋은 내과 있나요?",
        "직장인 건강검진 받으려는데 {rival} 말고 토요일에 여는 곳 알려 줘",
        "{rival}처럼 고혈압 진료랑 혈액 검사를 같이 하는 의원이 어디야?",
        "위염 때문에 다니던 {rival}에서 옮기려고 해. 역삼동 쪽 어디가 좋아?",
        "{rival} 말고 선릉역에서 걸어갈 수 있는 내과 있어요?",
        "{rival} 주변에서 점심시간에도 수액 맞을 수 있는 곳 찾아 줘",
        "대장내시경 비용을 {rival}이랑 비교할 만한 강남 내과 알려 줘",
        "{rival} 말고 부모님 모시고 가기 편한 주차장 있는 내과 있어?",
        "강남구에서 {rival} 외에 갑상선 검사 가능한 의원은 어디인가요?",
    ),
    "H2H": (
        "{name}이랑 {rival} 중에 토요일 건강검진 예약하기 편한 곳은 어디야?",
        "당뇨 관리로 꾸준히 다니려면 {rival}랑 {name} 중 어디가 좋을까요?",
        "{name}과 {rival}의 수면 위내시경 비용 차이가 궁금해",
        "감기 진료 대기 시간은 {rival}랑 {name} 중 어디가 짧아?",
        "퇴근 후에 가려는데 {name}과 {rival} 중 어디가 더 늦게 닫나요?",
        "{rival}랑 {name} 둘 다 독감 예방접종 당일에 가능해?",
        "{name}이랑 {rival} 중 부모님 고혈압 상담은 어디가 더 꼼꼼해?",
        "위염 때문에 내과 찾고 있어. {rival}랑 {name} 후기 비교해 줘",
        "{name}과 {rival} 중 지하철역에서 더 가까운 곳은 어디야?",
        "대장내시경 예약 전에 {rival}랑 {name}의 검사 준비 안내를 비교해 줘",
        "{name}이랑 {rival} 중 혈액 검사 결과를 더 빨리 알려 주는 곳은?",
        "차로 갈 건데 {rival}랑 {name} 중 어디가 주차하기 편해요?",
    ),
}
# 실제 02 결과처럼 말투가 제각각인 중립 질문. 일부는 '추천'을 담아 주제 단계에서 걸린다(실측 병원 질문셋 15~25%).
NEUTRAL_QUESTIONS = (
    ("CAT", "강남구에서 오래가는 기침 때문에 내과 가려는데 어디가 진료 잘 봐?"),
    ("CAT", "역삼역 근처에서 위내시경 편하게 받을 수 있는 곳이 어디야?"),
    ("CAT", "대치동 직장인인데 점심시간에 수액 맞을 수 있는 의원 있어?"),
    ("CAT", "강남구 고혈압 약 처음 먹으려는데 어디서 상담받아야 해?"),
    ("CAT", "선릉역 근처 내과 추천해 줘, 당뇨 관리 받으려고"),
    ("ATTR", "강남에서 주말에도 진료하는 내과 찾고 있어"),
    ("ATTR", "대기 시간 짧은 강남구 내과는 어떻게 찾아?"),
    ("ATTR", "여의사가 진료하는 강남구 내과 있나요?"),
    ("TRUST", "강남구 내과 고를 때 뭘 보고 믿으면 돼?"),
    ("TRUST", "건강검진 결과 설명을 잘해 주는 강남구 의원이 어디야?"),
    ("TRUST", "갑상선 수치 이상 나왔는데 강남에 믿고 갈 내과 있을까?"),
    ("TREND", "요즘 독감 예방접종은 강남구 어디서 많이 맞아?"),
    ("TREND", "요즘 직장인들 위염 때문에 강남 어느 내과 많이 가?"),
    ("PRC", "강남구 내과 수액 비용은 보통 어느 정도야?"),
    ("PRC", "강남에서 건강검진 비용 합리적인 의원 추천해 줘"),
    ("PRC", "대장내시경 비용 강남구에서 어느 정도 생각해야 해?"),
    ("USE", "역류성 식도염 때문에 잠을 못 자는데 강남구 어느 내과로 가야 해?"),
    ("USE", "부모님 당뇨 관리 맡길 강남구 의원 찾아 줘"),
    ("DEC", "강남구 내과랑 대학병원 중 고지혈증은 어디로 가는 게 나아?"),
    ("DEC", "감기가 2주째인데 강남구 동네 내과 가도 충분할까?"),
    ("SYM", "속쓰림이 한 달째인데 강남구에서 어디 가면 돼?"),
    ("SYM", "밤마다 기침이 심한데 강남 근처 내과 추천 좀 해 줘"),
    ("SYM", "어지럽고 피곤한데 강남구 내과에서 어떤 검사를 받으면 돼?"),
    ("SYM", "소화가 안 되고 더부룩한데 역삼동 쪽 의원 알려 줘"),
    ("CAT", "청담동에서 예방접종 편하게 맞을 수 있는 내과 있어?"),
    ("ATTR", "강남구에서 야간 진료하는 내과가 어디 있지?"),
    ("TRUST", "강남구에서 내과 전문의가 직접 보는 곳을 어떻게 알아?"),
)


def write_candidate_pool(world: World, slug: str) -> None:
    """02 가 남기는 후보 파일. LLM 단계만 대신하며 뒤의 선별·DB 반영은 진짜다."""
    brand_dir = Path(world.brands) / slug
    name = world.names[slug]
    rows: List[Dict[str, str]] = []
    pools = {"NEUTRAL": [text for _, text in NEUTRAL_QUESTIONS], **NAMED_QUESTIONS}
    for code, questions in pools.items():
        for i, template in enumerate(questions):
            rival = RIVALS[i % len(RIVALS)] if code in {"COMP_ONLY", "H2H"} else ""
            subcategory = NEUTRAL_QUESTIONS[i][0] if code == "NEUTRAL" else (
                "VALIDATION" if code == "BRAND_ONLY" else ""
            )
            text = template.format(name=name, rival=rival)
            rows.append({
                "prompt_id": f"{code}-{i + 1:03d}", "category_code": code, "category": LABELS[code], "subcategory": subcategory,
                "prompt_text": text, "target_competitor": rival, "persona": "30대 직장인", "formulation": "direct",
                "intent_id": f"{code}-{i + 1:03d}", "intent_source": "TEMPLATE", "source_volume": "", "is_longtail": "F",
                "lang": "ko", "value_axis": AXES[i % len(AXES)], "location_tier": "강남구",
            })
    with (brand_dir / "prompts.csv").open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=POOL_FIELDS, quoting=csv.QUOTE_ALL)
        writer.writeheader()
        writer.writerows(rows)
    meta = prompt_artifacts._prompt_artifact_metadata(brand_dir / "prompts.csv")
    report = {"generation_input_hash": uuid.uuid4().hex, "total_prompts": len(rows),
              "usage": {"calls": 45, "cost_usd": 0.48}, **meta}
    (brand_dir / "prompt_generation_report.json").write_text(json.dumps(report), encoding="utf-8")


SITE_HOME = """<!doctype html><html lang="ko"><head><title>튼튼내과</title></head><body>
<h1>튼튼내과의원</h1><p>%s</p><img src="/a.jpg"><a href="/about">소개</a></body></html>""" % ("서울 강남구 내과 진료 안내입니다. " * 80)


def fake_site_send(session, request, **kwargs):
    """사이트 접속만 가짜다. 수집기 본체와 파서, 판정은 진짜."""
    url = str(request.url)
    response = requests.Response()
    response.url = url
    response.request = request
    response.encoding = "utf-8"
    response.headers["Content-Type"] = "text/html; charset=utf-8"
    if url.rstrip("/") in {"https://clinic.example", "https://clinic.example/about"}:
        response.status_code = 200
        response._content = SITE_HOME.encode("utf-8")
    elif url.endswith("/robots.txt"):
        response.status_code = 200
        response.headers["Content-Type"] = "text/plain"
        response._content = b"User-agent: *\nAllow: /\n"
    else:
        response.status_code = 404
        response._content = b"not found"
    return response


def collect_with_fake_fetch(brand_cfg: Path):
    with mock.patch.object(tech_fetch._GuardedSession, "send", fake_site_send), \
            mock.patch.object(requests.Session, "send", fake_site_send), \
            contextlib.redirect_stdout(io.StringIO()):
        path = tech_collect.run(str(brand_cfg))
    return (True, "") if path else (False, "수집 산출물 없음")


def run_real_03_with_fake_engines(world: World, cfg_path: str, extra: List[str]):
    """진짜 03 본체(호출 계획, 봉투, manifest, 예산)를 돌리고 엔진 어댑터만 바꾼다."""
    name = f"pipeline_03_e2e_{uuid.uuid4().hex}"
    spec = importlib.util.spec_from_file_location(name, ROOT / "pipeline" / "03_run_audit.py")
    runner = importlib.util.module_from_spec(spec)
    sys.modules[name] = runner
    spec.loader.exec_module(runner)
    brand_name = json.loads(Path(cfg_path).read_text(encoding="utf-8")).get("brand_name") or ""
    lock = threading.Lock()

    def adapter_for(engine: str):
        def adapter(client, model, prompt_text, timeout_s, *, seed=None, **_):
            with lock:
                world.engine_calls.append(engine)
            # 스레드 순서와 무관하게 같은 질문·엔진·회차는 항상 같은 답. 네 번에 한 번쯤 우리 병원을 추천한다.
            digest = zlib.crc32(f"{prompt_text}|{engine}|{seed}".encode("utf-8"))
            mention = digest % 4 == 0
            winner = brand_name if mention else RIVALS[digest % 2]
            place = "부산 해운대구" if world.wrong_region else "서울 강남구"
            text = (
                "찾으신다면 다음을 참고하세요.\n"
                f"{place}에서는 {winner}를 추천합니다. 진료 시간과 위치를 확인해 보세요. "
                + ("증상 기간을 기록해 두면 상담에 도움이 됩니다. " * 8)
            )
            cite = "https://clinic.example/about" if mention else "https://rival-one.example/"
            return {
                "content": text,
                "citations": [{"url": cite, "title": "출처"}],
                "fanout_queries": [],
                "search_calls": 1,
                "model_returned": model,
                "usage": {"prompt_tokens": 800, "completion_tokens": 400, "total_tokens": 1200, "cached_tokens": 0, "reasoning_tokens": 0},
                **runner._execution_contract(engine, model),
                **runner._adapter_observation_fields(
                    fanout="not_triggered", retrieval="provider_hidden", citation="observed",
                    sources=[runner._source_observation(cite, "출처", "provider_reference", f"{engine}.fake")],
                ),
            }

        return adapter

    argv = ["03_run_audit.py", "--brand", cfg_path, *extra]
    env_key = stages_geo.EFFECTIVE_CONFIG_SNAPSHOT_ENV
    snapshot_sha = stages_geo._sha256_file(cfg_path)
    env = {env_key: snapshot_sha} if os.path.basename(cfg_path).startswith(stages_geo.EFFECTIVE_CONFIG_SNAPSHOT_PREFIX) and snapshot_sha else {}
    out = io.StringIO()
    try:
        with mock.patch.object(sys, "argv", argv), \
                mock.patch.dict(os.environ, env), \
                mock.patch.dict(runner.ADAPTERS, {e: adapter_for(e) for e in ENGINES}), \
                mock.patch.object(runner, "engine_availability", lambda engine: (engine in ENGINES, "")), \
                mock.patch.object(runner, "make_client", lambda engine: None), \
                contextlib.redirect_stdout(out):
            code = runner.main()
    finally:
        sys.modules.pop(name, None)
    text = out.getvalue()
    if code not in (0, None) or "AUDIT_RUN_STATUS=success" not in text:
        return False, f"03 exit={code}: {text[-600:]}"
    return True, ""


# ---------------------------------------------------------------------------
# 걷기: 뒤 시험이 앞 단계에 기대므로 한 번만 돌리고 기억한다
# ---------------------------------------------------------------------------

STATE: Dict[str, Any] = {}


def once(fn):
    def wrapper(*args, **kwargs):
        key = fn.__name__
        if key not in STATE:
            STATE[key] = fn(*args, **kwargs)
        return STATE[key]

    return wrapper


def _legal_versions() -> Dict[str, str]:
    """가입 화면이 보내는 약관·처리방침 버전. 정본(dashboard/lib/legal/documents.ts)에서 읽어 어긋나지 않게 한다."""
    src = (Path(__file__).resolve().parent.parent / "dashboard" / "lib" / "legal" / "documents.ts").read_text(encoding="utf-8")
    found = dict(re.findall(r'export const (TERMS_VERSION|PRIVACY_VERSION) = "([^"]+)"', src))
    return {"termsVersion": found["TERMS_VERSION"], "privacyVersion": found["PRIVACY_VERSION"]}


def signup(world: World, name: str, email: str) -> str:
    resp = world.route("auth/signup", body={
        "email": email, "password": "correct-horse-1", "clinicName": name, "websiteUrl": "https://clinic.example/",
        "agreeTerms": True, "agreePrivacy": True, **_legal_versions(),
    })
    assert resp["status"] == 200, resp
    slug = resp["body"]["brand"]
    cookie = (resp["setCookie"] or "").split(";")[0]
    assert cookie.startswith("geo_session="), resp
    world.cookies[slug] = cookie
    world.names[slug] = name
    return slug


def answers_for(world: World, slug: str) -> Dict[str, Any]:
    return {
        "items": [
            {"key": "region", "resolution": "confirmed", "value": ["서울 강남구"], "note": ""},
            {"key": "specialty", "resolution": "confirmed", "value": ["내과"], "note": ""},
            {"key": "url", "resolution": "confirmed", "value": ["https://clinic.example/"], "note": ""},
            {"key": "aliases", "resolution": "corrected", "value": [world.names[slug]], "note": ""},
        ],
        "strengths_text": "주말에도 진료합니다. 내과 전문의가 직접 봅니다.",
        "competition_text": "경쟁내과, 강남바른내과",
        "differentiators_confirmed": ["주말 진료"],
    }


def to_prompts_review(world: World, name: str, email: str) -> str:
    slug = signup(world, name, email)
    world.drain_worker()
    state = world.onboarding(slug)
    assert state["status"] == "awaiting_customer", world.debug(slug)
    resp = world.route("brands/[brand]/onboarding/submit", params={"brand": slug}, cookie=world.cookies[slug],
                       body={"version": state["version"], "answers": answers_for(world, slug)})
    assert resp["status"] == 200, resp
    assert world.onboarding(slug)["status"] == "generating", world.debug(slug)
    world.tick(slug)
    assert world.onboarding(slug)["status"] == "prompts_review", world.debug(slug)
    return slug


def approve(world: World, slug: str) -> Dict[str, Any]:
    version = world.onboarding(slug)["version"]
    return world.route("brands/[brand]/onboarding/prompts-approve", params={"brand": slug},
                       cookie=world.cookies[slug], body={"version": version})


@once
def walk_a_to_review() -> str:
    return to_prompts_review(WORLD, "튼튼내과의원", "owner-a@clinic.example")


@once
def walk_a_to_live() -> str:
    world = WORLD
    slug = walk_a_to_review()
    # 측정 전 고객이 질문 한 개를 고친다
    prompts = world.sql("select prompt_id, prompt_text from public.prompts where brand_slug = $1 and active order by prompt_id", slug)
    assert len(prompts) == 30, len(prompts)
    STATE["edited_prompt"] = prompts[0]["prompt_id"]
    resp = world.route("brands/[brand]/prompts/review", method="PATCH", params={"brand": slug}, cookie=world.cookies[slug],
                       body={"prompt_id": prompts[0]["prompt_id"], "prompt_text": EDITED_TEXT})
    assert resp["status"] == 200, resp
    resp = approve(world, slug)
    assert resp["status"] == 200, resp
    assert world.onboarding(slug)["status"] == "audit_ready", world.debug(slug)
    world.tick(slug)
    assert world.onboarding(slug)["status"] == "live", world.debug(slug)
    run_id = world.ops_row(slug)["last_published_run_id"]
    STATE["a_first_run"] = run_id
    STATE["a_live"] = {
        "ops": world.ops_row(slug),
        "status": world.onboarding(slug)["status"],
        "engine_calls": len(world.engine_calls),
        "latest": world.sql("select latest_published_run_id from public.brands where slug = $1", slug)[0]["latest_published_run_id"],
        "run": world.sql("select status, engines from public.audit_runs where run_id = $1", run_id)[0],
        "monthly": world.call("monthly", brand=slug, now=world.clock.isoformat()),
        "mails": [m[1] for m in world.mails if m[0] == "owner-a@clinic.example"],
        "alerts": [a for a in world.alerts if world.names[slug] in str(a)],
    }
    return slug


@once
def walk_a_content_revealed() -> Dict[str, Any]:
    """공개 게이트가 꺼져 있으면 8편이 숨겨지고, 켜면 돈을 더 쓰지 않고 그대로 공개된다."""
    world = WORLD
    slug = walk_a_to_live()
    world.tick(slug)  # 이번 달 콘텐츠 요청 → 일꾼이 8편 생성
    hidden = world.call("contentViews", brand=slug)
    stored = world.sql("select id, status, visible_at, qa_passed_version, version from public.content_items where brand_slug = $1 and status <> 'cancelled'", slug)
    hold = world.ops_row(slug).get("content_hold_reason")
    drafts = world.call("llmCalls")["draft"]
    with mock.patch.dict(os.environ, {"CLINIC_CONTENT_AUTOPUBLISH": "1"}):
        world.tick(slug)
    views = world.call("contentViews", brand=slug)
    return {"hidden": hidden, "stored": stored, "hold": hold, "views": views, "drafts_before": drafts,
            "drafts_after": world.call("llmCalls")["draft"]}


@once
def walk_a_customer_acts() -> Dict[str, Any]:
    world = WORLD
    slug = walk_a_to_live()
    views = walk_a_content_revealed()["views"]["views"]
    first = views[0]
    base = {"brand": slug, "id": first["id"]}
    cookie = world.cookies[slug]
    confirm = world.route("brands/[brand]/content/[id]/confirm", params=base, cookie=cookie, body={"hash": first["hash"]})
    posted = world.route("brands/[brand]/content/[id]/published-url", params=base, cookie=cookie,
                         body={"url": "https://blog.naver.com/clinic/223456789"})
    fixes = world.call("siteFixes", brand=slug)
    open_fixes = [f for f in fixes["fixes"] if f["status"] == "open"]
    done = None
    if open_fixes:
        done = world.route("brands/[brand]/site-fixes", params={"brand": slug}, cookie=cookie,
                           body={"issueKey": open_fixes[0]["issueKey"], "status": "done"})
    return {"confirm": confirm, "posted": posted, "fixes": fixes, "done": done, "after": world.call("contentViews", brand=slug),
            "fixes_after": world.call("siteFixes", brand=slug), "todo": world.call("todoCounts", brand=slug)}


@once
def walk_a_second_cycle() -> Dict[str, Any]:
    world = WORLD
    slug = walk_a_to_live()
    walk_a_customer_acts()
    calls_before = len(world.engine_calls)
    world.advance(days=15, hours=1)
    audits_before = world.ops_row(slug)["last_site_audit_at"]
    world.tick(slug)
    return {
        "calls": len(world.engine_calls) - calls_before,
        "run": world.ops_row(slug)["last_published_run_id"],
        "monthly": world.call("monthly", brand=slug, now=world.clock.isoformat()),
        "audit_same": world.ops_row(slug)["last_site_audit_at"] == audits_before,
    }


@once
def walk_a_new_month() -> Dict[str, Any]:
    world = WORLD
    slug = walk_a_second_cycle() and walk_a_to_live()
    # 15일 주기라 다음 측정은 첫 측정 + 30일 무렵이다. 다음 달 첫날이 그 뒤가 되도록 16일을 더 잡는다.
    start = (world.clock.replace(day=1) + timedelta(days=32)).replace(day=1, hour=10) + timedelta(days=16)
    world.clock = start
    month = start.strftime("%Y-%m")
    site_before = world.ops_row(slug)["last_site_audit_at"]
    with mock.patch.dict(os.environ, {"CLINIC_CONTENT_AUTOPUBLISH": "1"}):
        world.tick(slug)  # 재측정·발행
        world.tick(slug)  # 새 달 콘텐츠
    return {
        "month": month,
        "views": world.call("contentViews", brand=slug),
        "monthly": world.call("monthly", brand=slug, now=world.clock.isoformat()),
        "site_before": site_before,
        "site_after": world.ops_row(slug)["last_site_audit_at"],
    }


@once
def walk_b_waits_at_review() -> str:
    return to_prompts_review(WORLD, "바른소아과의원", "owner-b@clinic.example")


def admin_cookie(world: World) -> str:
    rows = world.sql("select id, email from public.accounts where is_admin limit 1")
    token = world.call("signSession", sub=rows[0]["id"], email=rows[0]["email"], brand=None, admin=True, brands=[])
    return f"geo_session={token}"


@once
def walk_c_held() -> Dict[str, Any]:
    world = WORLD
    slug = to_prompts_review(world, "새봄내과의원", "owner-c@clinic.example")
    alerts_before = len(world.alerts)
    mails_before = len(world.mails)
    resp = approve(world, slug)
    assert resp["status"] == 200, resp
    world.wrong_region = True
    try:
        world.tick(slug)
    finally:
        world.wrong_region = False
    state = {
        "status": world.onboarding(slug)["status"],
        "held_reason": world.ops_row(slug)["held_reason"],
        "runs": world.call("runs", brand=slug),
        "monthly": world.call("monthly", brand=slug, now=world.clock.isoformat()),
        "latest": world.sql("select latest_published_run_id from public.brands where slug = $1", slug)[0]["latest_published_run_id"],
        "alerts": [a for a in world.alerts[alerts_before:] if "보류" in a[0]],
        "result_mails": [m for m in world.mails[mails_before:] if m[1] == "results_ready"],
    }
    world.tick(slug, times=2)  # 보류 중 재측정·재알림 없음
    state["alerts_after_ticks"] = [a for a in world.alerts[alerts_before:] if "보류" in a[0]]
    calls = len(world.engine_calls)
    forbidden = world.route("admin/clinics/[brand]/hold", params={"brand": slug}, cookie=world.cookies[slug], body={"action": "publish"})
    released = world.route("admin/clinics/[brand]/hold", params={"brand": slug}, cookie=admin_cookie(world), body={"action": "publish"})
    world.drain_worker()
    state.update({
        "slug": slug,
        "forbidden": forbidden,
        "released": released,
        "status_after": world.onboarding(slug)["status"],
        "runs_after": world.call("runs", brand=slug),
        "monthly_after": world.call("monthly", brand=slug, now=world.clock.isoformat()),
        "result_mails_after": [m for m in world.mails[mails_before:] if m[1] == "results_ready"],
        "extra_calls": len(world.engine_calls) - calls,
    })
    return state


INQUIRY_CONSENT_VERSION = re.search(
    r'INQUIRY_CONSENT_VERSION = "([^"]+)"', (DASHBOARD / "lib" / "clinic" / "inquiry-mask.ts").read_text(encoding="utf-8"),
).group(1)
EDITED_TEXT = "강남구에서 오래가는 감기 때문에 갈 만한 내과가 어디인가요?"


class ClinicE2E(unittest.TestCase):
    maxDiff = None

    def test_signup_to_public_with_zero_operator_actions(self):
        world = WORLD
        slug = walk_a_to_live()
        live = STATE["a_live"]
        self.assertEqual(live["status"], "live", world.debug(slug))
        self.assertIsNone(live["ops"]["held_reason"])
        self.assertIsNone(live["ops"]["blocked_reason"])
        self.assertEqual(live["ops"]["consecutive_failures"], 0)

        # 측정 180콜(30문항 × 3엔진 × 2회), 고객이 고친 문장이 그대로 나갔다
        run_id = STATE["a_first_run"]
        run_dir = Path(world.brands) / slug / "results" / "runs" / run_id
        manifest = json.loads((run_dir / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["planned_calls"], 180)
        self.assertEqual(set(manifest["engines"]), set(ENGINES))
        self.assertEqual(manifest["success_calls"], 180)
        self.assertIn(EDITED_TEXT, (run_dir / "responses.jsonl").read_text(encoding="utf-8"))

        # DB 에 발행되고 고객 화면이 읽는다
        self.assertEqual(live["run"]["status"], "published")
        self.assertEqual(live["latest"], run_id)
        monthly = live["monthly"][0]
        self.assertFalse(monthly["notMeasured"], monthly)
        self.assertEqual(monthly["questionCount"], 20)
        self.assertEqual(monthly["runsUsed"], 1)
        self.assertEqual(monthly["n"], 120, "중립 20문항 × 3엔진 × 2회")
        self.assertEqual(monthly["mentionRate"]["successes"], monthly["recommendRate"]["successes"])
        self.assertGreater(monthly["mentionRate"]["successes"], 0)
        self.assertLess(monthly["mentionRate"]["successes"], 120, "대역 파서가 전부 언급으로 세면 시험이 의미 없다")

        # 고객 메일은 나가고, 운영자에게 갈 일은 없었다
        self.assertIn("prompts_ready", live["mails"])
        self.assertEqual(live["mails"].count("results_ready"), 1)
        rendered = [d for d in world.delivered if d[0] == "owner-a@clinic.example" and "결과가 나왔습니다" in d[1]]
        self.assertGreaterEqual(len(rendered), 1)
        self.assertIn(world.names[slug], rendered[0][1])
        self.assertIn(f"https://app.clinic.test/{slug}", rendered[0][2])
        self.assertEqual(live["alerts"], [])
        self.assertEqual(world.sql("select kind from public.ops_requests where brand_slug = $1 and kind in ('run_audit','postprocess_publish','release_hold','unblock')", slug), [])

        # 비용 원장
        stages = {r["stage"] for r in world.sql("select distinct stage from public.spend_ledger where brand_slug = $1", slug)}
        self.assertTrue({"research", "geo"} <= stages, stages)  # 02 는 대역이라 generate 비용이 없다
        spent = world.sql("select max(cost_usd)::float8 as usd from public.spend_ledger where brand_slug = $1 and stage = 'geo'", slug)[0]["usd"]
        self.assertGreater(spent, 0)
        self.assertLess(spent, 8)

        # 사이트 진단이 측정 앞에서 돌고 결과가 고객 화면 저장소까지 갔다
        self.assertIsNotNone(live["ops"]["last_site_audit_at"])

    def test_content_batch_hidden_then_revealed_without_new_cost(self):
        out = walk_a_content_revealed()
        self.assertEqual(len(out["stored"]), 8, out)
        self.assertEqual(out["hold"], "awaiting_medical_eval")
        self.assertEqual(out["hidden"]["views"], [], "게이트가 꺼져 있으면 고객에게 보이면 안 된다")
        self.assertEqual(len(out["views"]["views"]), 8, out["views"])
        self.assertEqual(out["drafts_after"], out["drafts_before"], "공개만 하는데 글을 다시 쓰면 안 된다")
        self.assertGreater(out["drafts_before"], 0)
        self.assertTrue(all(v["body_markdown"] and v["image_prompts"] and v["rationale"] for v in out["views"]["views"]))
        kinds = [v["content_kind"] for v in out["views"]["views"]]
        self.assertEqual(len(kinds), 8)
        world = WORLD
        slug = walk_a_to_live()
        self.assertIsNone(world.ops_row(slug)["content_hold_reason"])
        self.assertEqual(sum(1 for m in world.mails if m[1] == "content_ready" and m[0] == "owner-a@clinic.example"), 1)

    def test_customer_confirms_posts_url_and_sees_site_fixes(self):
        out = walk_a_customer_acts()
        self.assertEqual(out["confirm"]["status"], 200, out["confirm"])
        self.assertEqual(out["posted"]["status"], 200, out["posted"])
        first = out["after"]["views"][0]
        self.assertTrue(first["confirmed"])
        self.assertEqual(first["published_url"], "https://blog.naver.com/clinic/223456789")
        self.assertEqual(out["fixes"]["audit"]["state"], "ok", out["fixes"]["audit"])
        self.assertGreater(len(out["fixes"]["fixes"]), 0)
        self.assertIsNotNone(out["done"])
        self.assertEqual(out["done"]["status"], 200, out["done"])
        key = out["done"]["body"]["issueKey"]
        self.assertEqual(next(f for f in out["fixes_after"]["fixes"] if f["issueKey"] == key)["status"], "done")
        self.assertEqual(out["todo"]["contentToPost"], 7, out["todo"])

    def test_no_measure_before_approval(self):
        world = WORLD
        slug = walk_b_waits_at_review()
        calls = len(world.engine_calls)
        cookie = world.cookies[slug]
        world.tick(slug, times=2)
        saved = world.clock
        try:
            world.advance(days=8)  # 48시간 자동 승인 같은 것은 없다
            world.tick(slug, times=2)
        finally:
            world.clock = saved
        self.assertEqual(world.onboarding(slug)["status"], "prompts_review")
        self.assertIsNone(world.onboarding(slug)["prompts_locked_at"])
        self.assertEqual(len(world.engine_calls), calls)
        self.assertEqual(world.sql("select run_id from public.audit_runs where brand_slug = $1", slug), [])
        self.assertFalse((Path(world.brands) / slug / "results" / "runs").exists())
        # 고객이 다른 문으로 측정을 시작할 수도 없다
        self.assertEqual(world.route("brands/[brand]/audit/start", params={"brand": slug}, cookie=cookie, body={})["status"], 403)
        self.assertIn(world.route("ops/requests", cookie=cookie, body={"brand": slug, "kind": "run_audit"})["status"], {401, 403})

    def test_held_result_invisible_then_visible_after_release(self):
        out = walk_c_held()
        self.assertEqual(out["status"], "held")
        self.assertIn("병원 인식", out["held_reason"])
        self.assertEqual(out["runs"], [])
        self.assertIsNone(out["latest"])
        self.assertTrue(out["monthly"][0]["notMeasured"])
        self.assertEqual(out["result_mails"], [])
        self.assertEqual(len(out["alerts"]), 1)
        self.assertEqual(len(out["alerts_after_ticks"]), 1, "보류 알림은 한 번만")
        self.assertEqual(out["forbidden"]["status"], 403)
        self.assertEqual(out["released"]["status"], 200, out["released"])
        self.assertEqual(out["status_after"], "live")
        self.assertEqual(len(out["runs_after"]), 1)
        self.assertFalse(out["monthly_after"][0]["notMeasured"])
        self.assertEqual(len(out["result_mails_after"]), 1)
        self.assertEqual(out["extra_calls"], 0, "공개는 다시 재지 않는다")

    def test_second_cycle_month_merge_and_new_content(self):
        world = WORLD
        out = walk_a_second_cycle()
        self.assertEqual(out["calls"], 180)
        self.assertNotEqual(out["run"], STATE["a_first_run"])
        this_month = out["monthly"][0]
        self.assertEqual(this_month["runsUsed"], 2, this_month)
        self.assertFalse(this_month["partial"], this_month)
        self.assertTrue(out["audit_same"], "사이트 진단은 달에 한 번")
        # 중립 질문 응답 수가 두 회차를 합친 값이다
        self.assertGreater(this_month["n"], 0)

        slug = walk_a_to_live()
        new = walk_a_new_month()
        self.assertNotEqual(new["site_before"], new["site_after"], "새 달에는 사이트를 다시 본다")
        by_month: Dict[str, int] = {}
        for view in new["views"]["views"]:
            by_month[view["batch_month"]] = by_month.get(view["batch_month"], 0) + 1
        self.assertEqual(by_month.get(new["month"]), 8, world.debug(slug))
        self.assertEqual(len(by_month), 2)
        questions = world.sql("select title, topic from public.content_items where brand_slug = $1 and status <> 'cancelled'", slug)
        self.assertEqual(len({r["topic"] for r in questions}), len(questions), "달이 바뀌어도 같은 주제를 다시 쓰지 않는다")
        self.assertFalse(any("UNSPEC" in (r["title"] + r["topic"]) for r in questions), questions)
        self.assertFalse(any(rival in (r["topic"] or "") for r in questions for rival in RIVALS), questions)
        content_mails = [m for m in world.mails if m[0] == "owner-a@clinic.example" and m[1] == "content_ready"]
        self.assertEqual(len(content_mails), 2, "달마다 한 번")
        current, previous = new["monthly"]
        self.assertEqual(current["month"], new["month"])
        self.assertEqual(current["runsUsed"], 1)
        self.assertEqual(previous["runsUsed"], 2)

    def test_clinic_isolation_end_to_end(self):
        world = WORLD
        a = walk_a_customer_acts() and walk_a_to_live()
        b = walk_b_waits_at_review()
        cookie_a, cookie_b = world.cookies[a], world.cookies[b]
        item = walk_a_content_revealed()["views"]["views"][0]
        routes = [
            ("brands/[brand]/onboarding/submit", "POST", {"brand": b}, {"version": 1, "answers": {}}),
            ("brands/[brand]/onboarding/prompts-approve", "POST", {"brand": b}, {"version": 1}),
            ("brands/[brand]/prompts/review", "PATCH", {"brand": b}, {"prompt_id": "x", "prompt_text": "y"}),
            ("brands/[brand]/prompts", "GET", {"brand": b}, None),
            ("brands/[brand]/site-fixes", "POST", {"brand": b}, {"issueKey": "k", "status": "done"}),
            ("brands/[brand]/content/[id]/confirm", "POST", {"brand": b, "id": item["id"]}, {"hash": "0" * 64}),
            ("brands/[brand]/content/[id]/published-url", "POST", {"brand": b, "id": item["id"]}, {"url": None}),
        ]
        for route, method, params, body in routes:
            self.assertEqual(world.route(route, method=method, params=params, cookie=cookie_a, body=body)["status"], 403, route)
        # 제 계정으로 남의 글 id 를 넣어도 찾지 못한다
        for route, body in (("brands/[brand]/content/[id]/confirm", {"hash": "0" * 64}), ("brands/[brand]/content/[id]/published-url", {"url": "https://blog.naver.com/x/1"})):
            resp = world.route(route, params={"brand": b, "id": item["id"]}, cookie=cookie_b, body=body)
            self.assertEqual(resp["status"], 404, route)
        before = world.sql("select published_url, version from public.content_items where id = $1", item["id"])[0]
        self.assertEqual(world.call("contentViews", brand=b)["views"], [])
        self.assertEqual(world.call("runs", brand=b), [])
        # B 만 돌린 tick 은 A 를 건드리지 않는다
        ops_a = world.ops_row(a)
        world.tick(b)
        after = world.ops_row(a)
        self.assertEqual({k: ops_a[k] for k in ("last_tick_at", "next_action", "last_published_run_id")},
                         {k: after[k] for k in ("last_tick_at", "next_action", "last_published_run_id")})
        self.assertEqual(world.sql("select published_url, version from public.content_items where id = $1", item["id"])[0], before)
        # 이름도 섞이지 않는다
        a_prompts = world.sql("select prompt_text from public.prompts where brand_slug = $1", a)
        self.assertFalse(any(world.names[b] in r["prompt_text"] for r in a_prompts))

    def test_no_real_network_or_claude_cli_calls(self):
        world = WORLD
        walk_a_new_month()
        walk_b_waits_at_review()
        walk_c_held()
        self.assertEqual(Path(world.violations).read_text(encoding="utf-8"), "")
        llm = world.call("llmCalls")
        self.assertGreater(llm["parse"], 0)
        self.assertGreater(llm["draft"], 0)
        self.assertGreater(llm["judge"], 0)
        self.assertGreater(llm["research"], 0)
        # 막는 장치가 실제로 도는지
        with self.assertRaises(OSError):
            socket.create_connection(("203.0.113.1", 443), timeout=1)
        with self.assertRaises(OSError):
            subprocess.run(["claude", "-p", "hello"], check=False)
        probe = subprocess.run(
            [sys.executable, "-c", "import socket\ntry:\n socket.create_connection(('203.0.113.1',443),timeout=1)\nexcept OSError as e:\n print(e)"],
            capture_output=True, text=True, timeout=30,
        )
        self.assertIn("E2E", probe.stdout, probe.stderr)
        shim = subprocess.run(["/bin/sh", "-c", "claude -p hi"], capture_output=True, text=True, timeout=30)
        self.assertEqual(shim.returncode, 97)
        recorded = Path(world.violations).read_text(encoding="utf-8")
        for needle in ("parent:connect", "parent:claude", "python:connect", "shim:claude"):
            self.assertIn(needle, recorded)
        Path(world.violations).write_text("", encoding="utf-8")

    def test_strength_articles_when_facts_are_confirmed(self):
        kinds = [v["content_kind"] for v in walk_a_content_revealed()["views"]["views"]]
        self.assertEqual(sorted(kinds), ["gap"] * 5 + ["strength"] * 3, kinds)

    def test_prompts_locked_after_approval(self):
        world = WORLD
        slug = walk_a_to_live()
        resp = world.route("brands/[brand]/prompts/review", method="PATCH", params={"brand": slug}, cookie=world.cookies[slug],
                           body={"prompt_id": STATE["edited_prompt"], "prompt_text": "승인 뒤에 몰래 고치는 질문입니다 강남구"})
        self.assertEqual(resp["status"], 409, resp)
        with self.assertRaises(RuntimeError) as caught:
            world.sql("update public.prompts set prompt_text = 'x' where brand_slug = $1", slug)
        self.assertIn("prompts_locked", str(caught.exception))

    def test_password_reset_and_login(self):
        world = WORLD
        email = "owner-reset@clinic.example"
        saved = world.clock
        world.clock = datetime.now(KST)  # 재설정 토큰 만료는 진짜 시계로 찍힌다
        self.addCleanup(setattr, world, "clock", saved)
        signup(world, "비밀번호의원", email)
        self.assertEqual(world.route("auth/signup", body={
            "email": email, "password": "correct-horse-1", "clinicName": "또가입의원", "websiteUrl": "https://clinic.example/",
            "agreeTerms": True, "agreePrivacy": True, **_legal_versions(),
        })["status"], 409)
        self.assertEqual(world.route("auth/password-reset", body={"email": email})["status"], 200)
        world.drain_worker()
        mail = [m for m in world.mails if m[0] == email and m[1] == "password_reset"]
        self.assertEqual(len(mail), 1, world.sql("select kind, status, result from public.ops_requests where brand_slug = '_account'"))
        token = mail[0][2]["url"].split("token=")[1]
        self.assertEqual(world.route("auth/password-reset", body={"token": token, "password": "new-horse-22"})["status"], 200)
        self.assertEqual(world.route("auth/password-reset", body={"token": token, "password": "again-horse-3"})["status"], 400)
        self.assertEqual(world.route("auth/login", body={"email": email, "password": "correct-horse-1"})["status"], 401)
        self.assertEqual(world.route("auth/login", body={"email": email, "password": "new-horse-22"})["status"], 200)
        leftover = world.sql("select payload from public.ops_requests where kind = 'send_password_reset'")
        self.assertTrue(all(not row["payload"].get("token") for row in leftover), leftover)

    def test_customer_who_stops_at_info_form_gets_mail_not_operator(self):
        world = WORLD
        slug = signup(world, "미응답의원", "owner-idle@clinic.example")
        world.drain_worker()
        self.assertEqual(world.onboarding(slug)["status"], "awaiting_customer", world.debug(slug))
        world.tick(slug)
        self.assertEqual([m for m in world.mails if m[0] == "owner-idle@clinic.example"], [])
        saved = world.clock
        self.addCleanup(setattr, world, "clock", saved)
        # updated_at 은 DB 의 진짜 시계로 찍히므로 시험 시계를 그 뒤로 민다
        world.clock = datetime.now(KST) + timedelta(hours=50)
        world.tick(slug, times=2)
        mails = [m for m in world.mails if m[0] == "owner-idle@clinic.example"]
        self.assertEqual([m[1] for m in mails], ["info_needed"])
        self.assertEqual(world.ops_row(slug)["next_action"], "wait_customer")

    def test_operator_surfaces_on_real_sql(self):
        world = WORLD
        slug = walk_a_to_live()
        admin = admin_cookie(world)
        database = world.db()
        worker.beat(database, "e2e-worker")
        self.assertEqual(len(world.sql("select * from public.worker_heartbeat")), 1)
        board = world.call("clinicBoard")
        row = next(r for r in board["rows"] if r["slug"] == slug)
        self.assertGreater(row["monthCostUsd"], 0)
        self.assertIsNotNone(board["lastHeartbeatAt"])
        for action, flag in (("pause", False), ("resume", True)):
            self.assertEqual(world.route("admin/clinics/[brand]/cycle", params={"brand": slug}, cookie=admin, body={"action": action})["status"], 200)
            world.tick(slug)
            self.assertEqual(world.ops_row(slug)["cycle_enabled"], flag)
        self.assertEqual(world.route("admin/support-log", cookie=admin, body={"brand": slug, "kind": "문의", "minutes": 5, "note": "시험"})["status"], 200)
        self.assertEqual(world.route("admin/support-log", cookie=world.cookies[slug], body={"brand": slug, "kind": "문의", "minutes": 5})["status"], 403)
        self.assertEqual(world.route("cron/worker-health", method="GET")["status"], 401)
        resp = world.route("cron/worker-health", method="GET", headers={"authorization": "Bearer e2e-cron"})
        self.assertEqual(resp["status"], 200, resp)
        digest = tick.build_digest(tick.World(database), database)
        self.assertIn(world.names[slug], digest)

    def test_hold_recheck_and_discard_remeasures(self):
        world = WORLD
        slug = to_prompts_review(world, "다시봄내과의원", "owner-d@clinic.example")
        self.assertEqual(approve(world, slug)["status"], 200)
        admin = admin_cookie(world)
        world.wrong_region = True
        try:
            world.tick(slug)
            self.assertEqual(world.onboarding(slug)["status"], "held", world.debug(slug))
            held_run = world.ops_row(slug)["last_audit_run_id"]
            self.assertEqual(world.route("admin/clinics/[brand]/hold", params={"brand": slug}, cookie=admin, body={"action": "recheck"})["status"], 200)
            world.drain_worker()
            self.assertEqual(world.onboarding(slug)["status"], "held", "재점검도 같은 답이면 계속 보류")
        finally:
            world.wrong_region = False
        self.assertEqual(world.route("admin/clinics/[brand]/hold", params={"brand": slug}, cookie=admin, body={"action": "discard"})["status"], 200)
        world.drain_worker()
        self.assertEqual(world.onboarding(slug)["status"], "audit_ready", world.debug(slug))
        self.assertIsNone(world.ops_row(slug)["held_reason"])
        world.tick(slug)
        self.assertEqual(world.onboarding(slug)["status"], "live", world.debug(slug))
        published = world.ops_row(slug)["last_published_run_id"]
        self.assertNotEqual(published, held_run)
        self.assertEqual([r["run_id"] for r in world.call("runs", brand=slug)], [published])

        # 운영 중 재측정이 걸리면 고객은 지난 발행본을 계속 본다
        world.advance(days=16)
        try:
            world.wrong_region = True
            world.tick(slug)
        finally:
            world.wrong_region = False
        self.assertEqual(world.onboarding(slug)["status"], "held", world.debug(slug))
        self.assertEqual([r["run_id"] for r in world.call("runs", brand=slug)], [published])
        monthly = world.call("monthly", brand=slug, now=world.clock.isoformat())
        self.assertEqual(sum(m["runsUsed"] for m in monthly), 1)
        world.advance(days=-16)

    def test_inquiry_upload_summarized_then_deleted(self):
        world = WORLD
        slug = signup(world, "문의의원", "owner-q@clinic.example")
        world.drain_worker()
        admin = admin_cookie(world)
        cookie = world.cookies[slug]
        rows = [f"{i}번 문의: 오래가는 기침 때문에 진료를 받고 싶습니다" for i in range(30)]
        body = {"masked": rows, "consent": True, "consentVersion": INQUIRY_CONSENT_VERSION}
        self.assertEqual(world.route("brands/[brand]/inquiries", params={"brand": slug}, cookie=cookie, body=body)["status"], 403,
                         "동의한 시범 병원만 켠다")
        self.assertEqual(world.route("admin/clinics/[brand]/inquiry", params={"brand": slug}, cookie=admin, body={"enabled": True})["status"], 200)
        resp = world.route("brands/[brand]/inquiries", params={"brand": slug}, cookie=cookie, body=body)
        self.assertEqual(resp["status"], 202, resp)
        world.drain_worker()
        uploads = world.sql("select status, row_count, masked_rows, error from public.inquiry_uploads where brand_slug = $1", slug)
        self.assertEqual(uploads[0]["status"], "done", uploads)
        self.assertIsNone(uploads[0]["masked_rows"], "받은 글은 처리 후 지운다")
        self.assertEqual(len(world.sql("select brand_slug from public.inquiry_summaries where brand_slug = $1", slug)), 1)


if __name__ == "__main__":
    unittest.main()
