#!/usr/bin/env python3
"""UI 확인용 로컬 데모. 메모리 DB 에 가짜 병원 3곳을 실제 경로로 만들고 next dev 를 띄운다.

진짜 Supabase·유료 API·운영 일꾼에 닿지 않는다. 대역은 tests/test_clinic_e2e.py 와 같다.
개발 서버의 SUPABASE_URL 은 로컬 대역이고, 프로세스 환경값이 dashboard/.env.local 보다 먼저다.
끄면 데이터는 사라진다.

    .venv/bin/python3 dashboard/scripts/dev/clinic_demo.py [--port 3100] [--present --delay 1]
"""
from __future__ import annotations

import argparse
import json
import os
import secrets
import signal
import subprocess
import sys
import time
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from datetime import datetime, timedelta
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[3]
DASHBOARD = ROOT / "dashboard"
sys.path[:0] = [str(ROOT), str(ROOT / "tests")]
os.chdir(ROOT)

import test_clinic_e2e as e2e  # noqa: E402

PASSWORD = "correct-horse-1"
LIVE = ("예시튼튼내과의원", "live@demo.test")
REVIEW = ("예시바른내과의원", "review@demo.test")
INTAKE = ("예시봄날내과의원", "intake@demo.test")
OPERATOR = "ops@clinic.test"


def say(message: str) -> None:
    print(f"[demo] {message}", flush=True)


# 대역 LLM 의 글은 "내과 진료 전에 확인할 것 3" 같은 자리표시자라 화면을 판단하기 어렵다. 이번 달 글만 그럴듯한 가짜 글로 바꾼다.
GAP_ARTICLES = [
    ("2주 넘게 이어지는 기침, 언제 내과 진료를 받아야 할까요", "오래가는 기침",
     "감기가 나은 뒤에도 기침이 남는 경우는 흔하지만, 기간과 함께 나타나는 증상에 따라 확인이 필요할 수 있습니다.",
     ["기침이 3주 이상 이어지는 경우", "숨이 차거나 가슴이 답답한 증상이 함께 있는 경우", "밤에 기침이 심해 잠을 자주 깨는 경우"]),
    ("위내시경 전날 준비, 무엇을 지켜야 할까요", "위내시경 준비",
     "검사 전 준비를 지키면 위 안을 더 잘 살펴볼 수 있습니다. 복용 중인 약이 있다면 미리 알려 주세요.",
     ["검사 전 정해진 시간부터 금식하기", "복용 중인 약과 지병을 미리 알리기", "수면 내시경이라면 당일 운전 계획 세우지 않기"]),
    ("건강검진 결과지, 어떤 수치부터 살펴보면 좋을까요", "건강검진 결과",
     "결과지의 숫자는 나이와 병력에 따라 의미가 달라질 수 있어, 지난 결과와 함께 보는 것이 좋습니다.",
     ["혈압과 공복 혈당", "콜레스테롤 수치", "간 수치와 지난해 결과 비교"]),
    ("고혈압 약을 처음 시작할 때 알아둘 점", "고혈압 약",
     "혈압약은 생활 습관 관리와 함께 꾸준히 확인하며 조절합니다. 임의로 중단하기 전에 먼저 상담해 주세요.",
     ["집에서 혈압을 재는 시간 정하기", "약을 거르지 않는 방법 찾기", "어지러움 같은 변화를 기록해 진료 때 알리기"]),
    ("속쓰림이 오래갈 때 확인해 볼 생활 습관", "속쓰림",
     "속쓰림은 식사 시간과 수면, 복용 약의 영향을 받기도 합니다. 증상이 이어지면 진료로 원인을 확인하는 것이 좋습니다.",
     ["늦은 저녁 식사 뒤 바로 눕는지", "커피·술·매운 음식을 자주 먹는지", "체중 감소나 검은 변이 함께 있는지"]),
]
STRENGTH_ARTICLES = [
    ("평일에 시간 내기 어렵다면, 주말 진료를 이렇게 이용해 보세요", "주말 진료",
     "예시튼튼내과의원은 주말에도 진료합니다. 방문 전 확인하면 대기를 줄이는 데 도움이 됩니다.",
     ["진료 시간 미리 확인하기", "복용 중인 약 목록 챙기기", "검사가 필요한 경우 금식 여부 문의하기"]),
    ("내과 전문의에게 처음 진료받을 때 준비하면 좋은 것", "전문의 진료",
     "예시튼튼내과의원은 내과 전문의가 직접 진료합니다. 증상을 미리 정리해 오시면 상담에 도움이 됩니다.",
     ["증상이 시작된 시기와 변화", "과거 검사 결과", "궁금한 점을 적은 메모"]),
    ("건강검진 결과를 들으러 갈 때 물어보면 좋은 질문", "검진 결과 상담",
     "예시튼튼내과의원에서는 검진 결과를 지난 기록과 함께 설명해 드립니다. 궁금한 점은 메모해 오셔도 좋습니다.",
     ["가장 먼저 관리할 수치는 무엇인지", "언제 다시 검사하면 되는지", "생활 습관에서 바꿀 점은 무엇인지"]),
]


def article_body(title: str, intro: str, points: list[str]) -> str:
    items = "\n".join(f"- {point}" for point in points)
    return (
        f"# {title}\n\n〔이미지: 표지〕\n\n{intro}\n\n## 이런 점을 확인해 보세요\n\n{items}\n\n〔이미지: 설명 1〕\n\n"
        "## 진료가 필요한 경우\n\n증상이 이어지거나 일상생활이 불편하다면 진료를 받아 원인을 확인하는 것이 좋습니다. "
        "치료 방법과 경과는 개인에 따라 다를 수 있습니다.\n\n〔이미지: 설명 2〕\n\n"
        "| 확인할 것 | 내용 |\n| --- | --- |\n| 기간 | 증상이 얼마나 이어졌는지 |\n| 함께 나타나는 증상 | 열, 통증, 불편한 점 |\n\n"
        "## 예시튼튼내과의원 안내\n\n서울 강남구에 있는 내과입니다. 진료 시간과 예약 방법은 병원으로 문의해 주세요.\n\n〔이미지: 설명 3〕\n\n"
        "*이 글은 일반적인 건강 정보이며 개인별 진단을 대신하지 않습니다.*"
    )


def pick_articles(kinds: list[str]) -> list[tuple]:
    """글 종류마다 맞는 예시 글을 고른다. 한쪽 예시가 모자라면 남은 다른 쪽 예시를 쓰고, 다 쓰면 처음부터 다시 쓴다.

    글 수는 날짜·주기에 따라 달라져 예시 수보다 많을 수 있다(2026-12-18 맥북 시연 리허설에서 StopIteration).
    """
    gaps, strengths = list(GAP_ARTICLES), list(STRENGTH_ARTICLES)
    everything = GAP_ARTICLES + STRENGTH_ARTICLES
    picked: list[tuple] = []
    for i, kind in enumerate(kinds):
        first, second = (gaps, strengths) if "gap" in kind else (strengths, gaps)
        if first:
            picked.append(first.pop(0))
        elif second:
            picked.append(second.pop(0))
        else:
            picked.append(everything[i % len(everything)])
    return picked


def write_real_looking_articles(world: e2e.World, slug: str) -> None:
    """내용만 바꾸므로 version 트리거를 잠시 끈다. 판정 표시(qa_passed_version)와 공개 상태는 그대로다."""
    rows = world.sql(
        "select id, content_kind from public.content_items where brand_slug = $1 and batch_month = "
        "(select max(batch_month) from public.content_items where brand_slug = $1) and status <> 'cancelled' order by created_at",
        slug,
    )
    picks = pick_articles([str(row["content_kind"]) for row in rows])
    world.sql("reset role")
    world.sql("alter table public.content_items disable trigger user")
    for row, (title, topic, intro, points) in zip(rows, picks):
        world.sql(
            "update public.content_items set title = $2, topic = $3, summary = $4, body_markdown = $5, "
            "meta_title = $2, meta_description = $4 where id = $1",
            row["id"], title, topic, intro.replace(LIVE[0], world.names[slug]),
            article_body(title, intro, points).replace(LIVE[0], world.names[slug]),
        )
    world.sql("alter table public.content_items enable trigger user")
    world.sql("set role service_role")


# 대역 조사는 모든 항목을 찾은 것으로 나와 "확인이 필요한 정보" 섹션이 안 보인다. 못 찾은 항목을 넣어 화면에 띄운다.
NOT_FOUND_ITEMS = [
    {"key": "owner_credentials", "label": "대표자 이력", "status": "not_found", "value": [], "sources": [],
     "note": "원장님의 전문의 자격과 주요 경력을 알려 주세요."},
    {"key": "booking", "label": "예약·상담 방식", "status": "not_found", "value": [], "sources": [], "note": ""},
    {"key": "address", "label": "주소·연락처", "status": "not_found",
     "value": ["서울 강남구 예시로 123 (지도 사이트)", "서울 강남구 예시로 123, 3층 (병원 소개 글)"], "sources": [],
     "note": "조사에서 주소가 서로 다르게 나왔어요. 맞는 주소와 전화번호를 적어 주세요."},
]


def add_not_found_items(world: e2e.World, slug: str) -> None:
    research = world.onboarding(slug)["research"]
    keys = {item["key"] for item in NOT_FOUND_ITEMS}
    items = [item for item in research["items"] if item["key"] not in keys] + NOT_FOUND_ITEMS
    world.sql("update public.brand_onboarding set research = $2::jsonb where brand_slug = $1",
              slug, json.dumps({**research, "items": items}, ensure_ascii=False))


def build(world: e2e.World) -> str:
    """측정 3회(지난달 2회, 이번 달 1회)와 두 달치 콘텐츠가 있는 병원을 만든다."""
    # 날짜가 오늘을 넘으면 화면 집계에서 빠지므로 마지막 측정이 어제쯤 되게 시작한다.
    world.clock = datetime.now(e2e.KST).replace(minute=0, second=0, microsecond=0) - timedelta(days=31)
    say("병원 1: 가입 → 질문 확인 → 첫 측정")
    slug = e2e.to_prompts_review(world, *LIVE)
    resp = e2e.approve(world, slug)
    assert resp["status"] == 200, resp
    world.tick(slug)
    assert world.onboarding(slug)["status"] == "live", world.debug(slug)

    say("병원 1: 콘텐츠 8편 공개, 원장이 1편 확인·게시")
    with mock.patch.dict(os.environ, {"CLINIC_CONTENT_AUTOPUBLISH": "1"}):
        world.tick(slug)
        world.tick(slug)
        views = world.call("contentViews", brand=slug)["views"]
        base = {"brand": slug, "id": views[0]["id"]}
        cookie = world.cookies[slug]
        world.route("brands/[brand]/content/[id]/confirm", params=base, cookie=cookie, body={"hash": views[0]["hash"]})
        world.route("brands/[brand]/content/[id]/published-url", params=base, cookie=cookie,
                    body={"url": "https://blog.naver.com/example/223456789"})
        say("병원 1: 2·3회차 측정, 이번 달 콘텐츠")
        # 시계만 과거라 요청의 created_at 은 실제 현재다. 일꾼의 6시간 재시도 대기에 걸리지 않게 과거로 민다.
        world.sql("update public.ops_requests set created_at = created_at - interval '40 days' where kind = 'generate_content'")
        for _ in range(2):
            world.advance(days=15, hours=1)
            world.tick(slug)
            world.tick(slug)
    world.clock = datetime.now(e2e.KST)
    write_real_looking_articles(world, slug)

    say("병원 2: 질문 확인 대기")
    e2e.to_prompts_review(world, *REVIEW)
    say("병원 3: 가입 직후, 정보 입력 대기")
    intake = e2e.signup(world, *INTAKE)
    world.drain_worker()
    assert world.onboarding(intake)["status"] == "awaiting_customer", world.debug(intake)
    add_not_found_items(world, intake)

    # 운영자 계정도 같은 비밀번호로 로그인할 수 있게 한다.
    world.sql(
        "update public.accounts set password_hash = (select password_hash from public.accounts where email = $1) where email = $2",
        LIVE[1], OPERATOR,
    )
    return slug


def present(world: e2e.World, proc: subprocess.Popen, delay: int, port: int) -> None:
    """새 가입만 진행한다. 정보 제출과 질문 승인은 브라우저에서만 받는다."""
    first_mail = len(world.delivered)
    visible_mail = first_mail
    release_at = None

    class Inbox(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path != "/":
                self.send_error(404)
                return
            cards = "".join(
                f"<article><small>{escape(to)}</small><h2>{escape(subject)}</h2><p>{escape(body)}</p></article>"
                for to, subject, body in reversed(world.delivered[first_mail:visible_mail])
            )
            page = (
                "<!doctype html><meta charset=utf-8><meta http-equiv=refresh content=3><title>클리닉 오토 · 운영 알림</title>"
                "<style>body{background:#f3f6fa;color:#16314b;font:18px/1.6 sans-serif;"
                "max-width:900px;margin:60px auto;padding:0 20px}article{background:white;"
                "padding:28px;margin:20px 0;border-radius:16px}small{color:#146854}"
                "p{white-space:pre-wrap;overflow-wrap:anywhere}</style>"
                "<h1>운영 알림</h1>로컬 시연용 알림함 · 외부 발송 없음" + cards
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(page)

    with ThreadingHTTPServer(("127.0.0.1", port + 1), Inbox) as inbox:
        say("가입 화면에서 예시로 시작하는 병원 이름을 사용하세요.")
        say(f"운영 알림 http://127.0.0.1:{port + 1} · 단계 간격 {delay}초")
        inbox.timeout = 0.4
        seen = {}
        while proc.poll() is None:
            inbox.handle_request()
            if release_at is not None and time.monotonic() >= release_at:
                visible_mail = len(world.delivered)
                release_at = None
                say("운영 알림 준비 완료")
            for row in world.sql(
                "select brand_slug, display_name, status from public.brand_onboarding"
            ):
                slug, name, status = row["brand_slug"], row["display_name"], row["status"]
                if slug in world.cookies or not name.startswith("예시"):
                    continue
                world.names[slug] = name
                previous, due = seen.get(slug, (None, 0))
                if status != previous:
                    say(f"{name} · {status}")
                    seen[slug] = (status, time.monotonic() + delay)
                    continue
                if time.monotonic() < due or status in ("awaiting_customer", "prompts_review"):
                    continue
                world.clock = datetime.now(e2e.KST)
                seen[slug] = (status, float("inf"))
                if status == "created":
                    world.drain_worker()
                    # 폼 초기값만 준비한다. 제출·상태 전환은 실제 브라우저 요청에 맡긴다.
                    answers = e2e.answers_for(world, slug)
                    answers["competition_text"] = ", ".join(e2e.RIVALS)
                    world.sql("update public.brand_onboarding set customer_answers=$2::jsonb "
                              "where brand_slug=$1 and status='awaiting_customer'",
                              slug, json.dumps(answers, ensure_ascii=False))
                elif status in ("generating", "audit_ready"):
                    world.tick(slug)
                elif status == "live":
                    with mock.patch.dict(os.environ, {"CLINIC_CONTENT_AUTOPUBLISH": "1"}):
                        world.tick(slug, times=2)
                    write_real_looking_articles(world, slug)
                    release_at = time.monotonic() + delay
                    say(f"{name} · 콘텐츠 준비 완료")
                if release_at is None:
                    visible_mail = len(world.delivered)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=3100)
    parser.add_argument("--present", action="store_true")
    parser.add_argument("--delay", type=int, default=1)
    args = parser.parse_args()
    if not 1 <= args.port <= (65534 if args.present else 65535):
        parser.error("invalid port")
    if args.delay < 1:
        parser.error("--delay must be positive")
    if args.present:
        e2e.RIVALS = ("예시파랑내과", "예시노랑내과")
        os.environ["CLINIC_DEMO_PRESENT"] = "1"
        os.environ["CLINIC_DEMO_DELAY"] = str(args.delay)

    world = e2e.World()
    e2e.WORLD = world
    next_proc = None

    def stop(*_):
        if next_proc and next_proc.poll() is None:
            next_proc.terminate()
        world.stop()
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        world.start()
        build(world)
        if world.step_errors:
            say(f"단계 오류: {world.step_errors}")

        # 시연 중에도 네트워크·메일·엔진 대역을 유지한다.
        env = {k: v for k, v in os.environ.items() if not k.startswith(("ANTHROPIC_", "OPENAI_", "GEMINI_", "SEARCHAPI_"))}
        env.update(world.env())
        env.update({
            "ANTHROPIC_BASE_URL": f"{world.url}/anthropic",  # 유료 버튼을 눌러도 대역으로 간다
            "ANTHROPIC_API_KEY": "demo-not-a-real-key",
            "CRON_SECRET": "demo-cron",
            # 켤 때마다 병원 주소가 바뀌므로, 이전 실행의 로그인이 없어진 주소로 보내 404 가 나지 않게 무효로 만든다.
            "SESSION_SECRET": secrets.token_hex(32),
        })
        for name in ("CLINIC_SMTP_HOST", "CLINIC_SMTP_USER", "CLINIC_SMTP_PASSWORD", "CLINIC_SMTP_FROM"):
            env.pop(name, None)
        next_proc = subprocess.Popen(["npx", "next", "dev", "-H", "127.0.0.1", "-p", str(args.port)], cwd=DASHBOARD, env=env)
        say(f"준비 완료: http://127.0.0.1:{args.port}  (대역 DB {world.url})")
        say(f"완성 병원 {LIVE[1]} / 질문 확인 {REVIEW[1]} / 정보 입력 {INTAKE[1]} / 운영자 {OPERATOR}, 비밀번호 {PASSWORD}")
        if args.present:
            present(world, next_proc, args.delay, args.port)
        next_proc.wait()
    finally:
        if next_proc and next_proc.poll() is None:
            next_proc.terminate()
        world.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
