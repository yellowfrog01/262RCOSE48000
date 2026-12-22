import os
import unittest
from pathlib import Path
from unittest import mock

from common.paths import REPO_ROOT, clinic_data_dir


class ClinicDataDirTest(unittest.TestCase):
    def test_default_is_repo_brands(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("CLINIC_DATA_DIR", None)
            self.assertEqual(clinic_data_dir(), REPO_ROOT / "brands")

    def test_env_overrides(self):
        with mock.patch.dict(os.environ, {"CLINIC_DATA_DIR": "/tmp/clinic-x"}):
            self.assertEqual(clinic_data_dir(), Path("/tmp/clinic-x").resolve())

    def test_consumers_use_env_at_import(self):
        import importlib
        import audit_pipeline.settings as settings
        import ops.tick as tick
        with mock.patch.dict(os.environ, {"CLINIC_DATA_DIR": "/tmp/clinic-y"}):
            settings = importlib.reload(settings)
            tick = importlib.reload(tick)
            expected = str(Path("/tmp/clinic-y").resolve())
            self.assertEqual(settings.BRANDS_DIR, expected)
            self.assertEqual(tick.BRANDS_DIR, expected)
        importlib.reload(settings)
        importlib.reload(tick)


if __name__ == "__main__":
    unittest.main()
