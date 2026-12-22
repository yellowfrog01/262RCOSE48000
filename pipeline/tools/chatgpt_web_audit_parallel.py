"""
ChatGPT 웹 audit — 병렬 탭 (asyncio + playwright async)

`chatgpt_web_audit.py` 의 4탭 병렬 버전. 같은 schema/파일(raw_responses_web.json) 을
공유하므로 `04_parse_responses.py` 가 그대로 동작.

실측 (2026-05-22, andersson_bell / 13bom):
  · 단일 탭 (원본 코드)              : 54 s/건
  · 단일 탭 (sleep 단축 + 공격적 옵션) : 15.3 s/건
  · 4탭 병렬 (이 스크립트)            : 6.0 s/건  ← 권장
  · 6탭 병렬                         : 4.1 s/건  (anti-abuse 위험)

1500건 환산: 단일 탭 6.4h → 4탭 약 2.5h (실패 재시도 포함 ~3~4h).
4탭 초과는 ChatGPT anti-abuse 누적 위험 ↑.

⚠ Terms of Use 자동화 조항 위반 — 본인 책임으로 사용 ([chatgpt_web_audit.py](chatgpt_web_audit.py) 동일).

═══════════════════════════════════════════════════════════════════
사전 준비 — Chrome 디버그 포트 띄우고 ChatGPT 로그인
═══════════════════════════════════════════════════════════════════

  /Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome \\
    --remote-debugging-port=9222 \\
    --user-data-dir=$HOME/chrome_chatgpt_session \\
    https://chatgpt.com/

═══════════════════════════════════════════════════════════════════
실행
═══════════════════════════════════════════════════════════════════

  python pipeline/tools/chatgpt_web_audit_parallel.py \\
    --brand brands/<slug>/brand_config.json \\
    --tabs 4 \\
    --max-calls 1500

권장 옵션 (citation 보존 우선):
  --tabs 4
  --cite-wait-s 30   --cite-stable-s 4      # source 카드/inline anchor 렌더 대기
  --min-delay 0.1    --max-delay 0.3        # 탭당 다음 prompt 사이 jitter
  --long-break-prob 0                       # 안 씀
"""
from __future__ import annotations

import argparse
import asyncio
import csv
import json
import os
import random
import re
import sys
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

from playwright.async_api import (
    Page,
    TimeoutError as PWTimeout,
    async_playwright,
)

CHATGPT_URL = "https://chatgpt.com/"
SEL_PROMPT_TEXTAREA = "#prompt-textarea, div.ProseMirror[contenteditable='true'], div[contenteditable='true'], textarea"
SEL_SEND_BUTTON = "button[data-testid='send-button'], button[aria-label*='Send']"
SEL_STOP_BUTTON = "button[aria-label*='Stop'], button[data-testid='stop-button']"
SEL_ASSISTANT_MSG = "[data-message-author-role='assistant']"


def _clean_text(text: str) -> str:
    return (text or "").replace("\xa0", " ").strip()


def _retry_after_hint(text: str) -> str:
    m = re.search(r"try again after\s+([0-9]{1,2}:[0-9]{2}\s*(?:am|pm)?)", text, re.I)
    return m.group(1).strip() if m else ""


async def page_text(page: Page) -> str:
    try:
        return _clean_text(await page.locator("body").inner_text(timeout=3000))
    except Exception:
        return ""


def _body_response_after_prompt(body: str, prompt_text: str) -> str:
    body = _clean_text(body)
    if not body or prompt_text not in body:
        return ""
    answer = body.split(prompt_text, 1)[1].strip()
    for marker in (
        "\nBy messaging ChatGPT",
        "\nChatGPT can make mistakes",
        "\nYou’re now using our basic model",
        "\nYou're now using our basic model",
        "\nTo access more intelligence",
        "\nWe use cookies",
        "\nVoice",
    ):
        idx = answer.find(marker)
        if idx >= 0:
            answer = answer[:idx].strip()
    # Drop login CTA fragments that often appear around guest answers.
    answer = re.sub(r"\nLog in\nSign up for free(?:\n|$)", "\n", answer).strip()
    return answer


async def extract_body_response(page: Page, prompt_text: str) -> str:
    return _body_response_after_prompt(await page_text(page), prompt_text)


async def detect_page_block(page: Page) -> Optional[str]:
    """ChatGPT guest/session walls that should stop the batch, not burn prompts."""
    try:
        if "auth.openai.com" in page.url:
            return "login_required"
    except Exception:
        pass
    text = await page_text(page)
    low = text.lower()
    if "out of messages" in low or "message limit" in low:
        hint = _retry_after_hint(text)
        return f"quota_limited: try again after {hint}" if hint else "quota_limited"
    if "limited number of messages" in low and ("log in" in low or "sign up" in low):
        return "quota_limited: limited guest messages"
    if "log in to start chatting" in low:
        return "login_required"
    return None


async def dismiss_overlays(page: Page) -> None:
    """Close cookie/login overlays that can steal focus from the composer."""
    for selector in (
        "text=Not now",
        "button[data-testid='close-button']",
        "text=Reject non-essential",
    ):
        try:
            loc = page.locator(selector)
            if await loc.count():
                await loc.first.click(timeout=1000)
                await asyncio.sleep(0.2)
        except Exception:
            pass


# ───── 응답 대기 ─────────────────────────────────────────────────────
async def wait_for_response_complete(
    page: Page, assistant_count_before: int, prompt_text: str, max_wait_s: int = 120
) -> Tuple[bool, Optional[str]]:
    """Wait until a new assistant message appears and stabilizes."""
    start = asyncio.get_event_loop().time()
    last_len = -1
    stable_since: Optional[float] = None
    saw_stop = False
    fallback_seen: Optional[float] = None
    min_chars = 100
    stable_required_s = 2.5

    while asyncio.get_event_loop().time() - start < max_wait_s:
        block = await detect_page_block(page)
        if block:
            return False, block

        stop = await page.query_selector(SEL_STOP_BUTTON)
        if stop:
            saw_stop = True

        msgs = await page.query_selector_all(SEL_ASSISTANT_MSG)
        if len(msgs) > assistant_count_before:
            try:
                text = _clean_text(await msgs[-1].inner_text())
            except Exception:
                text = ""
            if text and text.lower() == "retry":
                return False, "retry_response"
            text_low = text.lower()
            if text and len(text) >= min_chars and not text_low.startswith("searching for") and (saw_stop or not stop):
                now = asyncio.get_event_loop().time()
                if len(text) == last_len:
                    if stable_since is not None and now - stable_since >= stable_required_s and not stop:
                        return True, None
                else:
                    last_len = len(text)
                    stable_since = now

        fallback = await extract_body_response(page, prompt_text)
        if len(fallback) >= min_chars and not fallback.lower().startswith("searching for"):
            now = asyncio.get_event_loop().time()
            if fallback_seen is None:
                fallback_seen = now
            if len(fallback) == last_len:
                if stable_since is not None and now - stable_since >= stable_required_s and not stop:
                    return True, None
            else:
                last_len = len(fallback)
                stable_since = now
            if now - fallback_seen >= 6.0 and len(fallback) >= 250 and not stop:
                return True, None
        await asyncio.sleep(0.2)
    return False, "response_timeout"


async def extract_last_response(page: Page, prompt_text: str = "") -> Optional[str]:
    msgs = await page.query_selector_all(SEL_ASSISTANT_MSG)
    if msgs:
        try:
            return (await msgs[-1].inner_text()).strip()
        except Exception:
            pass
    if prompt_text:
        fallback = await extract_body_response(page, prompt_text)
        return fallback or None
    return None


async def choose_prompt_editor(page: Page):
    editors = await page.query_selector_all(SEL_PROMPT_TEXTAREA)
    visible = []
    for editor in editors:
        try:
            info = await editor.evaluate(
                """el => {
                    const r = el.getBoundingClientRect();
                    const s = getComputedStyle(el);
                    return {
                        tag: el.tagName,
                        id: el.id || "",
                        cls: (el.className || "").toString(),
                        contenteditable: el.getAttribute("contenteditable") || "",
                        visible: r.width > 20 && r.height > 10 && s.visibility !== "hidden" && s.display !== "none"
                    };
                }"""
            )
        except Exception:
            continue
        if info.get("visible"):
            visible.append((editor, info))
    candidates = visible or [(editor, {}) for editor in editors]
    if not candidates:
        return None
    for editor, info in candidates:
        if info.get("id") == "prompt-textarea" and info.get("tag") != "TEXTAREA":
            return editor
    for editor, info in candidates:
        if "ProseMirror" in info.get("cls", ""):
            return editor
    for editor, info in candidates:
        if info.get("contenteditable") == "true":
            return editor
    return candidates[-1][0]


async def fill_prompt_editor(editor, prompt_text: str) -> None:
    await editor.evaluate(
        """(el, text) => {
            el.focus();
            if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
                el.value = "";
                el.dispatchEvent(new Event("input", {bubbles: true}));
                el.value = text;
                el.dispatchEvent(new InputEvent("input", {bubbles: true, inputType: "insertText", data: text}));
                return;
            }
            el.textContent = "";
            document.execCommand("insertText", false, text);
            const current = (el.innerText || el.textContent || "").trim();
            if (current.length < text.length / 2) {
                el.textContent = text;
                el.dispatchEvent(new InputEvent("input", {bubbles: true, inputType: "insertText", data: text}));
            }
        }""",
        prompt_text,
    )


# ───── citation 수집 (응답 텍스트 완료 후 anchor/source 카드가 늦게 렌더되는 경우 대응) ─
_CITATION_JS = """
() => {
    const internalHost = (href) => {
        try {
            const u = new URL(href, location.href);
            const h = u.hostname.replace(/^www\\./, "");
            if (!/^https?:$/.test(u.protocol)) return true;
            if (/(^|\\.)chatgpt\\.com$/.test(h)) return true;
            if (/(^|\\.)openai\\.com$/.test(h)) return true;
            if (/(^|\\.)oaistatic\\.com$/.test(h)) return true;
            if (/(^|\\.)oaiusercontent\\.com$/.test(h)) return true;
            if (h === "w3.org" || h.endsWith(".w3.org")) return true;
            if ((h === "google.com" || h.endsWith(".google.com")) && u.pathname.startsWith("/s2/favicons")) return true;
            return false;
        } catch {
            return true;
        }
    };
    const describe = (a, scope) => {
        let host = "";
        try { host = new URL(a.href).hostname.replace(/^www\\./, ""); } catch {}
        const r = a.getBoundingClientRect();
        return {
            url: a.href,
            title: (a.innerText || a.textContent || a.getAttribute("aria-label") || a.title || host || "").trim().slice(0, 240),
            host,
            scope,
            visible: !!(r.width > 0 && r.height > 0)
        };
    };
    const addAnchors = (root, scope, out, seen) => {
        if (!root) return;
        root.querySelectorAll('a[href]').forEach(a => {
            const href = a.href || "";
            if (!href || internalHost(href)) return;
            if (seen.has(href)) return;
            seen.add(href);
            out.push(describe(a, scope));
        });
    };
    const msgs = document.querySelectorAll('[data-message-author-role="assistant"]');
    if (!msgs.length) return [];
    const last = msgs[msgs.length - 1];
    const seen = new Set();
    const out = [];

    // 1) 일반 inline citation: assistant markdown 내부 anchor.
    addAnchors(last, "last_assistant", out, seen);

    // 2) ChatGPT source 카드가 assistant wrapper 밖 가까운 위치에 렌더되는 경우.
    const wrappers = [
        last.closest("article"),
        last.closest('[data-testid^="conversation-turn"]'),
        last.parentElement,
        last.parentElement && last.parentElement.parentElement
    ];
    wrappers.forEach((root, idx) => addAnchors(root, `turn_wrapper_${idx}`, out, seen));

    // 3) 그래도 놓치는 경우를 줄이기 위해 마지막 assistant 근처 visible external anchors fallback.
    const lr = last.getBoundingClientRect();
    document.querySelectorAll('a[href]').forEach(a => {
        const href = a.href || "";
        if (!href || internalHost(href)) return;
        if (seen.has(href)) return;
        const r = a.getBoundingClientRect();
        const nearLast = r.width > 0 && r.height > 0 && r.y >= lr.top - 60 && r.y <= lr.bottom + 700;
        if (!nearLast) return;
        seen.add(href);
        out.push(describe(a, "near_last_assistant"));
    });
    return out;
}
"""


async def extract_last_citations(
    page: Page, wait_first_s: float, stable_after_s: float, poll_step_s: float = 0.3
) -> List[Dict]:
    try:
        first_seen = None
        result: List[Dict] = []
        start = asyncio.get_event_loop().time()
        while True:
            elapsed = asyncio.get_event_loop().time() - start
            now = (await page.evaluate(_CITATION_JS)) or []
            if now:
                if first_seen is None:
                    first_seen = asyncio.get_event_loop().time()
                result = now
                if asyncio.get_event_loop().time() - first_seen >= stable_after_s:
                    return result
            if first_seen is None and elapsed >= wait_first_s:
                return []
            await asyncio.sleep(poll_step_s)
    except Exception:
        return []


# ───── 단건 프롬프트 실행 ───────────────────────────────────────────
async def run_single_prompt(
    page: Page,
    prompt_text: str,
    cite_wait_s: float,
    cite_stable_s: float,
    response_timeout_s: int,
) -> Dict:
    out: Dict[str, Any] = {"response": None, "citations": [], "error": None, "blocking": False}
    try:
        await page.goto(CHATGPT_URL, wait_until="domcontentloaded", timeout=20000)
        await dismiss_overlays(page)
        block = await detect_page_block(page)
        if block:
            out["error"] = block
            out["blocking"] = True
            return out

        try:
            await page.wait_for_selector(SEL_PROMPT_TEXTAREA, timeout=20000)
        except PWTimeout:
            block = await detect_page_block(page)
            if block:
                out["error"] = block
                out["blocking"] = True
            else:
                body = (await page_text(page))[:240].replace("\n", " ")
                out["error"] = f"composer_missing: {page.url} body={body}"
            return out
        assistant_count_before = len(await page.query_selector_all(SEL_ASSISTANT_MSG))

        editor = await choose_prompt_editor(page)
        if not editor:
            out["error"] = "composer_missing"
            return out
        await fill_prompt_editor(editor, prompt_text)
        await asyncio.sleep(0.6)

        block = await detect_page_block(page)
        if block:
            out["error"] = block
            out["blocking"] = True
            return out

        send = page.locator(SEL_SEND_BUTTON).first
        send_ready = False
        for _ in range(20):
            try:
                if await send.count() and await send.is_enabled():
                    send_ready = True
                    break
            except Exception:
                pass
            await asyncio.sleep(0.25)

        if send_ready:
            await send.click(timeout=5000)
        else:
            block = await detect_page_block(page)
            if block:
                out["error"] = block
                out["blocking"] = True
            else:
                out["error"] = "composer_disabled"
            return out

        ok, wait_error = await wait_for_response_complete(
            page,
            assistant_count_before=assistant_count_before,
            prompt_text=prompt_text,
            max_wait_s=response_timeout_s,
        )
        if not ok:
            out["error"] = wait_error or "response_timeout"
            out["blocking"] = bool(wait_error and wait_error.startswith(("quota_limited", "login_required")))
            return out
        resp = await extract_last_response(page, prompt_text)
        resp_clean = (resp or "").strip()
        if (
            not resp_clean
            or resp_clean.lower() == "retry"
            or resp_clean.lower().startswith("searching for")
            or len(resp_clean) < 100
        ):
            block = await detect_page_block(page)
            if block:
                out["error"] = block
            elif resp_clean.lower().startswith("searching for") or len(resp_clean) < 100:
                out["error"] = "incomplete_response"
            else:
                out["error"] = "retry_response" if resp else "empty_response"
            out["blocking"] = bool(block and block.startswith(("quota_limited", "login_required")))
            return out
        out["response"] = resp
        out["citations"] = await extract_last_citations(page, cite_wait_s, cite_stable_s)
        return out
    except PWTimeout as e:
        out["error"] = f"timeout: {str(e)[:80]}"
        return out
    except Exception as e:
        out["error"] = f"{type(e).__name__}: {str(e)[:100]}"
        return out


# ───── 워커 ─────────────────────────────────────────────────────────
async def tab_worker(
    tab_id: int,
    page: Page,
    queue: "asyncio.Queue[Dict]",
    state: Dict[str, Any],
    args: argparse.Namespace,
    audit_start: str,
):
    """queue에서 prompt 꺼내 실행 → 결과를 state['records']에 append → 디스크 저장."""
    while True:
        if state.get("blocked_reason"):
            return
        try:
            row = queue.get_nowait()
        except asyncio.QueueEmpty:
            return

        # 페이지가 닫혔으면 회복
        try:
            if page.is_closed():
                raise RuntimeError("page closed")
        except Exception:
            try:
                page = await state["ctx"].new_page()
                print(f"  ↻ tab{tab_id} 페이지 재생성")
            except Exception as e:
                print(f"  ❌ tab{tab_id} 페이지 재생성 실패: {e}")
                queue.put_nowait(row)  # 다른 워커가 가져가게 반납
                return

        idx = state["done"] + 1
        total = state["total"]
        print(f"[tab{tab_id} · {idx}/{total}] {row['prompt_id']} ({row['category_code']})")

        result = await run_single_prompt(
            page,
            row["prompt_text"],
            args.cite_wait_s,
            args.cite_stable_s,
            args.response_timeout_s,
        )

        async with state["lock"]:
            state["done"] += 1
            if result["error"]:
                state["errors"] += 1
                print(f"  ❌ tab{tab_id} {row['prompt_id']} {result['error']}")
                if result.get("blocking"):
                    state["blocked_reason"] = result["error"]
                    state["blocked_prompt_id"] = row["prompt_id"]
                    print(f"\n⚠ 세션 차단 감지 — {result['error']} · {row['prompt_id']}부터 재개 필요")
                    return
                state["consec_errors"][tab_id] = state["consec_errors"].get(tab_id, 0) + 1
                if state["consec_errors"][tab_id] >= args.max_consec_errors:
                    print(
                        f"\n⚠ tab{tab_id} 연속 에러 {args.max_consec_errors}회 — 이 탭 종료"
                    )
                    return
            else:
                state["consec_errors"][tab_id] = 0
                resp = result["response"] or ""
                cit_n = len(result.get("citations") or [])
                print(
                    f"  ✓ tab{tab_id} {row['prompt_id']} {len(resp)}ch"
                    + (f", {cit_n} citations" if cit_n else "")
                )
                state["records"].append(
                    {
                        "prompt_id": row["prompt_id"],
                        "category_code": row["category_code"],
                        "category": row["category"],
                        "subcategory": row["subcategory"],
                        "target_competitor": row["target_competitor"],
                        "prompt_text": row["prompt_text"],
                        "run_number": args.run_number,
                        "response": resp,
                        "citations": result.get("citations") or [],
                        "citation_capture": {
                            "extractor_version": "dom_scope_v2",
                            "count": len(result.get("citations") or []),
                            "wait_first_s": args.cite_wait_s,
                            "stable_after_s": args.cite_stable_s,
                        },
                        "source": "chatgpt_web",
                        "tab_id": tab_id,
                        "timestamp": datetime.now().isoformat(),
                        "audit_start": audit_start,
                    }
                )
                state["since_save"] += 1
                if state["since_save"] >= args.save_every:
                    save_json(state["records"], state["out_file"])
                    state["since_save"] = 0

        # 탭당 다음 prompt 직전 작은 jitter
        await asyncio.sleep(random.uniform(args.min_delay, args.max_delay))


# ───── 파일 I/O ─────────────────────────────────────────────────────
def load_prompts(path: str) -> List[Dict]:
    rows = []
    with open(path, "r", encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            if r.get("prompt_id") and r.get("prompt_text"):
                rows.append(
                    {
                        "prompt_id": r["prompt_id"].strip(),
                        "category_code": (r.get("category_code") or "").strip(),
                        "category": r.get("category", "").strip(),
                        "subcategory": (r.get("subcategory") or r.get("sub_angle") or "").strip(),
                        "prompt_text": r["prompt_text"].strip(),
                        "target_competitor": (r.get("target_competitor") or "").strip(),
                    }
                )
    return rows


def load_existing(path: str) -> List[Dict]:
    if os.path.exists(path):
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    return []


def save_json(records: List[Dict], path: str) -> None:
    """원자적 저장 (Ctrl-C 안전): tmp → rename."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(records, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


# ───── 메인 ─────────────────────────────────────────────────────────
async def amain():
    parser = argparse.ArgumentParser(description="ChatGPT 웹 audit (4탭 병렬)")
    parser.add_argument("--brand", required=True)
    parser.add_argument("--max-calls", type=int, default=0, help="이번 실행 최대 호출 (0=무제한)")
    parser.add_argument("--tabs", type=int, default=4, help="동시 탭 수 (실측 sweet spot=4)")
    parser.add_argument("--cdp-port", type=int, default=9222)
    parser.add_argument("--run-number", type=int, default=1)
    parser.add_argument("--suffix", type=str, default="")
    parser.add_argument("--cite-wait-s", type=float, default=30.0)
    parser.add_argument("--cite-stable-s", type=float, default=4.0)
    parser.add_argument("--min-delay", type=float, default=0.1)
    parser.add_argument("--max-delay", type=float, default=0.3)
    parser.add_argument("--save-every", type=int, default=3, help="N건마다 디스크 저장")
    parser.add_argument("--response-timeout-s", type=int, default=120, help="응답 완료 대기 시간")
    parser.add_argument(
        "--max-consec-errors",
        type=int,
        default=5,
        help="한 탭에서 연속 에러 N회면 해당 탭 종료",
    )
    args = parser.parse_args()

    brand_dir = os.path.dirname(args.brand)
    suffix = f"_{args.suffix}" if args.suffix else ""
    prompts_file = os.path.join(brand_dir, f"prompts{suffix}.csv")
    out_file = os.path.join(brand_dir, "results", f"raw_responses_web{suffix}.json")

    if not os.path.exists(prompts_file):
        print(f"❌ {prompts_file} 없음")
        sys.exit(1)

    existing = load_existing(out_file)
    completed = {(r["prompt_id"], r.get("run_number", 1)) for r in existing}
    prompts = load_prompts(prompts_file)
    pending = [p for p in prompts if (p["prompt_id"], args.run_number) not in completed]
    if args.max_calls and args.max_calls > 0:
        pending = pending[: args.max_calls]

    print(f"기존 {len(existing)}건 → 이어서 실행 (run_number={args.run_number})")
    print(f"이번 실행 {len(pending)}건 · 탭 {args.tabs}개\n")
    if not pending:
        print("처리할 prompt 없음.")
        return

    queue: "asyncio.Queue[Dict]" = asyncio.Queue()
    for p in pending:
        queue.put_nowait(p)

    audit_start = datetime.now().isoformat()
    state: Dict[str, Any] = {
        "records": existing,
        "done": 0,
        "total": len(pending),
        "errors": 0,
        "consec_errors": {},
        "lock": asyncio.Lock(),
        "since_save": 0,
        "out_file": out_file,
        "ctx": None,
        "blocked_reason": None,
        "blocked_prompt_id": None,
    }

    t_wall_start = asyncio.get_event_loop().time()

    async with async_playwright() as p:
        try:
            browser = await p.chromium.connect_over_cdp(f"http://localhost:{args.cdp_port}")
        except Exception as e:
            print(f"❌ Chrome CDP 연결 실패 (port {args.cdp_port}): {e}")
            print(
                "\n사전 준비:\n"
                "  /Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome \\\n"
                f"    --remote-debugging-port={args.cdp_port} \\\n"
                "    --user-data-dir=$HOME/chrome_chatgpt_session"
            )
            sys.exit(1)

        ctx = browser.contexts[0] if browser.contexts else await browser.new_context()
        state["ctx"] = ctx
        pages = [await ctx.new_page() for _ in range(args.tabs)]

        try:
            await asyncio.gather(
                *[tab_worker(i, pages[i], queue, state, args, audit_start) for i in range(args.tabs)]
            )
        except KeyboardInterrupt:
            print("\n⏸  Ctrl-C 중단 — 여기까지 저장됨")
        finally:
            for pg in pages:
                try:
                    await pg.close()
                except Exception:
                    pass

    save_json(state["records"], out_file)
    wall = asyncio.get_event_loop().time() - t_wall_start
    n_new = state["done"] - state["errors"]
    per = wall / max(state["done"], 1)
    print(
        f"\n✓ 저장 → {out_file}  (총 {len(state['records'])}건, 이번 +{n_new}, "
        f"에러 {state['errors']})"
    )
    if state.get("blocked_reason"):
        print(
            f"  blocked → {state['blocked_reason']} "
            f"(next prompt: {state.get('blocked_prompt_id')})"
        )
    print(f"  wall {wall:.1f}s · {state['done']}건 · {per:.2f} s/건")

    # 메타데이터
    meta_file = os.path.join(brand_dir, "results", f"audit_metadata_web{suffix}.json")
    meta = {
        "brand_name": json.load(open(args.brand))["brand_name"],
        "audit_start": audit_start,
        "audit_end": datetime.now().isoformat(),
        "model": "chatgpt-web (parallel)",
        "tabs": args.tabs,
        "run_number": args.run_number,
        "this_run_calls": state["done"],
        "this_run_errors": state["errors"],
        "blocked_reason": state.get("blocked_reason"),
        "blocked_prompt_id": state.get("blocked_prompt_id"),
        "total_responses": len(state["records"]),
        "wall_seconds": round(wall, 1),
        "seconds_per_call": round(per, 2),
        "settings": {
            "cite_wait_s": args.cite_wait_s,
            "cite_stable_s": args.cite_stable_s,
            "min_delay": args.min_delay,
            "max_delay": args.max_delay,
            "response_timeout_s": args.response_timeout_s,
        },
    }
    with open(meta_file, "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    print(f"  meta → {meta_file}")


def main():
    asyncio.run(amain())


if __name__ == "__main__":
    main()
