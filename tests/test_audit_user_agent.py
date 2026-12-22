"""수집기 User-Agent: 환경변수로 바꿀 수 있고, 기본값에 옛 제품 이름이 없다. robots 규칙은 실제 UA 의 이름으로 고른다."""
import os
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROBE = "from tech_audit import fetch, sampling; print(fetch.DEFAULT_UA); print(sampling.ROBOTS_SAMPLING_AGENT)"


def probe(**env):
    clean = {k: v for k, v in os.environ.items() if k != "AUDIT_USER_AGENT"}
    result = subprocess.run([sys.executable, "-c", PROBE], cwd=ROOT, env={**clean, "PYTHONPATH": ".", **env},
                            capture_output=True, text=True, check=True)
    return result.stdout.strip().splitlines()[-2:]


class UserAgentTests(unittest.TestCase):
    def test_default_is_neutral(self):
        ua, agent = probe()
        self.assertNotIn("aieo", ua.lower())
        self.assertNotIn("example", ua.lower())
        self.assertEqual(agent, "SiteAudit")

    def test_env_overrides_and_robots_follow(self):
        self.assertEqual(probe(AUDIT_USER_AGENT="FooBot/2.0 (+https://foo.test)"), ["FooBot/2.0 (+https://foo.test)", "FooBot"])
        self.assertEqual(probe(AUDIT_USER_AGENT="Mozilla/5.0 (compatible; BarBot/1.1)"), ["Mozilla/5.0 (compatible; BarBot/1.1)", "BarBot"])

    def test_sample_config_has_no_old_name(self):
        sample = (ROOT / "pipeline" / "config.sample.py").read_text(encoding="utf-8")
        self.assertNotIn("aieo.example", sample)
        self.assertIn('os.environ.get("AUDIT_USER_AGENT"', sample)
