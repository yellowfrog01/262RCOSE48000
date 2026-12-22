"""측정 주기 안의 사이트 진단 — 홈페이지는 tech_audit, 네이버 블로그는 blog_audit.

execute_cycle 이 유료 측정 직전(브랜드 잠금 안, can_start·질문 점검 통과 뒤)에 부른다.
수집(collect)과 판정(judge)은 모두 결정적 경로라 LLM 비용이 없다(audit_pipeline.judges 는 쓰지 않는다).

원칙
- 실패해도 측정은 계속한다. 예외는 밖으로 나가지 않고 ops_events 에만 남는다.
- 결과는 brands/<slug>/site_audit_status.json 에 {kind, checked_at, state, reason} 으로 남기고 동기화한다.
  state = ok | unknown(접속 못함·수집 실패) | needs_check(JS 로만 그려져 정적 수집으로 못 읽음).
  화면은 unknown/needs_check 를 "확인 못 함"으로 보여야 하며 0건으로 읽으면 안 된다.
- brand_ops.last_site_audit_at 은 ok 와 종결 상태(unknown·needs_check)에서만 갱신한다.
  수집기 비정상 종료·타임아웃은 갱신하지 않아 다음 주기에 다시 돈다.
- 달 경계는 budget_guard 와 같은 KST.
- 고객이 넣은 주소라 http(s)·공인 주소만 가져온다(common.url_safety). 수집 프로세스에도
  SITE_AUDIT_PUBLIC_ONLY=1 을 줘서 리다이렉트·sitemap 링크까지 같은 검사를 받는다.
"""
from __future__ import annotations

import glob
import json
import os
import sys
import tempfile
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

from common.proc import log
from common.shared_hosts import owned_prefix_from_url, url_matches_prefix
from common.url_safety import is_public_http_url
from ops import budget_guard

STEP_TIMEOUT_S = 600
SYNC_TIMEOUT_S = 180
JS_ONLY_MIN_CHARS = 200
STATUS_FILE = "site_audit_status.json"
NAVER_BLOG_HOST = "blog.naver.com"

STATE_OK = "ok"
STATE_UNKNOWN = "unknown"
STATE_NEEDS_CHECK = "needs_check"


@dataclass
class SiteAuditOutcome:
    kind: str                    # "tech" | "blog" | "none"
    ok: bool
    reason: str
    state: str = STATE_OK        # ok | unknown | needs_check
    terminal: bool = True        # False 면 일시 실패 — last_site_audit_at 을 갱신하지 않고 다음 주기에 재시도


# ---------------------------------------------------------------------------
# 주기
# ---------------------------------------------------------------------------


def is_due(last_site_audit_at: Any, now: datetime) -> bool:
    """마지막 진단이 없거나 이번 KST 달 이전이면 돈다."""
    from ops.tick import parse_ts  # 순환 import 방지: tick 이 이 모듈을 부른다

    last = parse_ts(last_site_audit_at)
    if last is None:
        return True
    month_start, _ = budget_guard._boundaries(now)
    return last < month_start


# ---------------------------------------------------------------------------
# 대상 해석
# ---------------------------------------------------------------------------


def _read_config(path: str) -> Dict[str, Any]:
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def resolve_target(cfg: Dict[str, Any]) -> Tuple[str, str]:
    """(kind, url). 대상이 없으면 ("none", "")."""
    site_url = str(((cfg.get("site") or {}) if isinstance(cfg.get("site"), dict) else {}).get("url") or "").strip()
    prefixes = [str(p) for p in cfg.get("owned_url_prefixes") or []]
    if site_url:
        prefix = owned_prefix_from_url(site_url)
        if prefix and prefix.startswith(f"{NAVER_BLOG_HOST}/"):
            return "blog", f"https://{prefix}"
        if prefix or _is_shared(site_url):
            return "none", ""  # 인스타·카페 등은 정적 진단 대상이 아니다
        return "tech", site_url
    for prefix in prefixes:
        if prefix.lower().startswith(f"{NAVER_BLOG_HOST}/") and url_matches_prefix(f"https://{prefix}", prefix):
            return "blog", f"https://{prefix}"
    return "none", ""


def _is_shared(url: str) -> bool:
    from common.shared_hosts import is_shared_host
    from urllib.parse import urlparse

    try:
        return is_shared_host(urlparse(url if "://" in url else f"https://{url}").hostname or "")
    except ValueError:
        return False


# ---------------------------------------------------------------------------
# 실행
# ---------------------------------------------------------------------------


def _run_cmd(args: List[str], *, cwd: str, timeout: int) -> Tuple[bool, str]:
    from ops import tick

    env = os.environ.copy()
    env["SITE_AUDIT_PUBLIC_ONLY"] = "1"
    return tick.run_cmd(args, cwd=cwd, timeout=timeout, env=env)


def _repo_root() -> str:
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _audit_files(brand_dir: str, kind_dir: str) -> set:
    return set(glob.glob(os.path.join(brand_dir, kind_dir, f"{kind_dir}_*.json")))


def _load_json(path: str) -> Optional[Dict[str, Any]]:
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _collect_and_judge(view: Any, module_dir: str, collect_extra: List[str]) -> Tuple[Optional[str], str]:
    """(새 산출물 경로, 실패 사유). 실패하면 경로는 None."""
    root = _repo_root()
    before = _audit_files(view.brand_dir, module_dir)
    env_py = [sys.executable, "-m", f"{module_dir}.collect", "--brand", view.cfg_path, *collect_extra]
    ok, out = _run_cmd(env_py, cwd=root, timeout=STEP_TIMEOUT_S)
    if not ok:
        return None, f"수집 실패: {out}"
    created = sorted(_audit_files(view.brand_dir, module_dir) - before)
    if not created:
        return None, "수집 산출물이 만들어지지 않음"
    artifact = created[-1]
    ok, out = _run_cmd([sys.executable, "-m", f"{module_dir}.judge", "--input", artifact], cwd=root, timeout=STEP_TIMEOUT_S)
    if not ok:
        return None, f"판정 실패: {out}"
    return artifact, ""


def _classify_tech(data: Dict[str, Any]) -> SiteAuditOutcome:
    errors = [e for e in data.get("errors") or [] if isinstance(e, dict)]
    pages = [p for p in data.get("sampled_pages") or [] if isinstance(p, dict)]
    home = pages[0] if pages else None
    status = (home or {}).get("status_code")
    if any(e.get("stage") == "root_fetch" for e in errors) or home is None or status is None or int(status) >= 400:
        detail = f"응답 코드 {status}" if status else "접속 실패"
        return SiteAuditOutcome("tech", False, f"사이트에 접속하지 못함({detail})", STATE_UNKNOWN)
    chars: Optional[int] = None
    for check in home.get("checks") or []:
        if isinstance(check, dict) and check.get("id") == "visible_text_volume":
            value = (check.get("observed") or {}).get("chars")
            if isinstance(value, (int, float)):
                chars = int(value)
    if chars is not None and chars < JS_ONLY_MIN_CHARS:
        return SiteAuditOutcome(
            "tech", False,
            f"첫 화면 글자가 {chars}자뿐이라 자바스크립트로 그려지는 사이트로 보임 — 정적 수집으로는 읽지 못해 사람이 확인 필요",
            STATE_NEEDS_CHECK,
        )
    return SiteAuditOutcome("tech", True, "홈페이지 기술 진단 완료", STATE_OK)


def _classify_blog(data: Dict[str, Any]) -> SiteAuditOutcome:
    crawled = int((data.get("blog") or {}).get("posts_crawled") or 0)
    if crawled <= 0:
        return SiteAuditOutcome("blog", False, "블로그 글을 한 편도 읽지 못함 — 사람이 확인 필요", STATE_NEEDS_CHECK)
    return SiteAuditOutcome("blog", True, f"블로그 진단 완료(글 {crawled}편)", STATE_OK)


def run_site_audit(view: Any) -> SiteAuditOutcome:
    """수집 + 결정적 판정 한 번. 예외를 던지지 않는다."""
    try:
        kind, url = resolve_target(_read_config(view.cfg_path))
        if kind == "none":
            return SiteAuditOutcome("none", False, "진단할 홈페이지·블로그 주소가 없음", STATE_UNKNOWN, terminal=False)
        if not is_public_http_url(url):
            return SiteAuditOutcome(kind, False, "공인 http(s) 주소가 아니어서 가져오지 않음", STATE_UNKNOWN)
        if kind == "blog":
            artifact, problem = _collect_and_judge(view, "blog_audit", ["--blog-url", url])
        else:
            artifact, problem = _collect_and_judge(view, "tech_audit", [])
        if artifact is None:
            return SiteAuditOutcome(kind, False, problem, STATE_UNKNOWN, terminal=False)
        data = _load_json(artifact)
        if data is None:
            return SiteAuditOutcome(kind, False, "수집 산출물을 읽지 못함", STATE_UNKNOWN, terminal=False)
        return _classify_blog(data) if kind == "blog" else _classify_tech(data)
    except Exception as exc:  # 진단 실패가 측정을 막으면 안 된다
        return SiteAuditOutcome("none", False, f"예기치 못한 오류: {type(exc).__name__}: {exc}", STATE_UNKNOWN, terminal=False)


# ---------------------------------------------------------------------------
# 상태 파일·동기화·기록
# ---------------------------------------------------------------------------


def write_status(view: Any, outcome: SiteAuditOutcome, checked_at: str) -> None:
    payload = {"kind": outcome.kind, "checked_at": checked_at, "state": outcome.state, "reason": outcome.reason[:500]}
    os.makedirs(view.brand_dir, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".site_audit_status.", dir=view.brand_dir, text=True)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
        os.replace(tmp, os.path.join(view.brand_dir, STATUS_FILE))
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def sync_status(view: Any) -> Tuple[bool, str]:
    from ops import tick

    return tick.run_cmd(
        ["npx", "tsx", "scripts/site-audit-sync.ts", "--brand", view.slug],
        cwd=tick.DASHBOARD_DIR, timeout=SYNC_TIMEOUT_S,
    )


def maybe_run_site_audit(ops: Any, view: Any) -> Optional[SiteAuditOutcome]:
    """이번 달 아직 안 돌았으면 돌린다. 어떤 실패도 호출자(측정)로 전파하지 않는다."""
    from ops import tick

    try:
        if not is_due(view.ops.get("last_site_audit_at"), tick.now()):
            return None
        outcome = run_site_audit(view)
        checked_at = tick.iso(tick.now()) or ""
        try:
            write_status(view, outcome, checked_at)
        except OSError as exc:
            log(f"  site_audit_status.json 기록 실패: {exc}")
        level = "info" if outcome.ok else "warn"
        kind_label = "ok" if outcome.ok else ("retry" if not outcome.terminal else outcome.state)
        ops.event(view.slug, f"site_audit.{kind_label}", f"사이트 진단({outcome.kind}): {outcome.reason}",
                  level=level, payload={"kind": outcome.kind, "state": outcome.state, "terminal": outcome.terminal})
        if outcome.terminal:
            ops.patch_ops(view, {"last_site_audit_at": checked_at})
        synced, out = sync_status(view)
        if not synced:
            ops.event(view.slug, "site_audit.sync_failed", f"진단 결과 동기화 실패: {out}"[:500], level="warn")
        return outcome
    except Exception as exc:
        log(f"  사이트 진단 처리 오류(측정은 계속): {type(exc).__name__}: {exc}")
        try:
            ops.event(view.slug, "site_audit.error", f"사이트 진단 처리 오류: {type(exc).__name__}: {exc}", level="warn")
        except Exception:
            pass
        return None
