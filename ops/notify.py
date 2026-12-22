"""고객·운영자 메일. SMTP 설정은 CLINIC_SMTP_HOST/PORT/USER/PASSWORD/FROM 환경변수로 받는다.

실패해도 예외를 올리지 않고 False 를 돌려준다. 본문에 재설정 링크가 들어갈 수 있으므로
로그에는 예외 종류만 남기고 메시지·본문·수신 주소는 남기지 않는다.
"""
from __future__ import annotations

import os
import smtplib
import ssl
from dataclasses import dataclass
from email.message import EmailMessage
from typing import Any, Dict, Optional, Tuple

from common.proc import log

SMTP_TIMEOUT_S = 30
WEBHOOK_TIMEOUT_S = 10

TEMPLATES: Dict[str, Tuple[str, str]] = {
    "password_reset": (
        "비밀번호 재설정 안내",
        "아래 링크에서 새 비밀번호를 설정해 주세요. 링크는 1시간 동안만 쓸 수 있습니다.\n\n{url}\n\n"
        "직접 요청하지 않으셨다면 이 메일은 무시하셔도 됩니다.",
    ),
    "info_needed": (
        "{clinic_name} 정보 확인 부탁드립니다",
        "측정을 시작하려면 병원 정보 확인이 필요합니다. 아래 링크에서 내용을 확인해 주세요.\n\n{url}",
    ),
    "prompts_ready": (
        "{clinic_name} 측정 질문이 준비됐습니다",
        "AI에게 물어볼 질문을 만들었습니다. 아래 링크에서 확인해 주세요.\n\n{url}",
    ),
    "prompts_reminder": (
        "{clinic_name} 측정 질문 확인을 기다리고 있습니다",
        "AI에게 물어볼 질문을 확인해 주셔야 첫 측정을 시작할 수 있습니다. "
        "아래 링크에서 질문을 보시고 '확인했습니다' 버튼을 눌러 주세요. 버튼을 누르기 전에는 측정이 시작되지 않습니다.\n\n{url}",
    ),
    "results_ready": (
        "{clinic_name} AI 노출 결과가 나왔습니다",
        "이번 측정 결과가 나왔습니다. 아래 링크에서 확인해 주세요.\n\n{url}",
    ),
    "inquiry_failed": (
        "{clinic_name} 문의 파일을 반영하지 못했습니다",
        "올려 주신 문의 파일을 처리하지 못해, 파일 없이 측정 질문을 만들었습니다. "
        "보내 주신 문장은 모두 삭제했습니다. 원하시면 나중에 다시 올려 주세요.",
    ),
    "content_ready": (
        "{clinic_name} 콘텐츠 초안이 준비됐습니다",
        "새 콘텐츠 초안을 만들었습니다. 아래 링크에서 확인해 주세요.\n\n{url}",
    ),
}


@dataclass(frozen=True)
class SmtpSettings:
    host: str
    port: int
    user: str
    password: str
    sender: str


def _settings() -> Optional[SmtpSettings]:
    get = lambda key: os.environ.get(f"CLINIC_SMTP_{key}", "").strip()  # noqa: E731
    host, user, password, sender = get("HOST"), get("USER"), get("PASSWORD"), get("FROM")
    if not (host and user and password and sender):
        return None
    try:
        port = int(get("PORT") or 587)
    except ValueError:
        return None
    return SmtpSettings(host, port, user, password, sender)


def _deliver(settings: SmtpSettings, to: str, subject: str, body: str) -> None:
    message = EmailMessage()  # 머리글에 줄바꿈이 있으면 여기서 ValueError — 헤더 주입 차단
    message["Subject"] = subject
    message["From"] = settings.sender
    message["To"] = to
    message.set_content(body)
    # 재설정 토큰과 SMTP 비밀번호가 지나가므로 인증서와 호스트 이름을 검증한다.
    context = ssl.create_default_context()
    if settings.port == 465:
        with smtplib.SMTP_SSL(settings.host, settings.port, timeout=SMTP_TIMEOUT_S, context=context) as smtp:
            smtp.login(settings.user, settings.password)
            smtp.send_message(message)
    else:
        with smtplib.SMTP(settings.host, settings.port, timeout=SMTP_TIMEOUT_S) as smtp:
            smtp.starttls(context=context)  # 지원하지 않는 서버면 예외 — 평문으로 보내지 않는다
            smtp.login(settings.user, settings.password)
            smtp.send_message(message)


def _send(to: str, subject: str, body: str, what: str) -> bool:
    settings = _settings()
    if settings is None:
        log(f"메일 생략({what}): CLINIC_SMTP_* 설정 없음")
        return False
    try:
        _deliver(settings, to, subject, body)
    except Exception as exc:
        log(f"메일 실패({what}): {type(exc).__name__}")
        return False
    return True


def send_customer_mail(to: str, template: str, ctx: Dict[str, Any]) -> bool:
    spec = TEMPLATES.get(template)
    if spec is None:
        log(f"메일 생략: 모르는 템플릿 {template!r}")
        return False
    values = {"clinic_name": "병원", **ctx}
    try:
        subject, body = spec[0].format(**values), spec[1].format(**values)
    except KeyError as exc:
        log(f"메일 생략({template}): 값 없음 {exc}")
        return False
    return _send(to, subject, body, template)


def _post_operator_webhook(text: str) -> bool:
    """대시보드 lib/ops/operator-webhook.ts 와 같은 웹훅·형식({"text": ...}). 주소가 없으면 False."""
    url = os.environ.get("OPERATOR_ALERT_WEBHOOK_URL", "").strip()
    if not url:
        return False
    try:
        import requests

        resp = requests.post(url, json={"text": text}, timeout=WEBHOOK_TIMEOUT_S)
    except Exception as exc:  # 주소에 비밀 토큰이 들어 있을 수 있어 예외 문구는 남기지 않는다
        log(f"운영자 웹훅 실패: {type(exc).__name__}")
        return False
    if not resp.ok:
        log(f"운영자 웹훅 응답 HTTP {resp.status_code}")
        return False
    return True


def alert_operator(subject: str, body: str) -> bool:
    """운영자 알림. 웹훅(OPERATOR_ALERT_WEBHOOK_URL)과 메일 둘 다 시도하고 하나라도 가면 True."""
    hooked = _post_operator_webhook(f"{subject}\n{body}")
    settings = _settings()
    to = os.environ.get("OPS_DIGEST_TO", "").strip() or (settings.sender if settings else "")
    mailed = _send(to, subject, body, "운영자 알림")
    return hooked or mailed
