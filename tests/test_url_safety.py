"""고객이 넣은 주소는 외부 입력이다. 내부망·로컬·메타데이터 주소로 나가면 안 된다. 네트워크 없이 시험."""
from __future__ import annotations

import socket
import unittest
from unittest import mock

import requests

from common.url_safety import is_public_http_url


def _addrinfo(*ips):
    return lambda host, port, *a, **k: [
        (socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port or 0))
        for ip in ips
    ]


class IsPublicHttpUrlTests(unittest.TestCase):
    def check(self, url, ips=("93.184.216.34",)):
        with mock.patch("common.url_safety.socket.getaddrinfo", side_effect=_addrinfo(*ips)):
            return is_public_http_url(url)

    def test_public_https_and_http_ok(self):
        self.assertTrue(self.check("https://clinic.example.com/path"))
        self.assertTrue(self.check("http://clinic.example.com"))
        self.assertFalse(self.check("blog.naver.com/abc"))  # scheme 없음은 거절

    def test_rejects_non_http_schemes(self):
        for url in ("file:///etc/passwd", "ftp://a.example.com", "gopher://a.example.com", "javascript:alert(1)", "", "   "):
            self.assertFalse(self.check(url), url)

    def test_rejects_ipv4_private_loopback_linklocal_metadata(self):
        for ip in ("127.0.0.1", "10.0.0.5", "172.16.3.4", "192.168.0.10", "169.254.169.254", "0.0.0.0", "100.64.0.1"):
            self.assertFalse(is_public_http_url(f"http://{ip}/"), ip)

    def test_rejects_ipv6_private_loopback_linklocal_mapped(self):
        for host in ("[::1]", "[fe80::1]", "[fc00::1]", "[fd12:3456::1]", "[::ffff:127.0.0.1]", "[::ffff:169.254.169.254]", "[::]"):
            self.assertFalse(is_public_http_url(f"http://{host}/"), host)

    def test_rejects_localhost_names_without_dns(self):
        with mock.patch("common.url_safety.socket.getaddrinfo", side_effect=AssertionError("DNS must not be needed")):
            for host in ("localhost", "LOCALHOST", "foo.localhost", "db.internal", "printer.local"):
                self.assertFalse(is_public_http_url(f"http://{host}/"), host)

    def test_rejects_hostname_resolving_to_private(self):
        self.assertFalse(self.check("https://evil.example.com", ips=("10.1.2.3",)))
        self.assertFalse(self.check("https://evil.example.com", ips=("169.254.169.254",)))
        self.assertFalse(self.check("https://evil.example.com", ips=("93.184.216.34", "127.0.0.1")))  # 하나라도 사설이면 거절
        self.assertFalse(self.check("https://evil.example.com", ips=("::1",)))

    def test_unresolvable_host_is_rejected(self):
        with mock.patch("common.url_safety.socket.getaddrinfo", side_effect=socket.gaierror("nx")):
            self.assertFalse(is_public_http_url("https://nope.example.invalid"))

    def test_rejects_numeric_host_forms_that_resolve_private(self):
        # 정수·16진 표기는 DNS 해석기가 127.0.0.1 로 바꿔 준다.
        self.assertFalse(self.check("http://2130706433/", ips=("127.0.0.1",)))
        self.assertFalse(self.check("http://0x7f000001/", ips=("127.0.0.1",)))

    def test_rejects_userinfo_tricks_and_missing_host(self):
        self.assertFalse(self.check("http:///path"))
        self.assertFalse(self.check("http://user:pw@127.0.0.1/"))


class FetcherGuardTests(unittest.TestCase):
    """Fetcher(public_only=True): 첫 요청과 모든 리다이렉트 hop 을 막는다."""

    def _fetcher(self):
        from tech_audit.fetch import Fetcher

        return Fetcher(retries=0, delay=0, public_only=True)

    def test_blocks_private_initial_url_without_sending(self):
        f = self._fetcher()
        with mock.patch("common.url_safety.socket.getaddrinfo", side_effect=_addrinfo("93.184.216.34")), \
                mock.patch.object(requests.adapters.HTTPAdapter, "send") as send:
            res = f.get("http://169.254.169.254/latest/meta-data/")
        send.assert_not_called()
        self.assertFalse(res["ok"])
        self.assertIn("UnsafeUrl", res["error"])

    def test_blocks_redirect_to_private_address(self):
        f = self._fetcher()

        def fake_send(adapter_self, request, **kw):
            resp = requests.Response()
            resp.url = request.url
            resp.request = request
            if request.url.startswith("http://public.example.com"):
                resp.status_code = 302
                resp.headers["Location"] = "http://169.254.169.254/latest/meta-data/"
            else:
                resp.status_code = 200
                resp._content = b"SECRET"
            return resp

        sent = []
        def spy(adapter_self, request, **kw):
            sent.append(request.url)
            return fake_send(adapter_self, request, **kw)

        with mock.patch("common.url_safety.socket.getaddrinfo", side_effect=_addrinfo("93.184.216.34")), \
                mock.patch.object(requests.adapters.HTTPAdapter, "send", spy):
            res = f.get("http://public.example.com/")
        self.assertEqual(sent, ["http://public.example.com/"])
        self.assertFalse(res["ok"])
        self.assertIsNone(res["content"])

    def test_default_fetcher_is_unchanged_and_env_enables_guard(self):
        from tech_audit.fetch import Fetcher

        self.assertFalse(Fetcher(retries=0, delay=0).public_only)
        with mock.patch.dict("os.environ", {"SITE_AUDIT_PUBLIC_ONLY": "1"}):
            self.assertTrue(Fetcher(retries=0, delay=0).public_only)


if __name__ == "__main__":
    unittest.main()
