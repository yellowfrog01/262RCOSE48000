"""신규 tech_audit 체크 회귀 테스트 (2026-08-28 확장분).

대상: AI 크롤러 용도별 정책, soft-404, JS-off 가시 텍스트량(CSR 바일아웃),
sitemap 상세 커버리지/규모 한도, Organization @id 일관성.
"""

from __future__ import annotations

import unittest

from tech_audit import checks, parsers
from tech_audit.judge import evaluate_check


def _response(url: str, status_code: int = 200, **overrides) -> dict:
    base = {
        "url": url,
        "final_url": url,
        "ok": True,
        "status_code": status_code,
        "redirect_chain": [],
        "headers": {"content-type": "text/html"},
        "content": b"",
        "text": "",
        "encoding": "utf-8",
        "elapsed_ms": 1,
        "content_length": 0,
        "error": None,
        "fetched_at": "2026-08-28T00:00:00.000000Z",
        "attempt_count": 1,
        "method": "GET",
    }
    base.update(overrides)
    return base


class _OneShotFetcher:
    def __init__(self, response: dict):
        self.response = response
        self.requested = []

    def get(self, url: str) -> dict:
        self.requested.append(url)
        return self.response


def _robots_check(robots_text: str) -> dict:
    parsed = parsers.parse_robots(robots_text)
    return {
        "id": "robots_present",
        "status": "ok_observed",
        "target_url": "https://example.com/robots.txt",
        "observed": {
            "present": True,
            "groups": parsed["groups"],
            "sitemaps": parsed["sitemaps"],
        },
    }


class AiCrawlerPurposePolicyTests(unittest.TestCase):
    def test_no_restriction_is_ok(self):
        check = checks.derive_ai_crawler_purpose_check(
            _robots_check("User-agent: *\nAllow: /\n")
        )
        purposes = check["observed"]["purposes"]
        self.assertFalse(purposes["search_index"]["all_blocked"])
        self.assertEqual(evaluate_check(check).level, "ok")

    def test_blocking_search_index_is_problem(self):
        robots = "\n".join(
            f"User-agent: {agent}\nDisallow: /"
            for agent in checks.AI_CRAWLER_PURPOSES["search_index"]
        )
        check = checks.derive_ai_crawler_purpose_check(_robots_check(robots))
        self.assertTrue(check["observed"]["purposes"]["search_index"]["all_blocked"])
        self.assertEqual(evaluate_check(check).level, "problem")

    def test_blocking_training_only_is_warning_not_problem(self):
        robots = "\n".join(
            f"User-agent: {agent}\nDisallow: /"
            for agent in checks.AI_CRAWLER_PURPOSES["training"]
        )
        check = checks.derive_ai_crawler_purpose_check(_robots_check(robots))
        purposes = check["observed"]["purposes"]
        self.assertTrue(purposes["training"]["all_blocked"])
        self.assertFalse(purposes["search_index"]["all_blocked"])
        self.assertFalse(purposes["realtime_fetch"]["all_blocked"])
        self.assertEqual(evaluate_check(check).level, "warning")

    def test_wildcard_block_hits_every_purpose(self):
        check = checks.derive_ai_crawler_purpose_check(
            _robots_check("User-agent: *\nDisallow: /\n")
        )
        for purpose in checks.AI_CRAWLER_PURPOSES:
            self.assertTrue(
                check["observed"]["purposes"][purpose]["all_blocked"],
                purpose,
            )
        self.assertEqual(evaluate_check(check).level, "problem")


class Soft404Tests(unittest.TestCase):
    def test_real_404_is_ok(self):
        fetcher = _OneShotFetcher(
            _response("https://example.com/x", status_code=404)
        )
        check = checks.check_soft_404(fetcher, "https://example.com")
        self.assertTrue(check["observed"]["returns_not_found"])
        self.assertEqual(evaluate_check(check).level, "ok")
        self.assertIn(checks.SOFT_404_PROBE_PATH, fetcher.requested[0])

    def test_200_on_missing_path_is_problem(self):
        fetcher = _OneShotFetcher(
            _response("https://example.com/x", status_code=200)
        )
        check = checks.check_soft_404(fetcher, "https://example.com")
        self.assertFalse(check["observed"]["returns_not_found"])
        self.assertEqual(evaluate_check(check).level, "problem")

    def test_transport_failure_is_measurement_error(self):
        fetcher = _OneShotFetcher(
            _response(
                "https://example.com/x",
                status_code=None,
                ok=False,
                error="timeout",
            )
        )
        check = checks.check_soft_404(fetcher, "https://example.com")
        self.assertEqual(check["status"], "error")
        self.assertEqual(evaluate_check(check).level, "error")


class VisibleTextStatsTests(unittest.TestCase):
    def test_script_style_and_comments_are_excluded(self):
        html = (
            "<html><head><title>t</title><style>.a{color:red}</style></head>"
            "<body><script>var state = {\"huge\": \"blob\"};</script>"
            "<!-- comment text -->"
            "<h1>제품 안내</h1><p>본문 텍스트입니다.</p>"
            "<noscript>JS를 켜세요</noscript></body></html>"
        )
        stats = parsers.visible_text_stats(parsers.html_tree(None, html))
        self.assertNotIn("blob", stats["sample"] or "")
        self.assertIn("본문", stats["sample"] or "")
        self.assertLess(stats["chars"], 40)
        self.assertGreater(stats["chars"], 0)

    def test_non_html_response_is_na(self):
        check = {
            "id": "visible_text_volume",
            "category": "page",
            "status": "ok_observed",
            "observed": {
                "chars": None,
                "skipped_non_html": True,
                "content_type": "image/jpeg",
            },
        }
        self.assertEqual(evaluate_check(check).level, "na")

    def test_csr_shell_is_problem_and_ssr_is_ok(self):
        shell = "<html><body><div id='root'></div><script>app()</script></body></html>"
        check_shell = {
            "id": "visible_text_volume",
            "category": "page",
            "status": "ok_observed",
            "observed": parsers.visible_text_stats(parsers.html_tree(None, shell)),
        }
        self.assertEqual(evaluate_check(check_shell).level, "problem")

        long_text = "충분히 긴 본문 문단입니다. " * 40
        ssr = f"<html><body><p>{long_text}</p></body></html>"
        check_ssr = {
            "id": "visible_text_volume",
            "category": "page",
            "status": "ok_observed",
            "observed": parsers.visible_text_stats(parsers.html_tree(None, ssr)),
        }
        self.assertEqual(evaluate_check(check_ssr).level, "ok")


class JsonldOrganizationTests(unittest.TestCase):
    def test_parse_jsonld_extracts_organization_ids(self):
        html = """
        <html><head>
        <script type="application/ld+json">
        {"@context":"https://schema.org","@graph":[
          {"@type":"Organization","@id":"https://example.com/#org","name":"예시상사"},
          {"@type":"WebSite","publisher":{"@type":"Organization","name":"예시상사"}}
        ]}
        </script>
        </head><body></body></html>
        """
        blocks = parsers.parse_jsonld(parsers.html_tree(None, html))
        orgs = blocks[0]["organizations"]
        self.assertEqual(len(orgs), 2)
        self.assertEqual(orgs[0]["id"], "https://example.com/#org")
        self.assertIsNone(orgs[1]["id"])

    def test_divergent_ids_across_pages_is_warning(self):
        check = {
            "id": "jsonld_org_identity",
            "category": "page",
            "status": "ok_observed",
            "observed": {
                "pages_with_organization": 3,
                "distinct_ids": ["https://a/#org", "https://b/#org"],
                "pages_missing_id_count": 0,
            },
        }
        self.assertEqual(evaluate_check(check).level, "warning")

    def test_consistent_single_id_is_ok(self):
        check = {
            "id": "jsonld_org_identity",
            "category": "page",
            "status": "ok_observed",
            "observed": {
                "pages_with_organization": 3,
                "distinct_ids": ["https://a/#org"],
                "pages_missing_id_count": 0,
            },
        }
        self.assertEqual(evaluate_check(check).level, "ok")

    def test_all_missing_id_across_pages_is_warning(self):
        check = {
            "id": "jsonld_org_identity",
            "category": "page",
            "status": "ok_observed",
            "observed": {
                "pages_with_organization": 2,
                "distinct_ids": [],
                "pages_missing_id_count": 2,
            },
        }
        self.assertEqual(evaluate_check(check).level, "warning")


class SitemapDerivedCheckTests(unittest.TestCase):
    def test_detail_coverage_warns_when_linked_pdp_absent_from_sitemap(self):
        check = {
            "id": "sitemap_detail_coverage",
            "category": "crawlability",
            "status": "ok_observed",
            "observed": {
                "sitemap_present": True,
                "sitemap_pdp_count": 0,
                "homepage_linked_pdp_count": 12,
                "sitemap_discovery_truncated": False,
            },
        }
        self.assertEqual(evaluate_check(check).level, "warning")

    def test_detail_coverage_stays_ok_when_discovery_truncated(self):
        check = {
            "id": "sitemap_detail_coverage",
            "category": "crawlability",
            "status": "ok_observed",
            "observed": {
                "sitemap_present": True,
                "sitemap_pdp_count": 0,
                "homepage_linked_pdp_count": 12,
                "sitemap_discovery_truncated": True,
            },
        }
        self.assertEqual(evaluate_check(check).level, "ok")

    def test_size_limit_warns_near_protocol_cap(self):
        check = {
            "id": "sitemap_size_limit",
            "category": "crawlability",
            "status": "ok_observed",
            "observed": {
                "present": True,
                "max_urls_in_single_document": 46000,
                "approaching_limit": True,
            },
        }
        self.assertEqual(evaluate_check(check).level, "warning")


if __name__ == "__main__":
    unittest.main()
