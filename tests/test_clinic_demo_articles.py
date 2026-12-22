"""시연 데모의 예시 글 고르기. 글 수가 예시 수보다 많아도 멈추지 않아야 한다(2026-12-18 맥북 리허설 StopIteration 회귀)."""
import importlib.util
import os
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
_cwd = os.getcwd()
_spec = importlib.util.spec_from_file_location("clinic_demo", ROOT / "dashboard/scripts/dev/clinic_demo.py")
demo = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(demo)
os.chdir(_cwd)  # clinic_demo 는 import 때 레포 루트로 이동한다.

GAP, STRENGTH = len(demo.GAP_ARTICLES), len(demo.STRENGTH_ARTICLES)


class PickArticlesTest(unittest.TestCase):
    def test_no_rows_picks_nothing(self):
        self.assertEqual(demo.pick_articles([]), [])

    def test_exact_counts_use_matching_pool_without_repeats(self):
        kinds = ["gap"] * GAP + ["strength"] * STRENGTH
        picked = demo.pick_articles(kinds)
        self.assertEqual(picked[:GAP], demo.GAP_ARTICLES)
        self.assertEqual(picked[GAP:], demo.STRENGTH_ARTICLES)

    def test_extra_strength_rows_borrow_unused_gap_articles(self):
        kinds = ["strength"] * (STRENGTH + 2)
        picked = demo.pick_articles(kinds)
        self.assertEqual(picked[:STRENGTH], demo.STRENGTH_ARTICLES)
        self.assertEqual(picked[STRENGTH:], demo.GAP_ARTICLES[:2])
        self.assertEqual(len({p[0] for p in picked}), len(picked))

    def test_more_rows_than_all_examples_does_not_raise(self):
        kinds = ["gap", "strength"] * (GAP + STRENGTH)
        picked = demo.pick_articles(kinds)
        self.assertEqual(len(picked), len(kinds))
        self.assertEqual(len({p[0] for p in picked[:GAP + STRENGTH]}), GAP + STRENGTH)

    def test_unknown_kind_is_treated_as_strength(self):
        self.assertEqual(demo.pick_articles(["faq"]), [demo.STRENGTH_ARTICLES[0]])


if __name__ == "__main__":
    unittest.main()
