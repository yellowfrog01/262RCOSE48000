#!/usr/bin/env python3
"""Rotate disposable Chrome guest sessions for chatgpt_web_audit_parallel.py.

This is a thin controller around the existing collector:
1. open a fresh incognito Chrome profile on a new CDP port
2. run the collector until it completes or the guest session hits a wall
3. close that Chrome process
4. continue on the next port if prompts remain

The collector remains the source of truth for records and resume behavior.
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Set


CHATGPT_URL = "https://chatgpt.com/"
DEFAULT_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"


def load_prompts(path: Path) -> List[Dict[str, str]]:
    with path.open("r", encoding="utf-8-sig") as f:
        return [r for r in csv.DictReader(f) if r.get("prompt_id") and r.get("prompt_text")]


def load_json(path: Path) -> List[Dict[str, Any]]:
    if not path.exists():
        return []
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def valid_done(out_file: Path, run_number: int) -> Set[str]:
    done: Set[str] = set()
    for r in load_json(out_file):
        if str(r.get("run_number")) != str(run_number):
            continue
        resp = (r.get("response") or "").strip()
        if resp and resp.lower() != "retry":
            done.add(r.get("prompt_id") or "")
    return done


def wait_cdp(port: int, timeout_s: float = 12.0) -> bool:
    deadline = time.time() + timeout_s
    url = f"http://localhost:{port}/json/version"
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.0) as res:
                return res.status == 200
        except Exception:
            time.sleep(0.3)
    return False


def latest_meta(results_dir: Path, suffix: str) -> Dict[str, Any]:
    meta_file = results_dir / f"audit_metadata_web{suffix}.json"
    if not meta_file.exists():
        return {}
    try:
        with meta_file.open("r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def launch_chrome(chrome_path: str, port: int, profile_root: Path) -> subprocess.Popen:
    profile = profile_root / f"chrome_chatgpt_incognito_{port}"
    profile.mkdir(parents=True, exist_ok=True)
    return subprocess.Popen(
        [
            chrome_path,
            f"--remote-debugging-port={port}",
            f"--user-data-dir={profile}",
            "--incognito",
            "--no-first-run",
            CHATGPT_URL,
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def stop_process(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=5)


def main() -> int:
    ap = argparse.ArgumentParser(description="Rotate ChatGPT web guest sessions")
    ap.add_argument("--brand", required=True)
    ap.add_argument("--run-number", type=int, required=True)
    ap.add_argument("--suffix", default="")
    ap.add_argument("--start-port", type=int, default=9230)
    ap.add_argument("--sessions", type=int, default=8)
    ap.add_argument("--tabs", type=int, default=2)
    ap.add_argument("--max-calls", type=int, default=0)
    ap.add_argument("--chrome-path", default=DEFAULT_CHROME)
    ap.add_argument("--profile-root", default="/private/tmp")
    ap.add_argument("--session-delay-s", type=float, default=2.0)
    ap.add_argument("--collector-timeout-s", type=int, default=900)
    ap.add_argument("--response-timeout-s", type=int, default=120)
    ap.add_argument("--cite-wait-s", type=float, default=30.0)
    ap.add_argument("--cite-stable-s", type=float, default=4.0)
    ap.add_argument("--min-delay", type=float, default=0.2)
    ap.add_argument("--max-delay", type=float, default=0.5)
    args = ap.parse_args()

    brand = Path(args.brand)
    brand_dir = brand.parent
    suffix = f"_{args.suffix}" if args.suffix else ""
    prompts_file = brand_dir / f"prompts{suffix}.csv"
    out_file = brand_dir / "results" / f"raw_responses_web{suffix}.json"
    results_dir = brand_dir / "results"

    prompts = load_prompts(prompts_file)
    total = len(prompts)
    if not total:
        print(f"No prompts found: {prompts_file}")
        return 1

    script = Path(__file__).with_name("chatgpt_web_audit_parallel.py")
    profile_root = Path(args.profile_root)

    for session_idx in range(args.sessions):
        done_before = valid_done(out_file, args.run_number)
        missing_before = total - len(done_before)
        if missing_before <= 0:
            print(f"Done: run_number={args.run_number} has {len(done_before)}/{total}")
            return 0

        port = args.start_port + session_idx
        print(
            f"\n=== session {session_idx + 1}/{args.sessions} "
            f"port={port} missing={missing_before}/{total} ==="
        )

        chrome = launch_chrome(args.chrome_path, port, profile_root)
        try:
            if not wait_cdp(port):
                print(f"CDP did not become ready on port {port}")
                continue

            cmd = [
                sys.executable,
                "-u",
                str(script),
                "--brand",
                str(brand),
                "--tabs",
                str(args.tabs),
                "--max-calls",
                str(args.max_calls or total),
                "--run-number",
                str(args.run_number),
                "--cdp-port",
                str(port),
                "--cite-wait-s",
                str(args.cite_wait_s),
                "--cite-stable-s",
                str(args.cite_stable_s),
                "--min-delay",
                str(args.min_delay),
                "--max-delay",
                str(args.max_delay),
                "--save-every",
                "1",
                "--max-consec-errors",
                "3",
                "--response-timeout-s",
                str(args.response_timeout_s),
            ]
            if args.suffix:
                cmd.extend(["--suffix", args.suffix])

            try:
                env = os.environ.copy()
                env["PYTHONUNBUFFERED"] = "1"
                subprocess.run(cmd, timeout=args.collector_timeout_s, check=False, env=env)
            except subprocess.TimeoutExpired:
                print(f"collector timeout after {args.collector_timeout_s}s")
        finally:
            stop_process(chrome)

        done_after = valid_done(out_file, args.run_number)
        gained = len(done_after) - len(done_before)
        meta = latest_meta(results_dir, suffix)
        block = meta.get("blocked_reason")
        next_prompt = meta.get("blocked_prompt_id")
        print(
            f"session result: +{gained}, "
            f"done={len(done_after)}/{total}, block={block}, next={next_prompt}"
        )

        if len(done_after) >= total:
            return 0
        if gained <= 0 and block:
            print("No progress in blocked session; trying next fresh port.")
        elif gained <= 0:
            print("No progress and no explicit block; trying next fresh port.")
        time.sleep(args.session_delay_s)

    done = valid_done(out_file, args.run_number)
    print(f"\nStopped: run_number={args.run_number} has {len(done)}/{total}")
    return 0 if len(done) >= total else 2


if __name__ == "__main__":
    raise SystemExit(main())
