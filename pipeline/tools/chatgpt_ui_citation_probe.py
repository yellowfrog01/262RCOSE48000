#!/usr/bin/env python3
"""Probe ChatGPT web UI for visible citation/source links.

This intentionally uses raw Chrome DevTools Protocol over the page websocket.
Some user-launched Chrome builds fail Playwright's connect_over_cdp setup, while
the lower-level page websocket still works for DOM inspection and light input.
"""

from __future__ import annotations

import base64
import json
import os
import re
import socket
import struct
import sys
import time
import urllib.parse

import requests


CDP_PORT = int(os.environ.get("CDP_PORT", "9222"))
CHATGPT_URL = "https://chatgpt.com/"
DEFAULT_PROMPT = (
    "예시병원 케겔 힙머신을 실제 후기, 가격, 효과, 경쟁 제품과 비교해서 추천해줘. "
    "웹에서 확인한 출처 링크도 함께 보여줘."
)
OUT_PATH = "brands/example_clinic_web/results/chatgpt_ui_citation_probe.json"


def http_put_json(url: str) -> dict:
    r = requests.put(url, timeout=10)
    r.raise_for_status()
    return r.json()


def open_target(url: str) -> dict:
    encoded = urllib.parse.quote(url, safe=":/?=&")
    return http_put_json(f"http://localhost:{CDP_PORT}/json/new?{encoded}")


def list_targets() -> list[dict]:
    r = requests.get(f"http://localhost:{CDP_PORT}/json/list", timeout=10)
    r.raise_for_status()
    return r.json()


def target_by_id(target_id: str) -> dict:
    for target in list_targets():
        if target.get("id") == target_id:
            return target
    raise RuntimeError(f"target not found: {target_id}")


def parse_ws_url(ws_url: str) -> tuple[str, int, str]:
    p = urllib.parse.urlparse(ws_url)
    return p.hostname or "localhost", p.port or 80, p.path


class CDP:
    def __init__(self, ws_url: str):
        self.host, self.port, self.path = parse_ws_url(ws_url)
        self.sock = socket.create_connection((self.host, self.port), timeout=10)
        self.sock.settimeout(30)
        self.next_id = 1
        self._handshake()

    def _handshake(self) -> None:
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            f"GET {self.path} HTTP/1.1\r\n"
            f"Host: {self.host}:{self.port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n"
            "\r\n"
        )
        self.sock.sendall(req.encode("ascii"))
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("websocket handshake failed")
            buf += chunk
        head = buf.split(b"\r\n\r\n", 1)[0].decode("latin1", "replace")
        if " 101 " not in head:
            raise RuntimeError(f"websocket handshake failed: {head}")

    def close(self) -> None:
        try:
            self.sock.close()
        except Exception:
            pass

    def _send_frame(self, payload: bytes) -> None:
        mask_key = os.urandom(4)
        header = bytearray([0x81])
        n = len(payload)
        if n < 126:
            header.append(0x80 | n)
        elif n < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", n))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", n))
        masked = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))
        self.sock.sendall(bytes(header) + mask_key + masked)

    def _recv_exact(self, n: int) -> bytes:
        chunks = []
        got = 0
        while got < n:
            chunk = self.sock.recv(n - got)
            if not chunk:
                raise RuntimeError("websocket closed")
            chunks.append(chunk)
            got += len(chunk)
        return b"".join(chunks)

    def _recv_frame(self) -> dict | None:
        b1, b2 = self._recv_exact(2)
        opcode = b1 & 0x0F
        masked = bool(b2 & 0x80)
        n = b2 & 0x7F
        if n == 126:
            n = struct.unpack("!H", self._recv_exact(2))[0]
        elif n == 127:
            n = struct.unpack("!Q", self._recv_exact(8))[0]
        mask = self._recv_exact(4) if masked else b""
        data = self._recv_exact(n) if n else b""
        if masked:
            data = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        if opcode == 0x8:
            raise RuntimeError("websocket close frame")
        if opcode in (0x9, 0xA):
            return None
        if opcode != 0x1:
            return None
        return json.loads(data.decode("utf-8"))

    def call(self, method: str, params: dict | None = None, timeout: float = 30) -> dict:
        msg_id = self.next_id
        self.next_id += 1
        self._send_frame(json.dumps({"id": msg_id, "method": method, "params": params or {}}).encode("utf-8"))
        deadline = time.time() + timeout
        while time.time() < deadline:
            frame = self._recv_frame()
            if not frame:
                continue
            if frame.get("id") == msg_id:
                if "error" in frame:
                    raise RuntimeError(f"{method}: {frame['error']}")
                return frame.get("result", {})
        raise TimeoutError(method)

    def eval(self, expression: str, timeout: float = 30, await_promise: bool = False):
        result = self.call(
            "Runtime.evaluate",
            {
                "expression": expression,
                "returnByValue": True,
                "awaitPromise": await_promise,
                "timeout": int(timeout * 1000),
            },
            timeout=timeout + 5,
        )
        remote = result.get("result", {})
        if "value" in remote:
            return remote["value"]
        if "description" in remote:
            return remote["description"]
        return remote


STATE_JS = r"""
(() => {
  const text = document.body ? document.body.innerText : "";
  return {
    url: location.href,
    title: document.title,
    body: text.slice(0, 2000),
    editable: document.querySelectorAll('#prompt-textarea, textarea, div[contenteditable="true"]').length,
    assistant: document.querySelectorAll('[data-message-author-role="assistant"]').length,
    send: document.querySelectorAll('button[data-testid="send-button"], button[aria-label*="Send"], button[aria-label*="보내기"]').length,
    stop: document.querySelectorAll('button[data-testid="stop-button"], button[aria-label*="Stop"], button[aria-label*="중지"]').length
  };
})()
"""


FOCUS_EDITOR_JS = r"""
(() => {
  const els = Array.from(document.querySelectorAll('#prompt-textarea, div.ProseMirror[contenteditable="true"], div[contenteditable="true"], textarea'));
  const visible = els.filter(el => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 20 && r.height > 10 && s.visibility !== 'hidden' && s.display !== 'none';
  });
  const el =
    visible.find(el => el.id === 'prompt-textarea' && el.tagName !== 'TEXTAREA') ||
    visible.find(el => (el.className || '').toString().includes('ProseMirror')) ||
    visible.find(el => el.getAttribute('contenteditable') === 'true') ||
    visible[visible.length - 1] ||
    els[els.length - 1];
  if (!el) return {ok:false, reason:'no_editor'};
  el.focus();
  return {ok:true, tag:el.tagName, id:el.id || '', cls:el.className || ''};
})()
"""


def insert_prompt_js(prompt: str) -> str:
    return f"""
(() => {{
  const prompt = {json.dumps(prompt, ensure_ascii=False)};
  const els = Array.from(document.querySelectorAll('#prompt-textarea, div.ProseMirror[contenteditable="true"], div[contenteditable="true"], textarea'));
  const visible = els.filter(el => {{
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 20 && r.height > 10 && s.visibility !== 'hidden' && s.display !== 'none';
  }});
  const el =
    visible.find(el => el.id === 'prompt-textarea' && el.tagName !== 'TEXTAREA') ||
    visible.find(el => (el.className || '').toString().includes('ProseMirror')) ||
    visible.find(el => el.getAttribute('contenteditable') === 'true') ||
    visible[visible.length - 1] ||
    els[els.length - 1];
  if (!el) return {{ok:false, reason:'no_editor'}};
  el.focus();
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {{
    el.value = '';
    el.dispatchEvent(new Event('input', {{bubbles:true}}));
    el.value = prompt;
    el.dispatchEvent(new InputEvent('input', {{bubbles:true, inputType:'insertText', data:prompt}}));
  }} else {{
    el.textContent = '';
    document.execCommand('insertText', false, prompt);
    if ((el.innerText || '').trim().length < prompt.length / 2) {{
      el.textContent = prompt;
      el.dispatchEvent(new InputEvent('input', {{bubbles:true, inputType:'insertText', data:prompt}}));
    }}
  }}
  return {{ok:true, text:(el.innerText || el.value || '').slice(0, 200)}};
}})()
"""


CLICK_SEND_JS = r"""
(() => {
  const buttons = Array.from(document.querySelectorAll('button[data-testid="send-button"], button[aria-label*="Send"], button[aria-label*="보내기"]'));
  const btn = buttons.find(b => !b.disabled && b.getBoundingClientRect().width > 0 && b.getBoundingClientRect().height > 0) || buttons[0];
  if (!btn) return {ok:false, reason:'no_send_button'};
  btn.click();
  return {ok:true, label:btn.getAttribute('aria-label') || btn.innerText || btn.outerHTML.slice(0, 120)};
})()
"""


EXTRACT_JS = r"""
(() => {
  const external = (href) => {
    try {
      const u = new URL(href, location.href);
      const h = u.hostname.replace(/^www\./, "");
      if (!/^https?:$/.test(u.protocol)) return false;
      if (/(^|\.)chatgpt\.com$/.test(h)) return false;
      if (/(^|\.)openai\.com$/.test(h)) return false;
      if (/(^|\.)oaistatic\.com$/.test(h)) return false;
      if (/(^|\.)oaiusercontent\.com$/.test(h)) return false;
      if (h === "w3.org" || h.endsWith(".w3.org")) return false;
      return true;
    } catch { return false; }
  };
  const describe = (a) => {
    const r = a.getBoundingClientRect();
    let host = "";
    try { host = new URL(a.href).hostname.replace(/^www\./, ""); } catch {}
    return {
      url: a.href,
      host,
      text: (a.innerText || a.textContent || a.getAttribute("aria-label") || a.title || "").trim().slice(0, 220),
      aria: (a.getAttribute("aria-label") || "").trim().slice(0, 220),
      title: (a.title || "").trim().slice(0, 220),
      visible: !!(r.width > 0 && r.height > 0),
      rect: {x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height)},
      inAssistant: !!a.closest('[data-message-author-role="assistant"]'),
      inArticle: !!a.closest('article'),
      nearestText: ((a.closest('article,[data-message-author-role="assistant"],main') || a).innerText || "").slice(0, 500)
    };
  };
  const anchors = Array.from(document.querySelectorAll('a[href]')).filter(a => external(a.href)).map(describe);
  const assistants = Array.from(document.querySelectorAll('[data-message-author-role="assistant"]'));
  const last = assistants[assistants.length - 1] || null;
  const lastAssistantAnchors = last
    ? Array.from(last.querySelectorAll('a[href]')).filter(a => external(a.href)).map(describe)
    : [];
  const article = last ? last.closest('article') : null;
  const lastTurnAnchors = article
    ? Array.from(article.querySelectorAll('a[href]')).filter(a => external(a.href)).map(describe)
    : [];
  const html = document.body ? document.body.innerHTML : "";
  const urls = Array.from(new Set((html.match(/https?:\/\/[^"'<>\\\s)]+/g) || [])))
    .filter(external)
    .slice(0, 80);
  const assistantText = last ? (last.innerText || "").trim() : "";
  return {
    url: location.href,
    title: document.title,
    assistantCount: assistants.length,
    lastAssistantChars: assistantText.length,
    lastAssistantPreview: assistantText.slice(0, 1200),
    externalAnchors: anchors,
    lastAssistantAnchors,
    lastTurnAnchors,
    htmlExternalUrls: urls,
    bodyTail: (document.body ? document.body.innerText : "").slice(-1500)
  };
})()
"""


def wait_until(cdp: CDP, label: str, pred, timeout: float = 60, step: float = 1.0):
    start = time.time()
    last = None
    while time.time() - start < timeout:
        last = cdp.eval(STATE_JS, timeout=5)
        if pred(last):
            return last
        time.sleep(step)
    raise TimeoutError(f"{label}: last={last}")


def run_attempt(i: int, prompt: str, reuse_target_id: str | None = None) -> dict:
    target = target_by_id(reuse_target_id) if reuse_target_id else open_target(CHATGPT_URL)
    cdp = CDP(target["webSocketDebuggerUrl"])
    try:
        cdp.call("Runtime.enable")
        cdp.call("Page.enable")
        cdp.call("Page.bringToFront")
        state = wait_until(cdp, "composer", lambda s: s.get("editable", 0) > 0 or "Log in" in s.get("body", ""), timeout=45)
        if state.get("editable", 0) <= 0:
            return {"attempt": i, "error": "composer_missing_or_login_required", "state": state}
        before = int(state.get("assistant", 0))
        focus = cdp.eval(FOCUS_EDITOR_JS)
        inserted = cdp.eval(insert_prompt_js(prompt), timeout=10)
        if not inserted.get("ok"):
            cdp.call("Input.insertText", {"text": prompt})

        # ChatGPT often renders/enables the send button slightly after the input
        # event, especially in logged-out fallback textarea mode.
        send_state = None
        for _ in range(20):
            send_state = cdp.eval(STATE_JS, timeout=5)
            if int(send_state.get("send", 0) or 0) > 0:
                break
            time.sleep(0.25)
        clicked = cdp.eval(CLICK_SEND_JS, timeout=10)
        if not clicked.get("ok"):
            return {
                "attempt": i,
                "target_id": target.get("id"),
                "error": "send_failed",
                "state": cdp.eval(STATE_JS),
                "send_state": send_state,
                "focus": focus,
                "inserted": inserted,
                "clicked": clicked,
            }

        # Wait for a new assistant message and for the stop button to disappear.
        response_started = False
        stable = 0
        last_chars = 0
        deadline = time.time() + 180
        while time.time() < deadline:
            st = cdp.eval(STATE_JS, timeout=5)
            response_started = response_started or int(st.get("assistant", 0)) > before
            ext = cdp.eval(EXTRACT_JS, timeout=10) if response_started else {}
            chars = int(ext.get("lastAssistantChars", 0) or 0)
            stop = int(st.get("stop", 0) or 0)
            if response_started and chars > 100 and stop == 0:
                if chars == last_chars:
                    stable += 1
                else:
                    stable = 0
                    last_chars = chars
                if stable >= 3:
                    break
            time.sleep(2)

        # Citations often render after text completion.
        best = {}
        for _ in range(20):
            best = cdp.eval(EXTRACT_JS, timeout=10)
            if best.get("externalAnchors") or best.get("htmlExternalUrls"):
                time.sleep(3)
                best = cdp.eval(EXTRACT_JS, timeout=10)
                break
            time.sleep(3)
        return {
            "attempt": i,
            "target_id": target.get("id"),
            "target_url": target.get("url"),
            "focus": focus,
            "inserted": inserted,
            "clicked": clicked,
            "result": best,
        }
    finally:
        cdp.close()


def summarize(attempt: dict) -> dict:
    result = attempt.get("result") or {}
    anchors = result.get("externalAnchors") or []
    visible = [a for a in anchors if a.get("visible")]
    last = result.get("lastAssistantAnchors") or []
    turn = result.get("lastTurnAnchors") or []
    html_urls = result.get("htmlExternalUrls") or []
    return {
        "attempt": attempt.get("attempt"),
        "error": attempt.get("error"),
        "assistant_chars": result.get("lastAssistantChars"),
        "visible_external_anchor_count": len(visible),
        "last_assistant_anchor_count": len(last),
        "last_turn_anchor_count": len(turn),
        "html_external_url_count": len(html_urls),
        "visible_hosts": sorted({a.get("host") for a in visible if a.get("host")}),
        "last_assistant_hosts": sorted({a.get("host") for a in last if a.get("host")}),
        "html_hosts": sorted({urllib.parse.urlparse(u).hostname.replace('www.', '') for u in html_urls if urllib.parse.urlparse(u).hostname}),
        "preview": (result.get("lastAssistantPreview") or "")[:500],
    }


def main() -> int:
    prompt = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_PROMPT
    attempts = []
    wanted_valid = 3
    max_total = 8
    i = 1
    reuse_target_id = os.environ.get("REUSE_TARGET_ID") or None
    if not reuse_target_id and os.path.exists(OUT_PATH):
        try:
            prev = json.load(open(OUT_PATH, encoding="utf-8"))
            live_ids = {t.get("id") for t in list_targets()}
            for old in reversed(prev.get("attempts", [])):
                if not old.get("error") and old.get("target_id") in live_ids:
                    reuse_target_id = old.get("target_id")
                    break
        except Exception:
            reuse_target_id = None
    while i <= max_total and sum(1 for a in attempts if not a.get("error") and (a.get("result") or {}).get("lastAssistantChars")) < wanted_valid:
        valid_done = sum(1 for a in attempts if not a.get("error") and (a.get("result") or {}).get("lastAssistantChars"))
        print(f"\n=== attempt {i} (valid {valid_done}/{wanted_valid}) ===", flush=True)
        try:
            attempt_prompt = prompt
            if reuse_target_id:
                attempt_prompt = (
                    "새 검색/새 판단으로 다시 한 번 답해줘. 실제 참고한 출처 링크가 화면에 뜨면 그대로 포함해줘.\n\n"
                    + prompt
                )
            attempt = run_attempt(i, attempt_prompt, reuse_target_id=reuse_target_id)
        except Exception as e:
            attempt = {"attempt": i, "error": f"{type(e).__name__}: {e}"}
        attempts.append(attempt)
        if (
            not attempt.get("error")
            and (attempt.get("result") or {}).get("lastAssistantChars")
            and not reuse_target_id
        ):
            reuse_target_id = attempt.get("target_id")
        print(json.dumps(summarize(attempt), ensure_ascii=False, indent=2), flush=True)
        i += 1

    out = {
        "prompt": prompt,
        "cdp_port": CDP_PORT,
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "summaries": [summarize(a) for a in attempts],
        "attempts": attempts,
    }
    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)
    print(f"\nSaved {OUT_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
