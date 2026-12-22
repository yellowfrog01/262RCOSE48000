"""전체 시험의 하위 Python 프로세스에 자동으로 실린다. 루프백 밖 연결과 claude CLI 를 막고 기록한다."""
import os
import socket
import subprocess

_LOG = os.environ.get("CLINIC_E2E_VIOLATIONS", "")


def _record(what):
    if _LOG:
        with open(_LOG, "a", encoding="utf-8") as handle:
            handle.write(f"python:{what}\n")


_connect = socket.socket.connect


def connect(self, address):
    host = address[0] if isinstance(address, tuple) else ""
    if self.family in (socket.AF_INET, socket.AF_INET6) and host not in ("127.0.0.1", "::1", "localhost"):
        _record(f"connect {host}")
        raise OSError(f"E2E: 외부 연결 차단 {host}")
    return _connect(self, address)


socket.socket.connect = connect

_popen_init = subprocess.Popen.__init__


def popen_init(self, args, *a, **kw):
    first = args if isinstance(args, str) else (args[0] if args else "")
    if os.path.basename(str(first).split(" ")[0]) == "claude":
        _record("claude cli")
        raise OSError("E2E: claude CLI 차단")
    return _popen_init(self, args, *a, **kw)


subprocess.Popen.__init__ = popen_init
