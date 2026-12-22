import unittest
from types import SimpleNamespace
from unittest import mock

from ops import tick


class FakeDb:
    def select(self, *a, **k):
        return []


class DigestLinkTest(unittest.TestCase):
    def _digest(self, url):
        world = SimpleNamespace(views=[])
        with mock.patch.object(tick, "DASHBOARD_URL", url), \
                mock.patch.object(tick, "kakao_health", return_value=[]):
            return tick.build_digest(world, FakeDb())

    def test_empty_url_has_no_broken_link(self):
        text = self._digest("")
        self.assertNotIn("상태판:", text)
        self.assertNotIn("(/", text)

    def test_url_adds_board_link(self):
        self.assertIn("상태판: https://dash.example/clinic", self._digest("https://dash.example/clinic/"))

    def test_with_link_helper(self):
        with mock.patch.object(tick, "DASHBOARD_URL", ""):
            self.assertEqual(tick._with_link("완료", "abc"), "완료")
        with mock.patch.object(tick, "DASHBOARD_URL", "https://d.example"):
            self.assertEqual(tick._with_link("완료", "abc"), "완료 (https://d.example/abc)")


if __name__ == "__main__":
    unittest.main()
