"""sitemap XML fail-closed 파서/재귀 수집 회귀 테스트."""

from __future__ import annotations

import unittest

from tech_audit import collect, parsers


def _response(url: str, content: bytes, status_code: int = 200) -> dict:
    return {
        "url": url,
        "final_url": url,
        "ok": True,
        "status_code": status_code,
        "redirect_chain": [],
        "headers": {"content-type": "application/xml"},
        "content": content,
        "text": content.decode("utf-8", errors="replace"),
        "encoding": "utf-8",
        "elapsed_ms": 1,
        "content_length": len(content),
        "error": None,
        "fetched_at": "2026-07-24T00:00:00.000000Z",
        "attempt_count": 1,
        "method": "GET",
    }


class _MapFetcher:
    def __init__(self, responses: dict[str, dict]):
        self.responses = responses

    def get(self, url: str) -> dict:
        return self.responses[url]


class SitemapParserTests(unittest.TestCase):
    def test_malformed_xml_is_not_recovered(self):
        parsed = parsers.parse_sitemap(
            b"<urlset><url><loc>https://example.com/a</loc></url>"
        )

        self.assertFalse(parsed["valid_xml"])
        self.assertFalse(parsed["is_index"])
        self.assertEqual(parsed["urls"], [])
        self.assertTrue(parsed["error"].startswith("xml_parse_error:"))

    def test_unknown_root_and_namespace_are_rejected(self):
        unknown_root = parsers.parse_sitemap(
            b"<html><url><loc>https://example.com/a</loc></url></html>"
        )
        foreign_namespace = parsers.parse_sitemap(
            b"""
            <sm:urlset xmlns:sm="urn:not-the-sitemap-protocol">
              <sm:url><sm:loc>https://example.com/a</sm:loc></sm:url>
            </sm:urlset>
            """
        )

        self.assertFalse(unknown_root["valid_xml"])
        self.assertEqual(unknown_root["error"], "unsupported_root: html")
        self.assertEqual(unknown_root["urls"], [])
        self.assertFalse(foreign_namespace["valid_xml"])
        self.assertEqual(
            foreign_namespace["error"],
            "unsupported_namespace: urn:not-the-sitemap-protocol",
        )

    def test_official_and_unnamespaced_urlsets_are_supported(self):
        namespaced = parsers.parse_sitemap(
            b"""
            <sm:urlset
                xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9"
                xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
              <sm:url>
                <sm:loc>https://example.com/a</sm:loc>
                <sm:lastmod>2026-07-23</sm:lastmod>
                <image:image>
                  <image:loc>https://example.com/a.jpg</image:loc>
                </image:image>
              </sm:url>
            </sm:urlset>
            """
        )
        unnamespaced = parsers.parse_sitemap(
            b"<urlset><url><loc>https://example.com/b</loc></url></urlset>"
        )

        self.assertTrue(namespaced["valid_xml"])
        self.assertEqual(namespaced["document_type"], "urlset")
        self.assertEqual(namespaced["namespace"], parsers.SITEMAP_NAMESPACE)
        self.assertEqual(
            namespaced["urls"],
            [{"loc": "https://example.com/a", "lastmod": "2026-07-23"}],
        )
        self.assertTrue(unnamespaced["valid_xml"])
        self.assertEqual(
            unnamespaced["urls"],
            [{"loc": "https://example.com/b", "lastmod": None}],
        )

    def test_core_namespace_spoof_and_missing_loc_fail_closed(self):
        spoofed_loc = parsers.parse_sitemap(
            b"""
            <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
                    xmlns:fake="urn:fake">
              <url><fake:loc>https://example.com/a</fake:loc></url>
            </urlset>
            """
        )
        missing_loc = parsers.parse_sitemap(
            b"""
            <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
              <url><lastmod>2026-07-23</lastmod></url>
            </urlset>
            """
        )

        self.assertFalse(spoofed_loc["valid_xml"])
        self.assertEqual(
            spoofed_loc["error"],
            "core_namespace_mismatch: url/loc",
        )
        self.assertFalse(missing_loc["valid_xml"])
        self.assertEqual(missing_loc["error"], "invalid_loc_count: url has 0")

    def test_only_direct_protocol_entries_are_accepted(self):
        nested = parsers.parse_sitemap(
            b"""
            <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
              <wrapper>
                <url><loc>https://example.com/a</loc></url>
              </wrapper>
            </urlset>
            """
        )
        wrong_entry = parsers.parse_sitemap(
            b"""
            <sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
              <url><loc>https://example.com/a</loc></url>
            </sitemapindex>
            """
        )

        self.assertFalse(nested["valid_xml"])
        self.assertEqual(
            nested["error"],
            "unexpected_core_element: wrapper",
        )
        self.assertFalse(wrong_entry["valid_xml"])
        self.assertEqual(
            wrong_entry["error"],
            "unexpected_core_element: url",
        )

    def test_invalid_child_keeps_index_resolution_failure_semantics(self):
        index_url = "https://example.com/sitemap.xml"
        child_url = "https://example.com/products.xml"
        index_xml = f"""
        <sitemapindex xmlns="{parsers.SITEMAP_NAMESPACE}">
          <sitemap><loc>{child_url}</loc></sitemap>
        </sitemapindex>
        """.encode()
        malformed_child = (
            b"<urlset><url><loc>https://example.com/product/1</loc></url>"
        )

        result = collect.collect_sitemap_urls(
            _MapFetcher(
                {
                    index_url: _response(index_url, index_xml),
                    child_url: _response(child_url, malformed_child),
                }
            ),
            [index_url],
        )
        meta = result["meta"]

        self.assertTrue(meta["present"])
        self.assertTrue(meta["is_index"])
        self.assertFalse(meta["valid_xml"])
        self.assertEqual(meta["index_resolution_status"], "error")
        self.assertEqual(meta["child_measurement_error_count"], 0)
        self.assertEqual(meta["child_confirmed_error_count"], 1)
        self.assertEqual(
            [attempt["outcome"] for attempt in meta["attempts"]],
            ["valid_index", "invalid_xml"],
        )
        self.assertEqual(result["urls"], [])


if __name__ == "__main__":
    unittest.main()
