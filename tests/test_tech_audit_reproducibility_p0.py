"""Tech Audit 재현성 P0 회귀 테스트.

외부 네트워크 없이 URL 표본 결정성, 전송 실패 격리, sitemap 실패 의미,
실행 단위 스냅샷/provenance 계약을 검증한다.
"""

from __future__ import annotations

import hashlib
import json
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

from tech_audit import checks, collect, parsers, sampling
from tech_audit.fetch import Fetcher


def setUpModule() -> None:
    # collect.run() 은 정본 로더(pipeline/_brandcfg)를 거친다. 실제 dashboard/.env.local·config.py 의
    # Supabase 키로 네트워크를 타지 않도록 파일 전용 모드로 고정한다.
    import _brandcfg  # tech_audit._config 가 pipeline/ 을 sys.path 에 주입한 뒤라 import 가능

    patcher = mock.patch.object(_brandcfg, "_supabase_settings", return_value=("", ""))
    patcher.start()
    _MODULE_PATCHERS.append(patcher)


def tearDownModule() -> None:
    while _MODULE_PATCHERS:
        _MODULE_PATCHERS.pop().stop()


_MODULE_PATCHERS: list = []


def _response(
    url: str,
    *,
    ok: bool = True,
    status_code: int | None = 200,
    content: bytes | None = b"",
    error: str | None = None,
) -> dict:
    text = (
        content.decode("utf-8")
        if isinstance(content, bytes)
        else None
    )
    return {
        "url": url,
        "final_url": url,
        "ok": ok,
        "status_code": status_code,
        "redirect_chain": [],
        "headers": {"content-type": "text/html; charset=utf-8"} if ok else {},
        "raw_headers": None,
        "content": content,
        "text": text,
        "encoding": "utf-8" if content is not None else None,
        "elapsed_ms": 4 if ok else None,
        "content_length": len(content) if isinstance(content, bytes) else None,
        "error": error,
        "fetched_at": "2026-07-24T01:02:03.000000Z",
        "attempt_count": 1,
        "method": "GET",
    }


class _NoNetworkFetcher:
    def get(self, url: str) -> dict:  # pragma: no cover - 호출되면 테스트 실패
        raise AssertionError(f"unexpected fetch: {url}")


class _MapFetcher:
    def __init__(self, responses: dict[str, dict]):
        self.responses = responses

    def get(self, url: str) -> dict:
        return self.responses[url]


class TechAuditReproducibilityP0Tests(unittest.TestCase):
    def test_ai_search_crawler_policy_distinguishes_explicit_and_wildcard(self):
        parsed = parsers.parse_robots(
            """
            User-agent: *
            Allow: /

            User-agent: OAI-SearchBot
            Disallow: /

            User-agent: ClaudeBot
            Disallow: /private
            """
        )
        oai = parsers.robots_policy_for_agent(parsed, "OAI-SearchBot")
        claude = parsers.robots_policy_for_agent(parsed, "ClaudeBot")
        perplexity = parsers.robots_policy_for_agent(parsed, "PerplexityBot")

        self.assertTrue(oai["blocked_all"])
        self.assertEqual(oai["policy_source"], "explicit")
        self.assertFalse(claude["blocked_all"])
        self.assertTrue(claude["has_partial_disallow"])
        self.assertEqual(perplexity["policy_source"], "wildcard")

        robots_check = checks._chk(
            "robots_present",
            "crawlability",
            "ok_observed",
            {
                "present": True,
                "groups": parsed["groups"],
                "sitemaps": [],
            },
            target_url="https://example.com/robots.txt",
        )
        ai_check = checks.derive_ai_crawler_check(robots_check)
        self.assertEqual(ai_check["status"], "ok_observed")
        self.assertIn(
            "OAI-SearchBot",
            ai_check["observed"]["blocked_all_agents"],
        )
        self.assertIn(
            "ClaudeBot",
            ai_check["observed"]["partial_restriction_agents"],
        )

    def test_sample_is_invariant_to_sitemap_order_and_extra_urls_win_quota(self):
        root = "https://example.com"
        sitemap_urls = [
            "https://example.com/product/red",
            "https://EXAMPLE.com/product/blue?b=2&a=1#fragment",
            "https://example.com/product/green",
            "https://example.com/product/yellow",
            "https://example.com/product/blue?a=1&b=2",
            "http://www.example.com/product/blue/?a=1&b=2",
            "https://example.com/category/all",
            "https://example.com/news/latest",
        ]
        extras = ["https://example.com/product/z-priority"]

        first = sampling.build_sample(
            root,
            sitemap_urls,
            _NoNetworkFetcher(),
            extra_urls=extras,
        )
        second = sampling.build_sample(
            root,
            list(reversed(sitemap_urls)),
            _NoNetworkFetcher(),
            extra_urls=extras,
        )

        self.assertEqual(first, second)
        pdp = [row for row in first if row["page_type"] == "pdp"]
        self.assertEqual(len(pdp), sampling.SAMPLE_PER_TYPE)
        self.assertEqual(pdp[0]["url"], extras[0])
        self.assertEqual(pdp[0]["source"], "sitemap_or_links")
        self.assertEqual(pdp[0]["selection_source"], "extra_urls")
        self.assertEqual(
            sum("product/blue" in row["url"] for row in pdp),
            1,
            "query 순서/fragment만 다른 canonical 중복은 한 번만 남아야 한다",
        )

    def test_page_transport_failure_emits_only_measurement_error(self):
        failed = _response(
            "https://example.com/product/a",
            ok=False,
            status_code=None,
            content=None,
            error="ReadTimeout: timed out",
        )

        rows = checks.page_checks(failed, "pdp")

        self.assertEqual([row["id"] for row in rows], ["page_fetch"])
        self.assertEqual(rows[0]["status"], "error")
        self.assertNotIn("title_present", {row["id"] for row in rows})
        self.assertNotIn("meta_description_present", {row["id"] for row in rows})

        header_rows = checks.check_security_headers(failed)
        self.assertTrue(header_rows)
        self.assertTrue(all(row["status"] == "error" for row in header_rows))

        transient_http = _response(
            "https://example.com/product/a",
            status_code=503,
            content=b"<html><body>temporary upstream error</body></html>",
        )
        transient_rows = checks.page_checks(transient_http, "pdp")
        self.assertEqual([row["id"] for row in transient_rows], ["page_fetch"])
        self.assertEqual(transient_rows[0]["status"], "error")

        missing_http = _response(
            "https://example.com/product/missing",
            status_code=404,
            content=b"<html><title>Not found</title></html>",
        )
        missing_rows = checks.page_checks(missing_http, "pdp")
        self.assertEqual([row["id"] for row in missing_rows], ["response_status"])
        self.assertEqual(missing_rows[0]["observed"]["status_code"], 404)

    def test_relative_canonical_is_resolved_before_self_reference_compare(self):
        page_url = "https://example.com/product/widget?a=1&b=2"
        response = _response(
            page_url,
            content=(
                b"<html><head>"
                b'<link rel="canonical" href="/product/widget?b=2&a=1#section">'
                b"</head><body><h1>Widget</h1></body></html>"
            ),
        )

        rows = checks.page_checks(response, "pdp")
        canonical = next(row for row in rows if row["id"] == "canonical_present")

        self.assertTrue(canonical["observed"]["self_referential"])
        self.assertEqual(
            canonical["observed"]["resolved_value"],
            "https://example.com/product/widget?b=2&a=1#section",
        )

        external = checks._canonical_observation(
            "https://outside.example/product/widget",
            page_url,
        )
        self.assertFalse(external["self_referential"])

    def test_fetch_trace_omits_duplicate_decoded_text_but_keeps_raw_body(self):
        fetcher = Fetcher(delay=0)
        result = _response(
            "https://example.com/page",
            content=b"<html>duplicate decoded text</html>",
        )

        returned = fetcher._record(result)

        self.assertEqual(returned["text"], result["text"])
        self.assertEqual(fetcher.trace[0]["content"], result["content"])
        self.assertIsNone(fetcher.trace[0]["text"])
        self.assertIsNone(fetcher.trace[0]["raw_headers"])

    def test_sitemap_network_error_is_not_reported_as_absence(self):
        failed_url = "https://example.com/sitemap.xml"
        missing_url = "https://example.com/missing.xml"
        failed = collect.collect_sitemap_urls(
            _MapFetcher(
                {
                    failed_url: _response(
                        failed_url,
                        ok=False,
                        status_code=None,
                        content=None,
                        error="ConnectTimeout: timed out",
                    )
                }
            ),
            [failed_url],
        )
        missing = collect.collect_sitemap_urls(
            _MapFetcher(
                {
                    missing_url: _response(
                        missing_url,
                        status_code=404,
                        content=b"",
                    )
                }
            ),
            [missing_url],
        )

        self.assertFalse(failed["meta"]["present"])
        self.assertEqual(failed["meta"]["measurement_status"], "error")
        self.assertEqual(failed["meta"]["attempts"][0]["outcome"], "network_error")
        self.assertFalse(missing["meta"]["present"])
        self.assertEqual(missing["meta"]["measurement_status"], "not_present")
        self.assertEqual(missing["meta"]["attempts"][0]["outcome"], "not_found")

    def test_sitemap_index_preserves_child_transport_failure(self):
        index_url = "https://example.com/sitemap.xml"
        child_url = "https://example.com/products.xml"
        index_xml = f"""<?xml version="1.0"?>
        <sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
          <sitemap><loc>{child_url}</loc></sitemap>
        </sitemapindex>""".encode()
        result = collect.collect_sitemap_urls(
            _MapFetcher(
                {
                    index_url: _response(index_url, content=index_xml),
                    child_url: _response(
                        child_url,
                        ok=False,
                        status_code=None,
                        content=None,
                        error="ConnectionError: reset",
                    ),
                }
            ),
            [index_url],
        )

        self.assertTrue(result["meta"]["present"])
        self.assertTrue(result["meta"]["is_index"])
        self.assertEqual(result["meta"]["measurement_status"], "partial")
        self.assertEqual(result["meta"]["index_resolution_status"], "error")
        self.assertEqual(
            [attempt["outcome"] for attempt in result["meta"]["attempts"]],
            ["valid_index", "network_error"],
        )

    def test_sitemap_index_marks_confirmed_child_failure_instead_of_passing(self):
        index_url = "https://example.com/sitemap.xml"
        child_url = "https://example.com/missing-products.xml"
        index_xml = f"""<?xml version="1.0"?>
        <sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
          <sitemap><loc>{child_url}</loc></sitemap>
        </sitemapindex>""".encode()
        result = collect.collect_sitemap_urls(
            _MapFetcher(
                {
                    index_url: _response(index_url, content=index_xml),
                    child_url: _response(child_url, status_code=404, content=b""),
                }
            ),
            [index_url],
        )

        meta = result["meta"]
        self.assertEqual(meta["index_resolution_status"], "error")
        self.assertEqual(meta["child_measurement_error_count"], 0)
        self.assertEqual(meta["child_confirmed_error_count"], 1)
        self.assertEqual(
            [attempt["outcome"] for attempt in meta["attempts"]],
            ["valid_index", "not_found"],
        )

    def test_run_writes_timezone_identity_immutable_snapshot_and_provenance(self):
        home = b"""<!doctype html><html lang="ko"><head>
        <title>Example Brand Home</title>
        <meta name="description" content="This is a sufficiently descriptive example brand home page for testing.">
        </head><body><h1>Example Brand</h1>
        <a href="/products/widget">Allowed product</a>
        <a href="/pages/about">Blocked content</a>
        </body></html>"""
        robots = b"""User-agent: *
        Disallow: /
        Allow: /products/
        """

        class FakeFetcher:
            user_agent = "TestAudit/1.0"
            timeout = 3.0
            retries = 0
            delay = 0.0

            def get(self, url: str, *, allow_redirects: bool = True) -> dict:
                if url == "https://example.com/":
                    return _response(url, content=home)
                if url == "https://example.com/robots.txt":
                    return _response(url, content=robots)
                return _response(url, status_code=404, content=b"")

            def head_or_get(self, url: str) -> dict:
                result = _response(url, status_code=404, content=None)
                result["method"] = "HEAD"
                return result

        with tempfile.TemporaryDirectory() as temp:
            brand_dir = Path(temp) / "example"
            brand_dir.mkdir()
            config_path = brand_dir / "brand_config.json"
            config_path.write_text(
                json.dumps(
                    {
                        "brand_name": "Example",
                        "site": {"url": "https://example.com"},
                    }
                ),
                encoding="utf-8",
            )

            original_fetcher = collect.Fetcher
            collect.Fetcher = FakeFetcher
            try:
                output_path = collect.run(str(config_path))
            finally:
                collect.Fetcher = original_fetcher

            self.assertIsNotNone(output_path)
            data = json.loads(Path(output_path).read_text(encoding="utf-8"))
            self.assertEqual(data["generated_at"], data["as_of"])
            as_of = datetime.fromisoformat(data["as_of"].replace("Z", "+00:00"))
            self.assertIsNotNone(as_of.utcoffset())
            self.assertTrue(data["run_id"].endswith("Z"))

            provenance = data["provenance"]
            self.assertEqual(
                provenance["collector"]["version"], collect.COLLECTOR_VERSION
            )
            self.assertEqual(
                provenance["protocol"]["raw_version"],
                collect.RAW_PROTOCOL_VERSION,
            )
            self.assertEqual(
                provenance["protocol"]["source_evidence"],
                "recorded_terminal_fetch_manifest_with_per_body_snapshot_status",
            )
            self.assertFalse(
                provenance["protocol"]["source_snapshot"]["trace_supported"]
            )
            self.assertFalse(
                provenance["protocol"]["source_snapshot"]["manifest_complete"]
            )
            self.assertEqual(
                len(provenance["collector"]["source"]["sha256"]),
                64,
            )
            self.assertIn(
                "requests",
                provenance["runtime"]["dependencies"]["versions"],
            )
            self.assertEqual(
                provenance["inputs"]["brand_config_sha256"],
                hashlib.sha256(config_path.read_bytes()).hexdigest(),
            )
            self.assertEqual(
                provenance["effective_config"]["robots_sampling_agent"],
                sampling.ROBOTS_SAMPLING_AGENT,
            )
            self.assertEqual(
                provenance["effective_config"]["robots_matching_version"],
                sampling.ROBOTS_MATCHING_VERSION,
            )
            self.assertEqual(
                data["sample_coverage"]["robots_policy"]["policy_source"],
                "wildcard",
            )
            self.assertEqual(
                data["sample_coverage"]["robots_policy"]["matching_version"],
                sampling.ROBOTS_MATCHING_VERSION,
            )
            self.assertEqual(
                [row["url"] for row in data["sample_manifest"]],
                [
                    "https://example.com/",
                    "https://example.com/products/widget",
                ],
            )
            self.assertEqual(
                data["sample_coverage"]["excluded_by_robots_count"],
                1,
            )

            page = data["sampled_pages"][0]
            self.assertEqual(page["fetch"]["fetched_at"], "2026-07-24T01:02:03.000000Z")
            self.assertEqual(page["content_sha256"], hashlib.sha256(home).hexdigest())
            self.assertIn(f"pages/{data['run_id']}/", page["snapshot_relpath"])
            snapshot_path = brand_dir / "tech_audit" / page["snapshot_relpath"]
            self.assertEqual(snapshot_path.read_bytes(), home)
            self.assertEqual(len(snapshot_path.stem), 64)
            self.assertFalse(
                data["sample_coverage"]["sitemap_discovery_truncated"]
            )
            self.assertEqual(
                data["sample_coverage"]["sitemap_discovery_max_urls"],
                collect.SITEMAP_MAX_URLS,
            )

    def test_snapshot_filename_hashes_the_full_canonical_url(self):
        with tempfile.TemporaryDirectory() as temp:
            tech_dir = Path(temp)
            run_id = "20260724T010203.000000Z"
            (tech_dir / "pages" / run_id).mkdir(parents=True)
            first_url = "https://example.com/product?a=1"
            second_url = "https://example.com/product?a=2"
            first = collect._snapshot_response(
                str(tech_dir), run_id, first_url, _response(first_url, content=b"one")
            )
            second = collect._snapshot_response(
                str(tech_dir), run_id, second_url, _response(second_url, content=b"two")
            )

            self.assertNotEqual(first["snapshot_relpath"], second["snapshot_relpath"])
            self.assertNotEqual(first["url_sha256"], second["url_sha256"])
            self.assertEqual(len(str(first["url_sha256"])), 64)

    def test_fetch_trace_snapshots_sitemap_and_robots_selection_evidence(self):
        with tempfile.TemporaryDirectory() as temp:
            tech_dir = Path(temp)
            run_id = "20260724T010203.000000Z"
            (tech_dir / "pages" / run_id).mkdir(parents=True)
            robots_url = "https://example.com/robots.txt"
            sitemap_url = "https://example.com/sitemap.xml"
            trace = [
                _response(
                    robots_url,
                    content=b"User-agent: *\nSitemap: /sitemap.xml\n",
                ),
                _response(
                    sitemap_url,
                    content=(
                        b"<?xml version='1.0'?><urlset>"
                        b"<url><loc>https://example.com/a</loc></url></urlset>"
                    ),
                ),
            ]
            trace[0]["headers"] = {"content-type": "text/plain"}
            trace[1]["headers"] = {"content-type": "application/xml"}

            manifest = collect._snapshot_fetch_trace(
                str(tech_dir), run_id, trace
            )

            self.assertEqual(len(manifest), 2)
            self.assertTrue(manifest[0]["snapshot_relpath"].endswith(".txt"))
            self.assertTrue(manifest[1]["snapshot_relpath"].endswith(".xml"))
            self.assertEqual(
                (tech_dir / manifest[0]["snapshot_relpath"]).read_bytes(),
                trace[0]["content"],
            )
            self.assertEqual(
                (tech_dir / manifest[1]["snapshot_relpath"]).read_bytes(),
                trace[1]["content"],
            )
            self.assertTrue(
                all(row["snapshot_status"] == "stored" for row in manifest)
            )

    def test_fetch_trace_records_body_snapshot_failure_without_claiming_path(self):
        with tempfile.TemporaryDirectory() as temp:
            tech_dir = Path(temp)
            run_id = "20260724T010203.000000Z"
            (tech_dir / "pages" / run_id).mkdir(parents=True)
            trace = [
                _response(
                    "https://example.com/sitemap.xml",
                    content=b"<urlset />",
                )
            ]

            with mock.patch(
                "builtins.open",
                side_effect=PermissionError("snapshot directory is read-only"),
            ):
                manifest = collect._snapshot_fetch_trace(
                    str(tech_dir), run_id, trace
                )

            self.assertEqual(len(manifest), 1)
            self.assertEqual(manifest[0]["snapshot_status"], "error")
            self.assertIsNone(manifest[0]["snapshot_relpath"])
            self.assertEqual(
                manifest[0]["content_sha256"],
                hashlib.sha256(trace[0]["content"]).hexdigest(),
            )
            self.assertIn("PermissionError", manifest[0]["snapshot_error"])


if __name__ == "__main__":
    unittest.main()
