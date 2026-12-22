"""고객이 입력한 주소로 서버가 나가도 되는지 판정한다(SSRF 방어).

http/https 만, 공인 IP 로만 해석되는 호스트만 허용한다. localhost·사설망·링크 로컬
(클라우드 메타데이터 169.254.169.254 포함)·IPv4 매핑 IPv6 는 거절한다.
DNS 를 확인 시점에 한 번 풀기 때문에 요청 시점의 재바인딩까지 막지는 못한다.
"""
from __future__ import annotations

import ipaddress
import socket
from typing import Union
from urllib.parse import urlparse

_BLOCKED_SUFFIXES = (".localhost", ".local", ".internal", ".localdomain", ".home.arpa")
_BLOCKED_NAMES = {"localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback"}

IP = Union[ipaddress.IPv4Address, ipaddress.IPv6Address]


def _is_public_ip(ip: IP) -> bool:
    if isinstance(ip, ipaddress.IPv6Address):
        mapped = ip.ipv4_mapped or getattr(ip, "sixtofour", None)
        if mapped is not None:
            return _is_public_ip(mapped)
    return bool(ip.is_global) and not (ip.is_multicast or ip.is_loopback or ip.is_link_local or ip.is_private)


def is_public_http_url(url: str) -> bool:
    raw = str(url or "").strip()
    if not raw:
        return False
    try:
        parsed = urlparse(raw)
        host = (parsed.hostname or "").strip().lower().rstrip(".")
        port = parsed.port
    except ValueError:
        return False
    if parsed.scheme not in {"http", "https"} or not host or parsed.username or parsed.password:
        return False
    if host in _BLOCKED_NAMES or host.endswith(_BLOCKED_SUFFIXES):
        return False
    try:
        return _is_public_ip(ipaddress.ip_address(host))
    except ValueError:
        pass  # 이름 — 아래에서 해석
    try:
        infos = socket.getaddrinfo(host, port or (443 if parsed.scheme == "https" else 80), type=socket.SOCK_STREAM)
    except (OSError, UnicodeError):
        return False
    if not infos:
        return False
    for info in infos:
        try:
            ip = ipaddress.ip_address(info[4][0].split("%", 1)[0])
        except ValueError:
            return False
        if not _is_public_ip(ip):
            return False
    return True
