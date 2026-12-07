#!/usr/bin/env python3
"""Zero-intrusion same-origin development proxy for MOSS 550W WE2 FUI console.

Serves F:\\moss\\agent-lab\\prototype\\fui-we2\\ statically while transparently
proxying backend HTTP, SSE (zero-buffered), Range media, and WebSocket endpoints
to the running MOSS 550W backend (default http://127.0.0.1:18221).
"""
from __future__ import annotations

import argparse
import asyncio
import mimetypes
import sys
from pathlib import Path
from urllib.parse import urlsplit

import aiohttp
from aiohttp import web
from multidict import CIMultiDict

ROOT = Path(__file__).resolve().parent

PROXY_PREFIXES = (
    "/api/",
    "/ws/",
    "/media/",
    "/fui/",
    "/fui-core/",
    "/drafts/",
    "/conversation-assets/",
    "/static/",
)
PROXY_EXACT = frozenset({
    "/api",
    "/ws",
    "/conversation/runtime-log",
})

HOP_BY_HOP = frozenset({
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
})

SSE_PATHS = frozenset({
    "/api/events",
    "/api/runtime-log/stream",
    "/conversation/runtime-log",
})

MUTATING_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})

# Guard against broken Windows registry MIME mappings for ES modules / fonts / SVG.
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("image/svg+xml", ".svg")
mimetypes.add_type("font/woff2", ".woff2")
mimetypes.add_type("application/json", ".json")
mimetypes.add_type("text/html", ".html")

EXPLICIT_MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
}


def _should_proxy(path: str) -> bool:
    return path in PROXY_EXACT or path.startswith(PROXY_PREFIXES)


def _rewrite_referer(raw_referer: str, backend_origin: str) -> str:
    try:
        parts = urlsplit(raw_referer)
        suffix = parts.path or "/"
        if parts.query:
            suffix += f"?{parts.query}"
        return f"{backend_origin}{suffix}"
    except ValueError:
        return f"{backend_origin}/"


def _build_forward_headers(
    request: web.Request,
    *,
    backend_netloc: str,
    backend_origin: str,
    for_ws: bool = False,
) -> CIMultiDict[str]:
    headers: CIMultiDict[str] = CIMultiDict()
    skip = HOP_BY_HOP | {"host", "origin", "referer", "content-length"}
    if for_ws:
        skip = skip | {
            "sec-websocket-key",
            "sec-websocket-version",
            "sec-websocket-extensions",
            "sec-websocket-protocol",
        }
    for key, value in request.headers.items():
        if key.lower() in skip:
            continue
        headers.add(key, value)

    headers["Host"] = backend_netloc
    if for_ws or "Origin" in request.headers or request.method in MUTATING_METHODS:
        headers["Origin"] = backend_origin
    if "Referer" in request.headers:
        headers["Referer"] = _rewrite_referer(request.headers["Referer"], backend_origin)
    return headers


def _copy_response_headers(
    upstream_headers: aiohttp.typedefs.LooseHeaders,
    *,
    is_sse: bool = False,
) -> CIMultiDict[str]:
    out: CIMultiDict[str] = CIMultiDict()
    skip = set(HOP_BY_HOP)
    if is_sse:
        skip.update({"content-length", "content-encoding"})
    for key, value in upstream_headers.items():
        if key.lower() in skip:
            continue
        out.add(key, value)
    if is_sse:
        out["Cache-Control"] = "no-cache"
        out["X-Accel-Buffering"] = "no"
    return out


def _backend_unavailable(backend_origin: str, detail: str = "") -> web.Response:
    payload = {
        "ok": False,
        "error": f"MOSS 后端暂不可达 ({backend_origin})",
        "backend": backend_origin,
    }
    if detail:
        payload["detail"] = detail
    return web.json_response(payload, status=503, headers={"Cache-Control": "no-store"})


async def _proxy_websocket(
    request: web.Request,
    *,
    session: aiohttp.ClientSession,
    backend_ws_origin: str,
    backend_netloc: str,
    backend_origin: str,
) -> web.StreamResponse:
    upstream_url = f"{backend_ws_origin}{request.rel_url.path_qs}"
    fwd_headers = _build_forward_headers(
        request,
        backend_netloc=backend_netloc,
        backend_origin=backend_origin,
        for_ws=True,
    )
    raw_protos = request.headers.get("Sec-WebSocket-Protocol", "")
    protocols = tuple(p.strip() for p in raw_protos.split(",") if p.strip())

    try:
        upstream_ws = await session.ws_connect(
            upstream_url,
            headers=fwd_headers,
            protocols=protocols,
            heartbeat=25.0,
            max_msg_size=4 * 1024 * 1024,
            autoclose=False,
            autoping=True,
        )
    except aiohttp.WSServerHandshakeError as exc:
        return web.json_response(
            {"ok": False, "error": f"WebSocket 上游握手被拒绝 (HTTP {exc.status})"},
            status=exc.status or 502,
            headers={"Cache-Control": "no-store"},
        )
    except (aiohttp.ClientError, OSError, TimeoutError) as exc:
        return _backend_unavailable(backend_origin, str(exc))

    chosen_proto = upstream_ws.protocol
    server_ws = web.WebSocketResponse(
        protocols=(chosen_proto,) if chosen_proto else (),
        heartbeat=25.0,
        max_msg_size=4 * 1024 * 1024,
        autoclose=False,
        autoping=True,
    )
    await server_ws.prepare(request)

    async def pipe(src, dst):
        try:
            async for msg in src:
                if msg.type == aiohttp.WSMsgType.TEXT:
                    await dst.send_str(msg.data)
                elif msg.type == aiohttp.WSMsgType.BINARY:
                    await dst.send_bytes(msg.data)
                elif msg.type == aiohttp.WSMsgType.CLOSE:
                    if not dst.closed:
                        await dst.close(code=msg.data or 1000, message=msg.extra or b"")
                    break
                elif msg.type == aiohttp.WSMsgType.ERROR:
                    break
        except (ConnectionError, aiohttp.ClientError, RuntimeError, asyncio.CancelledError):
            pass

    t_up = asyncio.create_task(pipe(server_ws, upstream_ws))
    t_dn = asyncio.create_task(pipe(upstream_ws, server_ws))
    try:
        done, pending = await asyncio.wait({t_up, t_dn}, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        await asyncio.gather(*done, *pending, return_exceptions=True)
    finally:
        if not upstream_ws.closed:
            await upstream_ws.close()
        if not server_ws.closed:
            await server_ws.close()
    return server_ws


async def _proxy_http(
    request: web.Request,
    *,
    session: aiohttp.ClientSession,
    backend_origin: str,
    backend_netloc: str,
    upstream_path_qs: str | None = None,
) -> web.StreamResponse:
    target_path_qs = upstream_path_qs if upstream_path_qs is not None else request.rel_url.path_qs
    upstream_url = f"{backend_origin}{target_path_qs}"
    fwd_headers = _build_forward_headers(
        request,
        backend_netloc=backend_netloc,
        backend_origin=backend_origin,
        for_ws=False,
    )

    body: bytes | None = None
    if request.can_read_body:
        body = await request.read()

    expect_sse = (
        request.path in SSE_PATHS
        or "text/event-stream" in request.headers.get("Accept", "").lower()
    )
    timeout = (
        aiohttp.ClientTimeout(total=None, sock_connect=5, sock_read=None)
        if expect_sse
        else aiohttp.ClientTimeout(total=180, sock_connect=5)
    )

    try:
        upstream = await session.request(
            request.method,
            upstream_url,
            headers=fwd_headers,
            data=body,
            allow_redirects=False,
            auto_decompress=False,
            timeout=timeout,
        )
    except (aiohttp.ClientError, OSError, TimeoutError) as exc:
        return _backend_unavailable(backend_origin, str(exc))

    try:
        content_type = upstream.headers.get("Content-Type", "").lower()
        is_sse = expect_sse or "text/event-stream" in content_type
        resp_headers = _copy_response_headers(upstream.headers, is_sse=is_sse)

        if is_sse:
            resp = web.StreamResponse(status=upstream.status, headers=resp_headers)
            await resp.prepare(request)
            try:
                async for chunk in upstream.content.iter_any():
                    if chunk:
                        await resp.write(chunk)
            except (ConnectionError, aiohttp.ClientError, asyncio.CancelledError):
                pass
            return resp

        if request.method == "HEAD" or upstream.status in {204, 304}:
            return web.Response(status=upstream.status, headers=resp_headers)

        resp = web.StreamResponse(status=upstream.status, headers=resp_headers)
        await resp.prepare(request)
        try:
            async for chunk in upstream.content.iter_chunked(65536):
                if chunk:
                    await resp.write(chunk)
        except (ConnectionError, aiohttp.ClientError, asyncio.CancelledError):
            pass
        return resp
    finally:
        upstream.release()


def _resolve_static(rel_path: str) -> Path | None:
    clean = rel_path.lstrip("/")
    if clean == "":
        target = ROOT / "index.html"
    elif clean in {"wall", "wall/"}:
        target = ROOT / "wall.html"
    else:
        target = (ROOT / clean).resolve()
        try:
            if not target.is_relative_to(ROOT):
                return None
        except ValueError:
            return None
        if target.is_dir():
            target = target / "index.html"
    return target if target.is_file() else None


def _serve_static(request: web.Request) -> web.StreamResponse:
    if request.method not in {"GET", "HEAD"}:
        return web.json_response({"error": "Method not allowed"}, status=405)
    target = _resolve_static(request.path)
    if target is None:
        return web.json_response({"error": "Not found", "path": request.path}, status=404)
    headers = {"Cache-Control": "no-cache"}
    explicit = EXPLICIT_MIME.get(target.suffix.lower())
    if explicit:
        headers["Content-Type"] = explicit
    return web.FileResponse(target, headers=headers)


def create_app(*, backend: str = "http://127.0.0.1:18221") -> web.Application:
    parsed = urlsplit(backend.rstrip("/"))
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError(f"Invalid --backend URL: {backend!r}")
    backend_scheme = parsed.scheme
    backend_netloc = parsed.netloc
    backend_origin = f"{backend_scheme}://{backend_netloc}"
    backend_ws_origin = f"{'wss' if backend_scheme == 'https' else 'ws'}://{backend_netloc}"

    app = web.Application(client_max_size=32 * 1024 * 1024)
    app["backend_origin"] = backend_origin

    async def on_startup(application: web.Application) -> None:
        connector = aiohttp.TCPConnector(limit=64, force_close=False)
        application["proxy_session"] = aiohttp.ClientSession(
            connector=connector,
            cookie_jar=aiohttp.DummyCookieJar(),
            auto_decompress=False,
        )

    async def on_cleanup(application: web.Application) -> None:
        sess = application.get("proxy_session")
        if sess is not None:
            await sess.close()

    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)

    async def dispatch(request: web.Request) -> web.StreamResponse:
        if request.path == "/we2-stage/moss-view.js":
            if request.method not in {"GET", "HEAD"}:
                return web.json_response({"error": "Method not allowed"}, status=405)
            session: aiohttp.ClientSession = request.app["proxy_session"]
            qs = f"?{request.query_string}" if request.query_string else ""
            return await _proxy_http(
                request,
                session=session,
                backend_origin=backend_origin,
                backend_netloc=backend_netloc,
                upstream_path_qs=f"/conversation-assets/moss-view.js{qs}",
            )
        if request.path == "/we2-stage/moss-render.js":
            if request.method not in {"GET", "HEAD"}:
                return web.json_response({"error": "Method not allowed"}, status=405)
            worker_file = ROOT / "js" / "we2-stage-reveal-worker.js"
            if not worker_file.is_file():
                return web.json_response({"error": "Not found", "path": request.path}, status=404)
            return web.FileResponse(
                worker_file,
                headers={
                    "Content-Type": "application/javascript; charset=utf-8",
                    "Cache-Control": "no-store",
                },
            )
        if _should_proxy(request.path):
            session: aiohttp.ClientSession = request.app["proxy_session"]
            is_ws = (
                request.path.startswith("/ws/")
                or request.path == "/ws"
                or request.headers.get("Upgrade", "").lower() == "websocket"
            )
            if is_ws:
                return await _proxy_websocket(
                    request,
                    session=session,
                    backend_ws_origin=backend_ws_origin,
                    backend_netloc=backend_netloc,
                    backend_origin=backend_origin,
                )
            return await _proxy_http(
                request,
                session=session,
                backend_origin=backend_origin,
                backend_netloc=backend_netloc,
            )
        return _serve_static(request)

    app.router.add_route("*", "/{tail:.*}", dispatch)
    return app


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="MOSS 550W WE2 FUI static host & same-origin backend reverse proxy",
    )
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=18550, help="Bind port (default: 18550)")
    parser.add_argument(
        "--backend",
        default="http://127.0.0.1:18221",
        help="MOSS backend origin (default: http://127.0.0.1:18221)",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    app = create_app(backend=args.backend)
    print(f"[WE2-PROXY] Static root : {ROOT}", flush=True)
    print(f"[WE2-PROXY] Listening   : http://{args.host}:{args.port}/", flush=True)
    print(f"[WE2-PROXY] Wall screen : http://{args.host}:{args.port}/wall", flush=True)
    print(f"[WE2-PROXY] Sim mode    : http://{args.host}:{args.port}/?sim=1", flush=True)
    print(f"[WE2-PROXY] Backend     : {app['backend_origin']}", flush=True)
    web.run_app(app, host=args.host, port=args.port, print=None)
    return 0


if __name__ == "__main__":
    sys.exit(main())
