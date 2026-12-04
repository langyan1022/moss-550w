"""Shared MOSS test utilities safe against Windows Hyper-V / WinNAT excluded TCP port ranges."""
from __future__ import annotations

from contextlib import closing
import socket
from types import SimpleNamespace

from browser_lab import BrowserServer, ROOT, confirm_muted_edge, open_browser

WINDOWS_EXCLUDED_PORT_RANGE = range(18221, 18322)


def local_test_transport(peer: str = "127.0.0.1", listener: str = "127.0.0.1"):
    """Provide TCP endpoints for aiohttp request fixtures that lack a socket."""
    endpoints = {"peername": (peer, 30000), "sockname": (listener, 0)}
    return SimpleNamespace(get_extra_info=endpoints.get)


def safe_free_port(host: str = "127.0.0.1") -> int:
    """Bind an OS-assigned ephemeral TCP port, skipping the reserved 18221-18321 range."""
    for _ in range(32):
        with closing(socket.socket(socket.AF_INET, socket.SOCK_STREAM)) as sock:
            sock.bind((host, 0))
            port = int(sock.getsockname()[1])
            if port not in WINDOWS_EXCLUDED_PORT_RANGE:
                return port
    raise OSError("No TCP port outside the reserved range was available")


__all__ = [
    "BrowserServer",
    "ROOT",
    "WINDOWS_EXCLUDED_PORT_RANGE",
    "confirm_muted_edge",
    "local_test_transport",
    "open_browser",
    "safe_free_port",
]
