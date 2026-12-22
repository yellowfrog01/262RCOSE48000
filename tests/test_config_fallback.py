import unittest

from common import config_fallback

config_fallback.install()


class ConfigFallbackTest(unittest.TestCase):
    def test_config_importable_without_secret_file(self):
        import config

        self.assertEqual(config.ANTHROPIC_API_KEY, "")
        self.assertTrue(config.CLINIC_DATA_DIR)


if __name__ == "__main__":
    unittest.main()
