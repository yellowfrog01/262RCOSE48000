"""03 재개: 누적 예산 상한(C18)과 엔진을 줄인 재개(C15·성공 엔진만 발행)를 진짜 03 본체로 확인한다.

엔진 어댑터만 대역이다. 네트워크·키 불필요.
"""
from __future__ import annotations

from common import config_fallback  # noqa: E402

config_fallback.install()

import contextlib
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))

_spec = importlib.util.spec_from_file_location("pipeline_03_resume_engines", ROOT / "pipeline" / "03_run_audit.py")
runner = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = runner
_spec.loader.exec_module(runner)

HEADER = (
    "prompt_id,category_code,category,subcategory,prompt_text,target_competitor,"
    "intent_id,intent_source,source_volume,is_longtail,lang\n"
)


def _answer(engine):
    def adapter(client, model, prompt_text, timeout_s, **_):
        return {
            "content": "답변", "citations": [], "fanout_queries": [], "search_calls": 1, "model_returned": model,
            "usage": {"prompt_tokens": 800, "completion_tokens": 400, "total_tokens": 1200,
                      "cached_tokens": 0, "reasoning_tokens": 0},
            **runner._execution_contract(engine, model),
            **runner._adapter_observation_fields(
                fanout="not_triggered", retrieval="provider_hidden", citation="observed", sources=[]),
        }
    return adapter


def _out_of_credits(*_args, **_kwargs):
    raise runner.SearchApiHTTPError(429, "You have run out of credits")


class ResumeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.brand_dir = Path(tmp.name) / "c_resume01"
        self.brand_dir.mkdir()
        (self.brand_dir / "brand_config.json").write_text(json.dumps({
            "brand_name": "예시의원", "brand_slug": "c_resume01", "audit_settings": {"repeat_count": 1},
        }), encoding="utf-8")
        rows = "".join(f"N{i},NEUTRAL,neutral,trust,질문 {i},,INT-{i},KEYWORD,10,F,ko\n" for i in range(4))
        (self.brand_dir / "prompts.csv").write_text(HEADER + rows, encoding="utf-8")
        self.calls = []

    def _run(self, engines, extra, adapters):
        def counted(engine, fn):
            def wrapper(*args, **kwargs):
                self.calls.append(engine)
                return fn(*args, **kwargs)
            return wrapper

        argv = ["03", "--brand", str(self.brand_dir / "brand_config.json"), "--engines", engines,
                "--secondary-sample", "0", *extra]
        out = io.StringIO()
        with mock.patch.object(sys, "argv", argv), \
                mock.patch.dict(runner.ADAPTERS, {e: counted(e, fn) for e, fn in adapters.items()}), \
                mock.patch.object(runner, "engine_availability", lambda e: (e in adapters, "")), \
                mock.patch.object(runner, "make_client", lambda e: None), \
                mock.patch.object(runner.time, "sleep"), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = runner.main()
        return code, out.getvalue()

    def _run_id(self):
        return (self.brand_dir / "results" / "latest_run.txt").read_text(encoding="utf-8").strip()

    def _manifest(self, run_id):
        return json.loads((self.brand_dir / "results" / "runs" / run_id / "manifest.json").read_text(encoding="utf-8"))

    def test_resume_with_budget_below_spent_and_nothing_left_stays_usable(self):
        code, _ = self._run("openai", ["--budget-usd", "5"], {"openai": _answer("openai")})
        self.assertEqual(code, 0)
        run_id = self._run_id()
        before = len(self.calls)
        code, out = self._run("openai", ["--budget-usd", "0.0001", "--resume", run_id], {"openai": _answer("openai")})
        self.assertEqual(code, 0, out[-500:])
        self.assertEqual(len(self.calls), before, "성공분은 다시 부르지 않는다")
        self.assertEqual(self._manifest(run_id)["status"], "complete")
        self.assertIn("누적 상한", out)

    def test_failed_engine_dropped_on_resume_publishes_successful_engines_without_new_calls(self):
        adapters = {"openai": _answer("openai"), "searchapi": _out_of_credits}
        code, _ = self._run("openai,searchapi", ["--budget-usd", "5"], adapters)
        self.assertNotEqual(code, 0)
        run_id = self._run_id()
        failed = self._manifest(run_id)
        self.assertEqual(failed["status"], "unusable")
        self.assertTrue(failed["coverage"]["openai"]["usable"])
        self.assertFalse(failed["coverage"]["searchapi"]["usable"])
        self.assertIn("credit_exhausted", failed["engines"]["searchapi"]["circuit_break_reason"])
        self.assertLessEqual(self.calls.count("searchapi"), 2, "크레딧 429 는 바로 끊는다(동시 실행분만 더)")

        before = len(self.calls)
        code, out = self._run("openai", ["--budget-usd", "5", "--resume", run_id], adapters)
        self.assertEqual(code, 0, out[-500:])
        self.assertEqual(len(self.calls), before, "엔진을 줄인 재개는 새 호출이 없다")
        manifest = self._manifest(run_id)
        self.assertEqual(manifest["status"], "complete")
        self.assertEqual(sorted(manifest["engines"]), ["openai"])


if __name__ == "__main__":
    unittest.main()
