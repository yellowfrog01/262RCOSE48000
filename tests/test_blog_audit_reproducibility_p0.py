"""Focused regression tests for Blog Audit reproducibility P0."""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from blog_audit import analyze, collect, crawl, judge


ROOT = Path(__file__).resolve().parents[1]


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


class BlogAuditReproducibilityP0Test(unittest.TestCase):
    def test_shuffled_posts_are_deduped_sorted_then_truncated(self) -> None:
        posts = [
            {
                "url": "https://example.com/z",
                "published_at": None,
                "title": "undated",
            },
            {
                "url": "https://example.com/b?utm_source=x",
                "published_at": "2026-07-22T09:00:00+09:00",
                "title": "older duplicate",
            },
            {
                "url": "https://example.com/a",
                "published_at": "2026-07-23T00:00:00Z",
                "title": "same time a",
            },
            {
                "url": "https://example.com/b",
                "published_at": "2026-07-24T00:00:00Z",
                "title": "newer duplicate",
                "content_html": "<article>new</article>",
            },
            {
                "url": "https://example.com/c",
                "published_at": "2026-07-23T00:00:00Z",
                "title": "same time c",
            },
        ]

        first = crawl.stabilize_posts(posts, 3)
        second = crawl.stabilize_posts(list(reversed(posts)), 3)

        self.assertEqual(first, second)
        self.assertEqual(
            [post["url"] for post in first],
            [
                "https://example.com/b",
                "https://example.com/a",
                "https://example.com/c",
            ],
        )

    def test_frequency_uses_fixed_timezone_aware_as_of(self) -> None:
        posts = [
            {"published_at": "2026-07-01T00:00:00Z"},
            {"published_at": "2026-07-15T00:00:00Z"},
        ]
        as_of = datetime(2026, 7, 24, 9, 0, tzinfo=timezone.utc)

        first = analyze.frequency(posts, now=as_of)
        second = analyze.frequency(list(reversed(posts)), now=as_of)

        self.assertEqual(first, second)
        self.assertEqual(first["last_post_age_days"], 9)

    def test_inconsistent_fetch_counts_are_clamped_conservatively(self) -> None:
        payload = {
            "brand_name": "Sample",
            "generated_at": "2026-07-24T00:00:00Z",
            "blog": {
                "posts_attempted": 4,
                "posts_crawled": 3,
                "posts_failed": 0,
            },
            "frequency": {},
            "length": {},
            "duplicates": {},
            "h1_pattern": {},
            "meta_status": [],
            "internal_link_graph": {},
        }

        fetch_verdict = next(
            row
            for row in judge.evaluate(payload)
            if row.metric == "post_fetch_success_rate"
        )
        self.assertEqual(fetch_verdict.level, "problem")
        self.assertEqual(fetch_verdict.evidence, "3/4 (75.0%)")
        report = judge.render_markdown(
            payload,
            judge.evaluate(payload),
            "fixture",
        )
        self.assertIn("시도 4개, 성공 3개, 실패 1개", report)

    def test_link_graph_is_stable_across_input_and_hash_seed(self) -> None:
        posts = [
            {
                "url": "https://example.com/c/",
                "internal_links": ["https://example.com/a", "https://example.com/a"],
            },
            {
                "url": "https://example.com/a",
                "internal_links": ["https://example.com/c/", "https://example.com/b"],
            },
            {"url": "https://example.com/b", "internal_links": []},
        ]
        expected = analyze.internal_link_graph(posts)
        self.assertEqual(expected, analyze.internal_link_graph(list(reversed(posts))))
        self.assertEqual(
            expected["edges"],
            [
                ["https://example.com/a", "https://example.com/b"],
                ["https://example.com/a", "https://example.com/c"],
                ["https://example.com/c", "https://example.com/a"],
            ],
        )

        script = (
            "import json;"
            "from blog_audit.analyze import internal_link_graph;"
            f"p={posts!r};"
            "print(json.dumps(internal_link_graph(p), sort_keys=True))"
        )
        outputs = []
        for seed in ("1", "777"):
            env = dict(os.environ, PYTHONHASHSEED=seed, PYTHONPATH=str(ROOT))
            completed = subprocess.run(
                [sys.executable, "-c", script],
                cwd=ROOT,
                env=env,
                check=True,
                capture_output=True,
                text=True,
            )
            outputs.append(completed.stdout)
        self.assertEqual(outputs[0], outputs[1])

    def test_index_fallback_reuses_the_platform_detection_response(self) -> None:
        index_html = b"""
        <html><body>
          <a href="https://example.com/post/1">Post one</a>
        </body></html>
        """

        class CountingFetcher:
            def __init__(self):
                self.calls = []

            def get(self, url):
                self.calls.append(url)
                return {
                    "url": url,
                    "final_url": url,
                    "ok": True,
                    "status_code": 200,
                    "content": index_html,
                    "text": index_html.decode(),
                    "error": None,
                    "attempt_count": 1,
                    "content_length": len(index_html),
                }

        fetcher = CountingFetcher()
        with (
            mock.patch.object(crawl.plat, "fingerprint", return_value="generic"),
            mock.patch.object(crawl.plat, "feed_candidates", return_value=[]),
        ):
            result = crawl.crawl("https://example.com/blog", fetcher, 10)

        self.assertEqual(fetcher.calls, ["https://example.com/blog"])
        self.assertEqual(result["strategy"], "index_scan")
        self.assertEqual(
            [post["url"] for post in result["posts"]],
            ["https://example.com/post/1"],
        )
        self.assertEqual(result["attempts"][0]["discovered_post_count"], 1)

    def test_non_200_index_body_is_not_used_for_discovery_or_dom_fingerprint(self) -> None:
        error_html = b"""
        <html><body>
          <a href="https://example.com/post/should-not-be-discovered">Error navigation</a>
        </body></html>
        """

        class NotFoundFetcher:
            def get(self, url):
                return {
                    "url": url,
                    "final_url": url,
                    "ok": True,
                    "status_code": 404,
                    "content": error_html,
                    "text": error_html.decode(),
                    "error": None,
                    "attempt_count": 1,
                    "content_length": len(error_html),
                }

        with (
            mock.patch.object(
                crawl.plat, "fingerprint", return_value="generic"
            ) as fingerprint,
            mock.patch.object(crawl.plat, "feed_candidates", return_value=[]),
        ):
            result = crawl.crawl(
                "https://example.com/blog",
                NotFoundFetcher(),
                10,
            )

        self.assertIsNone(fingerprint.call_args.args[1])
        self.assertEqual(result["posts"], [])
        self.assertEqual(result["attempts"][0]["outcome"], "http_error")
        self.assertEqual(result["attempts"][0]["discovered_post_count"], 0)

    def test_run_records_fixed_provenance_and_wp_source_snapshot(self) -> None:
        as_of = datetime(2026, 7, 24, 1, 2, 3, 456789, tzinfo=timezone.utc)
        content_html = "<article><h1>Title</h1><p>Body text</p></article>"
        canonical_html = b"<html><body>Published canonical page</body></html>"
        crawl_result = {
            "platform": "wordpress",
            "strategy": "wp_rest_api",
            "crawl_notes": "test",
            "posts": [
                {
                    "url": "https://example.com/post/1",
                    "title": "Title",
                    "published_at": "2026-07-20T00:00:00Z",
                    "summary": "Summary",
                    "content_html": content_html,
                }
            ],
            "attempts": [
                {
                    "stage": "wp_rest_api",
                    "url": "https://example.com/wp-json/wp/v2/posts",
                    "outcome": "observed",
                    "status_code": 200,
                }
            ],
            "_source_responses": [
                {
                    "stage": "wp_rest_api",
                    "url": "https://example.com/wp-json/wp/v2/posts",
                    "result": {
                        "url": "https://example.com/wp-json/wp/v2/posts",
                        "final_url": "https://example.com/wp-json/wp/v2/posts",
                        "ok": True,
                        "status_code": 200,
                        "content": b'[{"id":1}]',
                        "text": '[{"id":1}]',
                        "encoding": "utf-8",
                        "content_length": 10,
                        "error": None,
                        "attempt_count": 1,
                        "method": "GET",
                    },
                }
            ],
        }

        class SuccessFetcher:
            timeout = 3.0
            retries = 0
            delay = 0.0
            session = SimpleNamespace(headers={"User-Agent": "test"})
            instances = []

            def __init__(self):
                self.calls = []
                self.__class__.instances.append(self)

            def get(self, url):
                self.calls.append(url)
                return {
                    "url": url,
                    "final_url": url,
                    "ok": True,
                    "status_code": 200,
                    "content": canonical_html,
                    "text": canonical_html.decode(),
                    "encoding": "utf-8",
                    "content_length": len(canonical_html),
                    "headers": {"content-type": "text/html"},
                    "redirect_chain": [],
                    "error": None,
                    "attempt_count": 1,
                    "method": "GET",
                }

        with tempfile.TemporaryDirectory() as temp:
            brand_dir = Path(temp) / "sample"
            brand_dir.mkdir()
            config_path = brand_dir / "brand_config.json"
            config_path.write_text(
                json.dumps(
                    {
                        "brand_name": "Sample",
                        "site": {"blog_url": "https://example.com/blog"},
                    }
                ),
                encoding="utf-8",
            )

            with (
                mock.patch.object(collect.crawl, "crawl", return_value=crawl_result),
                mock.patch.object(collect, "Fetcher", SuccessFetcher),
            ):
                output_path = collect.run(str(config_path), as_of=as_of)

            self.assertIsNotNone(output_path)
            payload = json.loads(Path(output_path).read_text(encoding="utf-8"))
            self.assertEqual(payload["run_id"], "20260724T010203.456789Z")
            self.assertEqual(payload["as_of"], "2026-07-24T01:02:03.456789Z")
            self.assertEqual(payload["generated_at"], payload["as_of"])
            self.assertEqual(payload["frequency"]["last_post_age_days"], 4)

            post = payload["posts"][0]
            snapshot_path = brand_dir / post["snapshot_path"]
            self.assertTrue(snapshot_path.is_file())
            self.assertEqual(snapshot_path.read_text(encoding="utf-8"), content_html)
            self.assertEqual(
                post["snapshot_sha256"],
                hashlib.sha256(content_html.encode("utf-8")).hexdigest(),
            )
            self.assertEqual(post["content_sha256"], post["snapshot_sha256"])
            self.assertEqual(post["snapshot_relpath"], post["snapshot_path"])
            self.assertIn(payload["run_id"], snapshot_path.parts)
            self.assertEqual(snapshot_path.stem, hashlib.sha256(post["url"].encode()).hexdigest())
            self.assertEqual(post["snapshot_kind"], "wp_content_html")
            self.assertEqual(post["analysis_source"], "wp_content_html")
            self.assertEqual(post["url_access_outcome"], "observed")
            self.assertEqual(
                (brand_dir / post["access_snapshot_relpath"]).read_bytes(),
                canonical_html,
            )
            self.assertEqual(
                SuccessFetcher.instances[-1].calls,
                ["https://example.com/post/1"],
            )
            self.assertEqual(len(payload["crawl_sources"]), 1)
            crawl_source = payload["crawl_sources"][0]
            self.assertEqual(crawl_source["stage"], "wp_rest_api")
            self.assertEqual(
                (brand_dir / crawl_source["snapshot_relpath"]).read_bytes(),
                b'[{"id":1}]',
            )

            provenance = payload["provenance"]
            self.assertEqual(provenance["collector"]["version"], collect.COLLECTOR_VERSION)
            self.assertEqual(provenance["protocol"]["version"], collect.PROTOCOL_VERSION)
            self.assertEqual(provenance["config"]["effective"]["max_posts"], collect.BLOG_MAX_POSTS)
            self.assertIn("python", provenance["dependencies"])
            self.assertIn("observed", provenance["extractor"])
            self.assertIn("blog_audit/platform.py", provenance["collector"]["source"]["files"])
            self.assertIn("tech_audit/fetch.py", provenance["collector"]["source"]["files"])

    def test_wp_api_content_is_preserved_but_not_analyzed_when_canonical_is_404(self) -> None:
        as_of = datetime(2026, 7, 24, 1, 2, 3, 456789, tzinfo=timezone.utc)
        content_html = "<article><h1>API title</h1><p>API body</p></article>"
        not_found_html = b"<html><body>Not found</body></html>"
        crawl_result = {
            "platform": "wordpress",
            "strategy": "wp_rest_api",
            "crawl_notes": "test",
            "attempts": [],
            "_source_responses": [],
            "posts": [
                {
                    "url": "https://example.com/post/1",
                    "title": "API title",
                    "published_at": "2026-07-20T00:00:00Z",
                    "summary": "Summary",
                    "content_html": content_html,
                }
            ],
        }

        class NotFoundFetcher:
            timeout = 3.0
            retries = 0
            delay = 0.0
            session = SimpleNamespace(headers={"User-Agent": "test"})

            def get(self, url):
                return {
                    "url": url,
                    "final_url": url,
                    "ok": True,
                    "status_code": 404,
                    "content": not_found_html,
                    "text": not_found_html.decode(),
                    "encoding": "utf-8",
                    "content_length": len(not_found_html),
                    "headers": {"content-type": "text/html"},
                    "redirect_chain": [],
                    "error": None,
                    "attempt_count": 1,
                    "method": "GET",
                }

        with tempfile.TemporaryDirectory() as temp:
            brand_dir = Path(temp) / "sample"
            brand_dir.mkdir()
            config_path = brand_dir / "brand_config.json"
            config_path.write_text(
                json.dumps(
                    {
                        "brand_name": "Sample",
                        "site": {"blog_url": "https://example.com/blog"},
                    }
                ),
                encoding="utf-8",
            )
            with (
                mock.patch.object(collect.crawl, "crawl", return_value=crawl_result),
                mock.patch.object(collect, "Fetcher", NotFoundFetcher),
            ):
                output_path = collect.run(str(config_path), as_of=as_of)

            payload = json.loads(Path(output_path).read_text(encoding="utf-8"))
            self.assertEqual(payload["blog"]["posts_attempted"], 1)
            self.assertEqual(payload["blog"]["posts_crawled"], 0)
            self.assertEqual(payload["blog"]["posts_failed"], 1)
            self.assertEqual(payload["posts"], [])
            attempt = payload["post_attempts"][0]
            self.assertEqual(attempt["outcome"], "measurement_error")
            self.assertEqual(attempt["analysis_source"], "wp_content_html")
            self.assertEqual(attempt["fetch"]["status_code"], 404)
            self.assertEqual(
                (brand_dir / attempt["snapshot_relpath"]).read_text(encoding="utf-8"),
                content_html,
            )
            self.assertEqual(
                (brand_dir / attempt["access_snapshot_relpath"]).read_bytes(),
                not_found_html,
            )

    def test_http_error_page_is_evidence_but_not_content_quality_input(self) -> None:
        as_of = datetime(2026, 7, 24, 1, 2, 3, 456789, tzinfo=timezone.utc)
        error_html = b"<html><title>Upstream error</title><body>temporary</body></html>"
        crawl_result = {
            "platform": "generic",
            "strategy": "feed (https://example.com/feed.xml)",
            "crawl_notes": "test",
            "attempts": [],
            "_source_responses": [],
            "posts": [
                {
                    "url": "https://example.com/post/1",
                    "title": "Post",
                    "published_at": "2026-07-20T00:00:00Z",
                    "summary": "A summary that must not hide the failed page fetch.",
                }
            ],
        }

        class ErrorFetcher:
            timeout = 3.0
            retries = 0
            delay = 0.0
            session = SimpleNamespace(headers={"User-Agent": "test"})

            def get(self, url):
                return {
                    "url": url,
                    "final_url": url,
                    "ok": True,
                    "status_code": 503,
                    "content": error_html,
                    "text": error_html.decode(),
                    "encoding": "utf-8",
                    "content_length": len(error_html),
                    "headers": {"content-type": "text/html"},
                    "redirect_chain": [],
                    "error": None,
                    "attempt_count": 1,
                    "method": "GET",
                }

        with tempfile.TemporaryDirectory() as temp:
            brand_dir = Path(temp) / "sample"
            brand_dir.mkdir()
            config_path = brand_dir / "brand_config.json"
            config_path.write_text(
                json.dumps(
                    {
                        "brand_name": "Sample",
                        "site": {"blog_url": "https://example.com/blog"},
                    }
                ),
                encoding="utf-8",
            )
            with (
                mock.patch.object(collect.crawl, "crawl", return_value=crawl_result),
                mock.patch.object(collect, "Fetcher", ErrorFetcher),
            ):
                output_path = collect.run(str(config_path), as_of=as_of)

            payload = json.loads(Path(output_path).read_text(encoding="utf-8"))
            self.assertEqual(payload["blog"]["posts_attempted"], 1)
            self.assertEqual(payload["blog"]["posts_crawled"], 0)
            self.assertEqual(payload["blog"]["posts_failed"], 1)
            self.assertEqual(payload["posts"], [])
            self.assertEqual(payload["post_attempts"][0]["outcome"], "measurement_error")
            self.assertEqual(payload["errors"][0]["status_code"], 503)
            snapshot = brand_dir / payload["post_attempts"][0]["snapshot_relpath"]
            self.assertEqual(snapshot.read_bytes(), error_html)


if __name__ == "__main__":
    unittest.main(verbosity=2)
