"""기존 프로젝트(cheotdap)와 분리됐는지 확인한다: 식별자 잔재·제외 폴더·비밀 파일."""
import re
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SKIP_DIRS = {".git", ".venv", "node_modules", ".next", "__pycache__", "superpowers"}
SKIP_FILES = {"test_repo_isolation.py", "package-lock.json"}
OLD_IDS = ["old-project-ref", "com.cheotdap", "dashboard.cheotdap.com"]


def tracked_files():
    """git 이 추적하는 파일. 운영 맥의 ops/.env·pipeline/config.py 는 ignore 라 여기에 없다."""
    out = subprocess.run(["git", "ls-files"], cwd=ROOT, capture_output=True, text=True, check=True).stdout
    return out.splitlines()


def grep_repo(needles):
    hits = []
    for path in ROOT.rglob("*"):
        if not path.is_file() or path.name in SKIP_FILES:
            continue
        rel = path.relative_to(ROOT)
        if any(part in SKIP_DIRS for part in rel.parts):
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
        for needle in needles:
            if needle in text:
                hits.append(f"{rel}: {needle}")
    return hits


CUSTOMER_SLUGS = ["customer_slug_placeholder"]


class RepoIsolationTest(unittest.TestCase):
    def test_no_old_project_identifiers(self):
        self.assertEqual(grep_repo(OLD_IDS), [])

    def test_no_customer_slugs_in_tracked_files(self):
        import subprocess

        files = subprocess.run(
            ["git", "ls-files", "-z"], cwd=ROOT, capture_output=True, check=True
        ).stdout.decode().split("\0")
        hits = []
        for rel in filter(None, files):
            if rel.startswith("docs/superpowers/") or rel.endswith("test_repo_isolation.py") or rel.endswith("package-lock.json"):
                continue
            path = ROOT / rel
            if not path.is_file():
                continue
            try:
                text = path.read_text(encoding="utf-8").lower()
            except (UnicodeDecodeError, OSError):
                continue
            hits += [f"{rel}: {slug}" for slug in CUSTOMER_SLUGS if slug in text]
        self.assertEqual(hits, [])

    def test_no_old_launchd_labels(self):
        self.assertEqual(grep_repo(["com.firstanswer", "com.aieo"]), [])
        names = [p.name for p in (ROOT / "ops" / "launchd").glob("*.plist")]
        self.assertTrue(names)
        for name in names:
            self.assertTrue(name.startswith("com.clinicauto."), name)

    def test_excluded_dirs_absent(self):
        for name in ["brands/example_tax", "outreach", "agents", "apps", "kakao", "research", "src/research"]:
            self.assertFalse((ROOT / name).exists(), name)

    def test_no_secret_files(self):
        tracked = set(tracked_files())
        for rel in ["pipeline/config.py", "dashboard/.env.local", "ops/.env", ".env.supabase", "outreach/smtp_config.json"]:
            self.assertNotIn(rel, tracked)

    def test_no_key_literals_in_tracked_sources(self):
        pat = re.compile(r"sk-ant-[A-Za-z0-9_-]{10,}|sk-proj-[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}")
        hits = []
        for rel in tracked_files():
            path = ROOT / rel
            if not path.is_file() or path.name in SKIP_FILES:
                continue
            try:
                if pat.search(path.read_text(encoding="utf-8")):
                    hits.append(rel)
            except (UnicodeDecodeError, OSError):
                pass
        self.assertEqual(hits, [])


if __name__ == "__main__":
    unittest.main()
