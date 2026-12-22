"""
ChatGPT 웹 audit — 본인 실제 Chrome 세션에 attach해서 ChatGPT.com에 질문 실행.

목적: API audit (gpt-5.x via OpenAI API) 결과와 ChatGPT 웹 응답을 비교 검증.

⚠ 주의 — 반드시 읽기:
1. ChatGPT 웹 자동화는 OpenAI Terms of Use "automated access" 조항 위반.
   계정 정지·결제수단 제한·관련 OpenAI 서비스 동시 차단 위험.
2. 본인 책임으로 진행. 본 코드는 일반 자동화 도구지 우회/stealth 도구 아님.
3. 운영 안정성 보장 안 됨. ChatGPT DOM·flow는 자주 바뀜.
4. 권장 사용: 1회성 비교 연구 (10~20건). 대량·반복 audit엔 부적합.

═══════════════════════════════════════════════════════════════════
사전 준비 — Chrome을 디버그 포트로 띄우고 ChatGPT 로그인까지 미리 해놓기
═══════════════════════════════════════════════════════════════════

macOS — 별도 프로필로 띄워서 평소 Chrome과 분리:

  /Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome \\
    --remote-debugging-port=9222 \\
    --user-data-dir=$HOME/chrome_chatgpt_session \\
    https://chatgpt.com/

그 Chrome 창에서 ChatGPT 로그인. 그 다음 이 스크립트 실행.

═══════════════════════════════════════════════════════════════════
실행
═══════════════════════════════════════════════════════════════════

  python pipeline/tools/chatgpt_web_audit.py \\
    --brand brands/example_clinic/brand_config.json \\
    --max-calls 10

출력: brands/<slug>/results/raw_responses_web.json
  (API audit의 raw_responses.json과 동일 schema → 04_parse_responses.py 그대로 사용 가능.
   단 source 필드로 구분: "chatgpt_web" vs "openai_api")
"""
import argparse
import csv
import json
import os
import random
import sys
import time
from datetime import datetime
from typing import Dict, List, Optional

from playwright.sync_api import sync_playwright, Page, TimeoutError as PWTimeout


# ─── ChatGPT UI selectors (자주 깨질 수 있음 — 깨지면 여기 업데이트) ─────
CHATGPT_URL = "https://chatgpt.com/"
SEL_PROMPT_TEXTAREA = "#prompt-textarea, div.ProseMirror[contenteditable='true'], div[contenteditable='true'], textarea"
SEL_SEND_BUTTON = "button[data-testid='send-button'], button[aria-label*='Send']"
SEL_STOP_BUTTON = "button[aria-label*='Stop'], button[data-testid='stop-button']"
SEL_ASSISTANT_MSG = "[data-message-author-role='assistant']"


# ─── 사람 timing 시뮬레이션 ───────────────────────────────────────────
def human_typing(page: Page, text: str, base_ms: int = 80, jitter: int = 60):
    """FAST MODE: clipboard-style insert (IME 우회, 즉시 입력)."""
    page.keyboard.insert_text(text)


def human_pause(min_s: float, max_s: float):
    time.sleep(min(0.1, min_s))


# ─── 응답 대기 ────────────────────────────────────────────────────────
def wait_for_response_complete(page: Page, max_wait_s: int = 120) -> bool:
    """Stop 버튼이 사라지면 응답 완료. timeout이면 False."""
    start = time.time()
    # 먼저 Stop 버튼이 떴는지 대기 (응답 시작 신호)
    try:
        page.wait_for_selector(SEL_STOP_BUTTON, timeout=15000)
    except PWTimeout:
        # Stop 버튼 못 잡으면 그냥 대기로 진행
        pass

    while time.time() - start < max_wait_s:
        stop = page.query_selector(SEL_STOP_BUTTON)
        if not stop:
            time.sleep(0.3)  # 토큰 안정화 (단축)
            return True
        time.sleep(0.2)
    return False


def extract_last_response(page: Page) -> Optional[str]:
    """마지막 assistant 메시지 텍스트 추출."""
    msgs = page.query_selector_all(SEL_ASSISTANT_MSG)
    if not msgs:
        return None
    last = msgs[-1]
    try:
        return last.inner_text().strip()
    except Exception:
        return None


def choose_prompt_editor(page: Page):
    editors = page.query_selector_all(SEL_PROMPT_TEXTAREA)
    visible = []
    for editor in editors:
        try:
            info = editor.evaluate(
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


def fill_prompt_editor(editor, prompt_text: str) -> None:
    editor.evaluate(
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


def _citations_now(page: Page) -> list:
    return page.evaluate(
        """() => {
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
            const msgs = document.querySelectorAll('[data-message-author-role=\"assistant\"]');
            if (!msgs.length) return [];
            const last = msgs[msgs.length - 1];
            const seen = new Set();
            const out = [];
            addAnchors(last, "last_assistant", out, seen);
            const wrappers = [
                last.closest("article"),
                last.closest('[data-testid^="conversation-turn"]'),
                last.parentElement,
                last.parentElement && last.parentElement.parentElement
            ];
            wrappers.forEach((root, idx) => addAnchors(root, `turn_wrapper_${idx}`, out, seen));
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
        }"""
    ) or []


def extract_last_citations(page: Page,
                            wait_first_s: float = 60.0,
                            stable_after_s: float = 6.0,
                            poll_step_s: float = 0.5) -> list:
    """마지막 assistant 메시지의 외부 인용 anchor 수집.

    Citation은 응답 텍스트 완성 후 별도 fetch로 8~20초 늦게 렌더되는 경우가 있음.
    전략:
    1) wait_first_s 동안 첫 anchor 등장 polling
    2) 첫 anchor 보이면 stable_after_s 동안 추가 anchor 더 등장하는지 대기
    3) 끝까지 0개면 [] 반환 (이 prompt는 검색이 안 켜진 경우)
    """
    try:
        first_seen_at = None
        result: list = []
        start = time.time()
        while True:
            elapsed = time.time() - start
            now = _citations_now(page)
            if now:
                if first_seen_at is None:
                    first_seen_at = time.time()
                result = now
                if time.time() - first_seen_at >= stable_after_s:
                    return result   # 첫 등장 + stable_after_s 후 안정으로 보고 종료
            if first_seen_at is None and elapsed >= wait_first_s:
                return []           # 끝까지 0개 → 이 prompt는 검색 미활성
            time.sleep(poll_step_s)
    except Exception:
        return []


# ─── 단건 프롬프트 실행 ───────────────────────────────────────────────
def run_single_prompt(page: Page, prompt_text: str, cite_wait_s: float = 60.0, cite_stable_s: float = 6.0) -> Dict:
    """새 채팅 열고 질문 → 응답 + 인용 캡처."""
    out = {"response": None, "citations": [], "error": None}
    try:
        page.goto(CHATGPT_URL, wait_until="domcontentloaded", timeout=20000)
        page.wait_for_selector(SEL_PROMPT_TEXTAREA, timeout=15000)

        # 타이핑 영역 클릭 (focus)
        editor = choose_prompt_editor(page)
        if not editor:
            out["error"] = "composer_missing"
            return out
        fill_prompt_editor(editor, prompt_text)
        human_pause(0.3, 0.8)
        human_pause(0.4, 1.2)  # 사람이 다시 한 번 읽는 듯
        page.keyboard.press("Enter")

        ok = wait_for_response_complete(page, max_wait_s=120)
        if not ok:
            out["error"] = "response_timeout"
            return out

        resp = extract_last_response(page)
        if not resp:
            out["error"] = "empty_response"
            return out
        out["response"] = resp
        # 인용 URL 즉시 polling (추가 sleep 제거)
        out["citations"] = extract_last_citations(page, wait_first_s=cite_wait_s, stable_after_s=cite_stable_s)
        return out
    except PWTimeout as e:
        out["error"] = f"timeout: {str(e)[:80]}"
        return out
    except Exception as e:
        out["error"] = f"{type(e).__name__}: {str(e)[:100]}"
        return out


# ─── 메인 ────────────────────────────────────────────────────────────
def load_prompts(path: str) -> List[Dict]:
    rows = []
    with open(path, "r", encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            if r.get("prompt_id") and r.get("prompt_text"):
                rows.append({
                    "prompt_id": r["prompt_id"].strip(),
                    "category_code": (r.get("category_code") or "").strip(),
                    "category": r.get("category", "").strip(),
                    "subcategory": (r.get("subcategory") or r.get("sub_angle") or "").strip(),
                    "prompt_text": r["prompt_text"].strip(),
                    "target_competitor": (r.get("target_competitor") or "").strip(),
                })
    return rows


def load_existing(path: str) -> List[Dict]:
    if os.path.exists(path):
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    return []


def save(path: str, records: List[Dict]):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(records, f, ensure_ascii=False, indent=2)


def main():
    parser = argparse.ArgumentParser(description="ChatGPT 웹 audit (실제 Chrome attach)")
    parser.add_argument("--brand", required=True, help="brand_config.json 경로")
    parser.add_argument("--max-calls", type=int, default=10, help="이번 실행 최대 호출 수")
    parser.add_argument("--cdp-port", type=int, default=9222, help="Chrome 디버그 포트")
    parser.add_argument("--min-delay", type=float, default=8.0, help="질문 사이 최소 대기 (초)")
    parser.add_argument("--max-delay", type=float, default=35.0, help="질문 사이 최대 대기 (초)")
    parser.add_argument("--long-break-prob", type=float, default=0.10, help="긴 휴식(60~180초) 확률")
    parser.add_argument("--suffix", type=str, default="", help="입출력 파일에 suffix (예: 'direct' → prompts_direct.csv / raw_responses_web_direct.json)")
    parser.add_argument("--cite-wait-s", type=float, default=60.0, help="첫 인용 anchor 등장 대기 (sec). fast 모드는 3~5 권장")
    parser.add_argument("--cite-stable-s", type=float, default=6.0, help="인용 첫 등장 후 안정 대기 (sec)")
    parser.add_argument("--run-number", type=int, default=1, help="이번 호출의 run_number (n>=2 추가 round 돌릴 때)")
    args = parser.parse_args()

    brand_dir = os.path.dirname(args.brand)
    suffix = f"_{args.suffix}" if args.suffix else ""
    prompts_file = os.path.join(brand_dir, f"prompts{suffix}.csv")
    out_file = os.path.join(brand_dir, "results", f"raw_responses_web{suffix}.json")

    if not os.path.exists(prompts_file):
        print(f"❌ {prompts_file} 없음"); sys.exit(1)

    existing = load_existing(out_file)
    completed = {(r["prompt_id"], r.get("run_number", 1)) for r in existing}
    print(f"기존 {len(existing)}건 — 이어서 실행 (이번 run_number={args.run_number})")

    prompts = load_prompts(prompts_file)
    pending = [p for p in prompts if (p["prompt_id"], args.run_number) not in completed]
    pending = pending[: args.max_calls]
    print(f"이번 실행 {len(pending)}건 (max={args.max_calls})\n")

    audit_start = datetime.now().isoformat()
    errors = 0

    with sync_playwright() as p:
        try:
            browser = p.chromium.connect_over_cdp(f"http://localhost:{args.cdp_port}")
        except Exception as e:
            print(f"❌ Chrome CDP 연결 실패 (port {args.cdp_port}): {e}")
            print("\n사전 준비:")
            print("  /Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome \\")
            print(f"    --remote-debugging-port={args.cdp_port} \\")
            print("    --user-data-dir=$HOME/chrome_chatgpt_session")
            sys.exit(1)

        ctx = browser.contexts[0] if browser.contexts else browser.new_context()
        page = ctx.new_page()

        try:
            for i, row in enumerate(pending, 1):
                # 페이지가 닫혔으면 회복
                try:
                    if page.is_closed():
                        raise RuntimeError("page closed")
                except Exception:
                    print("  ↻ page closed — 새 페이지 생성")
                    try:
                        page = ctx.new_page()
                    except Exception as e:
                        print(f"  ❌ 페이지 재생성 실패: {e}")
                        break

                print(f"[{i}/{len(pending)}] {row['prompt_id']} ({row['category_code']})")
                print(f"  Q: {row['prompt_text'][:80]}")
                result = run_single_prompt(page, row["prompt_text"], cite_wait_s=args.cite_wait_s, cite_stable_s=args.cite_stable_s)

                if result["error"]:
                    print(f"  ❌ {result['error']}")
                    # TargetClosedError면 즉시 페이지 재생성 시도
                    if "TargetClosed" in result["error"] or "closed" in result["error"].lower():
                        try:
                            page = ctx.new_page()
                            print("  ↻ 페이지 재생성 완료 — 계속 진행")
                            errors = 0
                            continue
                        except Exception as e:
                            print(f"  ❌ 페이지 재생성 실패: {e}")
                    errors += 1
                    if errors >= 5:
                        print("\n⚠ 연속 에러 5회 — 중단 (selector 깨졌거나 challenge 발생 가능)")
                        break
                    continue

                resp = result["response"]
                citations = result.get("citations") or []
                print(f"  A: {resp[:80]}…  ({len(resp)} chars, {len(citations)} citations)")
                errors = 0  # 성공 시 리셋

                existing.append({
                    "prompt_id": row["prompt_id"],
                    "category_code": row["category_code"],
                    "category": row["category"],
                    "subcategory": row["subcategory"],
                    "target_competitor": row["target_competitor"],
                    "prompt_text": row["prompt_text"],
                    "run_number": args.run_number,
                    "response": resp,
                    "citations": citations,
                    "source": "chatgpt_web",
                    "timestamp": datetime.now().isoformat(),
                    "audit_start": audit_start,
                })
                save(out_file, existing)

                # 다음 질문까지 사람 timing
                delay = random.uniform(args.min_delay, args.max_delay)
                # 가끔 길게 휴식 (사람이 자리 떴다 돌아오는 듯)
                if random.random() < args.long_break_prob:
                    delay = random.uniform(60, 180)
                    print(f"  💤 긴 휴식 {delay:.0f}s")
                else:
                    print(f"  · {delay:.1f}s 후 다음")
                time.sleep(delay)

        except KeyboardInterrupt:
            print("\n⏸  Ctrl-C 중단 — 여기까지 저장됨")
        finally:
            try:
                page.close()
            except Exception:
                pass

    print(f"\n✓ 저장 → {out_file}  (총 {len(existing)}건)")


if __name__ == "__main__":
    main()
