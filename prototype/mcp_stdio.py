import asyncio
from contextlib import asynccontextmanager
import ipaddress
from pathlib import Path
import socket
from urllib.parse import urlsplit

from mcp_modern import ACTIVE_MCP_DEADLINE, resolve_headers


ROOT = Path(__file__).resolve().parent


def _is_blocked_ip(ip) -> bool:
    """Reject link-local (169.254.x.x / fe80::), site-local (fec0::), CGNAT, multicast, unspecified, reserved, and tunneled internals."""
    mapped = getattr(ip, "ipv4_mapped", None)
    if mapped is not None:
        return _is_blocked_ip(mapped)
    sixtofour = getattr(ip, "sixtofour", None)
    if sixtofour is not None:
        return _is_blocked_ip(sixtofour) or sixtofour.is_private or sixtofour.is_loopback
    teredo = getattr(ip, "teredo", None)
    if teredo is not None:
        return any(_is_blocked_ip(t) or t.is_private or t.is_loopback for t in teredo)
    if getattr(ip, "version", 0) == 6 and ip.packed[:12] in (
        b"\x00\x64\xff\x9b" + b"\x00" * 8,
        b"\x00\x64\xff\x9b\x00\x01" + b"\x00" * 6,
    ):
        v4 = ipaddress.IPv4Address(ip.packed[12:])
        return _is_blocked_ip(v4) or v4.is_private or v4.is_loopback
    if ip.is_link_local or ip.is_multicast or ip.is_unspecified or getattr(ip, "is_site_local", False):
        return True
    if ip.is_loopback:
        return False
    if ip.is_reserved:
        return True
    return not ip.is_private and not ip.is_global


def _parse_mcp_http_url(url: str) -> tuple[str, str, str, object | None]:
    clean = str(url or "").strip()
    if not clean:
        raise ValueError("MCP HTTP 地址必须是合法的 http:// 或 https:// URL。")
    parts = urlsplit(clean)
    if parts.scheme not in {"http", "https"} or not parts.hostname:
        raise ValueError("MCP HTTP 服务地址必须是合法的 http:// 或 https:// URL。")
    if parts.username or parts.password:
        raise ValueError("地址不允许内嵌用户名或密码凭据。")
    host = parts.hostname.strip().lower().rstrip(".")
    if "%" in host:
        raise ValueError("安全策略禁止包含网段作用域标识 (%) 的主机地址。")
    ip_literal = None
    try:
        ip_literal = ipaddress.ip_address(host)
    except ValueError:
        ip_literal = None
    if ip_literal is not None and _is_blocked_ip(ip_literal):
        raise ValueError("安全策略禁止访问链路本地（如 169.254.x.x）、多播、CGNAT 或未指定网段地址。")
    return clean, parts.scheme, host, ip_literal


def _finalize_mcp_http_target(
    clean: str,
    scheme: str,
    host: str,
    ip_literal,
    resolved_ips: list | None,
    *,
    allow_remote: bool,
    require_resolved: bool,
) -> tuple[str, str, str | None]:
    is_loopback = host in {"localhost", "127.0.0.1", "::1"} or host.endswith(".localhost")
    is_lan = False
    pinned_ip: str | None = None
    if ip_literal is not None:
        is_lan = (ip_literal.is_private or ip_literal.is_loopback) and not (
            getattr(ip_literal, "sixtofour", None) is not None or getattr(ip_literal, "teredo", None) is not None
        )
        pinned_ip = str(ip_literal)
    elif not is_loopback:
        if resolved_ips:
            for rip in resolved_ips:
                if _is_blocked_ip(rip):
                    raise ValueError("安全策略禁止域名解析到链路本地（如 169.254.x.x）、CGNAT 或保留网段地址。")
            is_lan = all(rip.is_private or rip.is_loopback for rip in resolved_ips)
            pinned_ip = str(resolved_ips[0])
        elif require_resolved:
            raise ValueError("无法解析目标服务域名，拒绝未验证的外部请求。")
        elif host.endswith(".local"):
            is_lan = True
        else:
            raise ValueError("无法解析非 .local 目标域名，拒绝保存未验证地址。")
    if not is_loopback and not is_lan:
        if not allow_remote:
            raise ValueError("外部 MCP 服务默认仅允许本机/局域网地址；如需连接公网 HTTPS 请开启 allow_remote。")
        if scheme != "https":
            raise ValueError("公网远程 MCP 服务必须使用 https://。")
    return clean, host, pinned_ip


def resolve_mcp_http_target(
    url: str, *, allow_remote: bool = False, require_resolved: bool = True
) -> tuple[str, str, str | None]:
    """Validate Streamable HTTP MCP URL and return (clean_url, hostname, pinned_ip)."""
    clean, scheme, host, ip_literal = _parse_mcp_http_url(url)
    resolved_ips: list | None = None
    if ip_literal is None and host not in {"localhost", "127.0.0.1", "::1"} and not host.endswith(".localhost"):
        try:
            addrs = []
            for info in socket.getaddrinfo(host, None):
                addr = info[4][0].split("%", 1)[0]
                addrs.append(ipaddress.ip_address(addr))
            resolved_ips = addrs or None
        except (OSError, ValueError):
            resolved_ips = None
    return _finalize_mcp_http_target(
        clean, scheme, host, ip_literal, resolved_ips,
        allow_remote=allow_remote, require_resolved=require_resolved,
    )


def validate_mcp_http_url(url: str, *, allow_remote: bool = False, require_resolved: bool = True) -> str:
    """Validate Streamable HTTP MCP URL against loopback/LAN defaults, SSRF, and safe public HTTPS."""
    clean, _, _ = resolve_mcp_http_target(url, allow_remote=allow_remote, require_resolved=require_resolved)
    return clean


async def aresolve_mcp_http_target(
    url: str, *, allow_remote: bool = False, require_resolved: bool = True
) -> tuple[str, str, str | None]:
    """Async variant of resolve_mcp_http_target returning (clean_url, hostname, pinned_ip)."""
    clean, scheme, host, ip_literal = _parse_mcp_http_url(url)
    resolved_ips: list | None = None
    if ip_literal is None and host not in {"localhost", "127.0.0.1", "::1"} and not host.endswith(".localhost"):
        try:
            infos = await asyncio.get_running_loop().getaddrinfo(host, None)
            addrs = [ipaddress.ip_address(info[4][0].split("%", 1)[0]) for info in infos]
            resolved_ips = addrs or None
        except (OSError, ValueError):
            resolved_ips = None
    return _finalize_mcp_http_target(
        clean, scheme, host, ip_literal, resolved_ips,
        allow_remote=allow_remote, require_resolved=require_resolved,
    )


async def avalidate_mcp_http_url(url: str, *, allow_remote: bool = False, require_resolved: bool = True) -> str:
    """Async variant of validate_mcp_http_url using loop.getaddrinfo to avoid blocking the event loop."""
    clean, _, _ = await aresolve_mcp_http_target(url, allow_remote=allow_remote, require_resolved=require_resolved)
    return clean


@asynccontextmanager
async def _mcp_session(channels, *, expected_name=None, elicitation_callback=None, experimental_task_handlers=None):
    from mcp import ClientSession

    read_stream, write_stream = channels[0], channels[1]
    async with ClientSession(
        read_stream,
        write_stream,
        elicitation_callback=elicitation_callback,
        experimental_task_handlers=experimental_task_handlers,
    ) as session:
        ready = await session.initialize()
        if expected_name and ready.serverInfo.name != expected_name:
            raise ValueError("MCP 服务身份不一致")
        yield session


@asynccontextmanager
async def connect_stdio(
    command,
    args,
    *,
    cwd=ROOT,
    timeout=9,
    expected_name=None,
    elicitation_callback=None,
    experimental_task_handlers=None,
):
    from mcp import StdioServerParameters
    from mcp.client.stdio import stdio_client

    params = StdioServerParameters(
        command=command,
        args=args,
        cwd=cwd,
        env={
            "PYTHONUTF8": "1",
            "PYTHONUNBUFFERED": "1",
            "PYTHONIOENCODING": "utf-8",
            "PYTHONDONTWRITEBYTECODE": "1",
        },
    )
    deadline = asyncio.timeout(float(timeout))
    dl_tok = ACTIVE_MCP_DEADLINE.set(deadline)
    try:
        async with deadline, stdio_client(params) as channels:
            async with _mcp_session(
                channels,
                expected_name=expected_name,
                elicitation_callback=elicitation_callback,
                experimental_task_handlers=experimental_task_handlers,
            ) as session:
                yield session
    except Exception as error:
        if deadline.expired() and not isinstance(error, TimeoutError):
            # SDK 关闭进程组时可能把已触发的超时包进异常组。
            raise TimeoutError("MCP 到达调用时限") from error
        raise
    finally:
        ACTIVE_MCP_DEADLINE.reset(dl_tok)


@asynccontextmanager
async def connect_streamable_http(
    url,
    *,
    headers=None,
    timeout=15,
    expected_name=None,
    allow_remote=False,
    elicitation_callback=None,
    experimental_task_handlers=None,
):
    import httpx
    from mcp.client.streamable_http import streamable_http_client

    clean_url, orig_host, pinned_ip = await aresolve_mcp_http_target(url, allow_remote=allow_remote)
    hdrs = resolve_headers(headers)
    deadline = asyncio.timeout(float(timeout))
    dl_tok = ACTIVE_MCP_DEADLINE.set(deadline)

    class _PinnedAsyncTransport(httpx.AsyncHTTPTransport):
        def __init__(self, expected_host: str, resolved_ip: str | None, **kw):
            super().__init__(**kw)
            self._expected_host = expected_host.strip("[]").lower().rstrip(".")
            self._pinned_ip = resolved_ip

        async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
            req_host = (request.url.host or "").strip("[]").lower().rstrip(".")
            if req_host != self._expected_host:
                raise ValueError(f"MCP HTTP 客户端拒绝非预期主机请求: {req_host}")
            if self._pinned_ip and req_host != self._pinned_ip.lower():
                req_hdrs = request.headers.copy()
                if "host" not in req_hdrs:
                    port_part = f":{request.url.port}" if request.url.port else ""
                    req_hdrs["host"] = f"{self._expected_host}{port_part}"
                ext = dict(request.extensions)
                ext["sni_hostname"] = self._expected_host
                pinned_req = httpx.Request(
                    method=request.method,
                    url=request.url.copy_with(host=self._pinned_ip),
                    headers=req_hdrs,
                    stream=request.stream,
                    extensions=ext,
                )
                return await super().handle_async_request(pinned_req)
            return await super().handle_async_request(request)

    try:
        async with deadline:
            async with httpx.AsyncClient(
                headers=hdrs,
                timeout=httpx.Timeout(min(float(timeout), 30.0), read=max(30.0, float(timeout) * 2)),
                follow_redirects=False,
                trust_env=False,
                transport=_PinnedAsyncTransport(orig_host, pinned_ip, trust_env=False),
            ) as http_client:
                async with streamable_http_client(clean_url, http_client=http_client) as channels:
                    async with _mcp_session(
                        channels,
                        expected_name=expected_name,
                        elicitation_callback=elicitation_callback,
                        experimental_task_handlers=experimental_task_handlers,
                    ) as session:
                        yield session
    except Exception as error:
        if deadline.expired() and not isinstance(error, TimeoutError):
            raise TimeoutError("Streamable HTTP MCP 到达调用时限") from error
        raise
    finally:
        ACTIVE_MCP_DEADLINE.reset(dl_tok)
