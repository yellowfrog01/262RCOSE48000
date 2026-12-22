"""Tech Audit 범위 샘플링 확장 회귀 테스트."""

from __future__ import annotations

import unittest

from tech_audit import parsers, sampling


class _NoNetworkFetcher:
    def get(self, url: str) -> dict:  # pragma: no cover - 호출되면 테스트 실패
        raise AssertionError(f"unexpected fetch: {url}")


def _root_result(html: str) -> dict:
    return {
        "url": "https://example.com",
        "final_url": "https://example.com",
        "ok": True,
        "status_code": 200,
        "content": html.encode("utf-8"),
        "text": html,
    }


class TechAuditCoverageSamplingTests(unittest.TestCase):
    def test_robots_explicit_audit_agent_groups_override_wildcard_and_merge(self):
        parsed = parsers.parse_robots(
            """
            Disallow: /ignored-before-user-agent

            User-agent: *
            Disallow: /
            Allow: /wildcard-only/

            User-agent: SiteAudit
            Disallow: /private

            User-agent: OtherBot
            Disallow: /other

            User-agent: siteaudit
            Allow: /private/public
            Disallow: /*.pdf$
            """
        )
        policy = parsers.robots_policy_for_agent(
            parsed,
            sampling.ROBOTS_SAMPLING_AGENT,
        )

        self.assertEqual(parsed["ignored_rule_count"], 1)
        self.assertEqual(policy["policy_source"], "explicit")
        self.assertEqual(policy["selected_group_count"], 2)
        self.assertEqual(policy["selected_group_indexes"], [1, 3])
        self.assertNotIn("/", policy["disallow_rules"])
        self.assertTrue(
            sampling.robots_url_decision(
                "https://example.com/product/1",
                sampling._normalize_robots_policy(policy, []),
            )["allowed"]
        )
        self.assertFalse(
            sampling.robots_url_decision(
                "https://example.com/private/secret",
                sampling._normalize_robots_policy(policy, []),
            )["allowed"]
        )
        self.assertTrue(
            sampling.robots_url_decision(
                "https://example.com/private/public/readme",
                sampling._normalize_robots_policy(policy, []),
            )["allowed"]
        )

    def test_robots_wildcard_fallback_allow_exception_controls_full_coverage(self):
        parsed = parsers.parse_robots(
            """
            User-agent: *
            Disallow: /
            Allow: /products/
            """
        )
        policy = parsers.robots_policy_for_agent(
            parsed,
            sampling.ROBOTS_SAMPLING_AGENT,
        )
        plan = sampling.build_sample_plan(
            "https://example.com",
            [
                "https://example.com/products/widget",
                "https://example.com/pages/about",
            ],
            _NoNetworkFetcher(),
            crawl_mode="full",
            max_pages=10,
            robots_policy=policy,
        )

        self.assertEqual(policy["policy_source"], "wildcard")
        self.assertFalse(parsers.robots_disallows_all(parsed))
        self.assertEqual(
            [row["url"] for row in plan["sample"]],
            [
                "https://example.com/",
                "https://example.com/products/widget",
            ],
        )
        coverage = plan["coverage"]
        self.assertEqual(coverage["excluded_by_robots_count"], 1)
        self.assertEqual(coverage["eligible_url_count"], 2)
        self.assertEqual(
            coverage["robots_policy"]["matching_version"],
            sampling.ROBOTS_MATCHING_VERSION,
        )
        self.assertEqual(
            coverage["robots_policy"]["policy_source"],
            "wildcard",
        )
        self.assertEqual(
            coverage["excluded_robots_by_rule"],
            [
                {
                    "type": "disallow",
                    "value": "/",
                    "normalized_value": "/",
                    "specificity": 1,
                    "excluded_count": 1,
                }
            ],
        )

    def test_robots_wildcards_end_anchor_query_and_allow_tie(self):
        policy = sampling._normalize_robots_policy(
            {
                "agent": sampling.ROBOTS_SAMPLING_AGENT,
                "policy_source": "explicit",
                "selected_group_count": 1,
                "selected_group_indexes": [0],
                "rules": [
                    {"type": "allow", "value": "/page"},
                    {"type": "disallow", "value": "/*.htm"},
                    {"type": "disallow", "value": "/*.ph"},
                    {"type": "disallow", "value": "/*.xls$"},
                    {"type": "disallow", "value": "/*?preview=1$"},
                    {"type": "allow", "value": "/foo"},
                    {"type": "disallow", "value": "/foo*"},
                ],
            },
            [],
        )

        cases = {
            "https://example.com/page.htm": False,
            # /page와 /*.ph의 specificity가 같아 Allow 우선.
            "https://example.com/page.php5": True,
            "https://example.com/report.xls": False,
            # '$'는 query까지 포함한 URL 끝에만 매칭한다.
            "https://example.com/report.xls?download=1": True,
            "https://example.com/article?preview=1": False,
            "https://example.com/article?preview=1&lang=ko": True,
            # 끝의 '*'는 무의미하므로 /foo와 동률, Allow 우선.
            "https://example.com/foobar": True,
        }
        for url, expected in cases.items():
            with self.subTest(url=url):
                self.assertEqual(
                    sampling.robots_url_decision(url, policy)["allowed"],
                    expected,
                )

    def test_robots_matching_is_case_sensitive_and_normalizes_uri_octets(self):
        policy = sampling._normalize_robots_policy(
            {
                "rules": [
                    {"type": "disallow", "value": "/Private"},
                    {"type": "disallow", "value": "/café"},
                    {"type": "disallow", "value": "/docs/%7Eteam"},
                ]
            },
            [],
        )

        self.assertFalse(
            sampling.robots_url_decision(
                "https://example.com/Private/file",
                policy,
            )["allowed"]
        )
        self.assertTrue(
            sampling.robots_url_decision(
                "https://example.com/private/file",
                policy,
            )["allowed"]
        )
        self.assertFalse(
            sampling.robots_url_decision(
                "https://example.com/caf%C3%A9/menu",
                policy,
            )["allowed"]
        )
        self.assertFalse(
            sampling.robots_url_decision(
                "https://example.com/docs/~team/guide",
                policy,
            )["allowed"]
        )

    def test_classification_separates_listing_content_policy_and_other(self):
        cases = {
            "https://example.com/": "main",
            "https://example.com/product/list": "category",
            "https://example.com/product/list2": "category",
            "https://example.com/product/list2.html": "category",
            "https://example.com/product/purchase_list": "category",
            "https://example.com/product/list2?viewMode=view&idx=24": "pdp",
            "https://example.com/product/list.html?cate_no=12": "category",
            "https://example.com/product/detail.html?product_no=31": "pdp",
            "https://example.com/product/detail.html?product_no=31&cate_no=12": "pdp",
            "https://example.com/products/air-cleaner": "pdp",
            "https://example.com/products/refund-kit": "pdp",
            "https://example.com/customer/qna": "board",
            "https://example.com/pages/about-us": "content",
            "https://example.com/doc/manual": "content",
            "https://example.com/pages/privacy-policy": "policy",
            "https://example.com/doc/private": "policy",
            "https://example.com/doc/antiemail": "policy",
            "https://example.com/location/seoul": "other",
        }
        for url, expected in cases.items():
            with self.subTest(url=url):
                self.assertEqual(sampling.classify_url(url), expected)

    def test_shuffled_inputs_are_stable_and_original_fetch_url_is_preserved(self):
        root = "https://example.com"
        signed_original = (
            "http://www.example.com/product/widget"
            "?signature=abc&b=2&a=1#client-fragment"
        )
        sitemap = [
            "https://example.com/news/latest",
            signed_original,
            "https://example.com/category/all",
            "https://example.com/pages/about",
        ]
        extra = [
            "https://example.com/product/widget?a=1&b=2&signature=abc",
        ]

        first = sampling.build_sample(
            root,
            sitemap,
            _NoNetworkFetcher(),
            extra_urls=extra,
        )
        second = sampling.build_sample(
            root,
            list(reversed(sitemap)),
            _NoNetworkFetcher(),
            extra_urls=list(reversed(extra)),
        )

        self.assertEqual(first, second)
        widget = next(row for row in first if "widget" in row["url"])
        # extra_urls source가 canonical-equivalent sitemap보다 우선한다.
        self.assertEqual(widget["selection_source"], "extra_urls")
        self.assertEqual(widget["url"], extra[0])

        original_only = sampling.build_sample(
            root,
            [signed_original],
            _NoNetworkFetcher(),
        )
        preserved = next(row for row in original_only if row["page_type"] == "pdp")
        self.assertEqual(
            preserved["url"],
            signed_original.split("#", 1)[0],
            "canonical identity를 실제 fetch URL로 덮어쓰면 안 된다",
        )

    def test_reused_homepage_always_enriches_partial_sitemap(self):
        sitemap = ["https://example.com/product/list2"]
        homepage = _root_result(
            """
            <html><body>
              <a href="/product/42">상품</a>
              <a href="/pages/about-us">브랜드</a>
              <a href="/pages/privacy-policy">개인정보</a>
              <a href="https://outside.example.net/about">외부</a>
            </body></html>
            """
        )

        plan = sampling.build_sample_plan(
            "https://example.com",
            sitemap,
            _NoNetworkFetcher(),
            root_result=homepage,
        )
        by_type = {row["page_type"]: row for row in plan["sample"]}

        self.assertEqual(by_type["category"]["selection_source"], "sitemap")
        self.assertEqual(by_type["pdp"]["selection_source"], "homepage_links")
        self.assertEqual(by_type["content"]["selection_source"], "homepage_links")
        self.assertEqual(by_type["policy"]["selection_source"], "homepage_links")
        self.assertEqual(plan["coverage"]["excluded_external_count"], 1)

    def test_representative_mode_round_robins_all_supported_types(self):
        urls = [
            "https://example.com/product/1",
            "https://example.com/product/list2",
            "https://example.com/news/launch",
            "https://example.com/pages/about",
            "https://example.com/pages/privacy",
            "https://example.com/location/seoul",
        ]

        plan = sampling.build_sample_plan(
            "https://example.com",
            urls,
            _NoNetworkFetcher(),
            max_pages=7,
        )

        self.assertEqual(
            {row["page_type"] for row in plan["sample"]},
            set(sampling.PAGE_TYPES),
        )
        self.assertEqual(plan["coverage"]["mode"], "representative")
        self.assertFalse(plan["coverage"]["truncated"])

    def test_representative_mode_diversifies_top_level_sections_within_type(self):
        urls = [
            "https://example.com/customer/guide",
            "https://example.com/customer/rental",
            "https://example.com/customer/sns",
            "https://example.com/doc/manual",
        ]
        plan = sampling.build_sample_plan(
            "https://example.com",
            urls,
            _NoNetworkFetcher(),
            max_pages=4,
        )
        content_urls = [
            row["url"]
            for row in plan["sample"]
            if row["page_type"] == "content"
        ]

        self.assertEqual(len(content_urls), 3)
        self.assertTrue(any("/customer/" in url for url in content_urls))
        self.assertTrue(any("/doc/" in url for url in content_urls))

    def test_representative_mode_dedupes_query_variants_of_same_board(self):
        urls = [
            "https://example.com/board/event",
            "https://example.com/board/event?status=end",
            "https://example.com/board/faq",
            "https://example.com/board/inquiry",
            "https://example.com/board/notice",
        ]
        plan = sampling.build_sample_plan(
            "https://example.com",
            urls,
            _NoNetworkFetcher(),
            max_pages=4,
        )
        board_urls = [
            row["url"]
            for row in plan["sample"]
            if row["page_type"] == "board"
        ]

        self.assertEqual(len(board_urls), 3)
        self.assertEqual(
            sum("/board/event" in url for url in board_urls),
            1,
            "동일 게시판의 query 변형이 대표 슬롯을 중복 소비하면 안 된다",
        )
        self.assertEqual(
            len({url.split("?", 1)[0] for url in board_urls}),
            3,
        )

    def test_full_mode_is_explicitly_capped_and_reports_coverage(self):
        urls = [
            "https://example.com/product/2",
            "https://example.com/product/1",
            "https://example.com/pages/about",
            "https://example.com/private/hidden",
            "https://outside.example.net/product/3",
        ]

        with self.assertRaisesRegex(ValueError, "explicit max_pages cap"):
            sampling.build_sample_plan(
                "https://example.com",
                urls,
                _NoNetworkFetcher(),
                crawl_mode="full",
            )

        plan = sampling.build_sample_plan(
            "https://example.com",
            list(reversed(urls)),
            _NoNetworkFetcher(),
            robots_disallow_prefixes=["/private"],
            crawl_mode="full",
            max_pages=3,
        )
        sample = plan["sample"]
        coverage = plan["coverage"]

        self.assertEqual(len(sample), 3)
        self.assertEqual(
            sum(row["page_type"] == "pdp" for row in sample),
            1,
            "cap 안에서도 full은 template dedupe 없이 후보를 고려하되 URL 순으로 자른다",
        )
        self.assertEqual(coverage["mode"], "capped_full")
        self.assertEqual(coverage["discovered_url_count"], 5)
        self.assertEqual(coverage["eligible_url_count"], 4)
        self.assertEqual(coverage["sampled_page_count"], 3)
        self.assertEqual(coverage["excluded_by_robots_count"], 1)
        self.assertEqual(
            coverage["robots_policy"]["policy_source"],
            "legacy_disallow_prefixes",
        )
        self.assertEqual(
            coverage["robots_policy"]["rules"][0]["normalized_value"],
            "/private",
        )
        self.assertEqual(coverage["excluded_external_count"], 1)
        self.assertTrue(coverage["truncated"])
        self.assertTrue(coverage["truncated_by_cap"])
        self.assertTrue(coverage["cap_reached"])
        self.assertEqual(
            coverage["counts_by_type"]["pdp"]["eligible"],
            2,
        )
        self.assertFalse(
            any("/private/" in row["url"] for row in sample)
        )


if __name__ == "__main__":
    unittest.main()
