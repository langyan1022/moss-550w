"""Native tri-theme (we1 / we2-a / we2-b) routing, WE2 static/stage mounts, and /api/wireframes (Pure Leaf).

Zero ``brain.*`` imports. Keeps ``fui-we2/index.html`` and ``fui-we2/wall.html``
unchanged on disk (standalone dev-proxy compatible) while dynamically injecting
``<base href="/fui-we2/">`` and initial theme/layout hints when served from ``:18221``.
"""

from __future__ import annotations

from pathlib import Path
import re

from aiohttp import web

from wireframe_catalog import WIREFRAME_CATALOG, list_wireframe_catalog

THEME_COOKIE_NAME = "moss_fui_theme"
THEME_COOKIE_MAX_AGE = 31536000
VALID_THEMES = ("we1", "we2-a", "we2-b")
THEME_TO_WE2_LAYOUT = {
    "we2-a": "tri-wing",
    "we2-b": "cinema-stage",
}

_HEAD_OPEN_RE = re.compile(r"(<head\b[^>]*>)", re.IGNORECASE)
_HTML_OPEN_RE = re.compile(r"(<html\b[^>]*)(>)", re.IGNORECASE)
_DATA_LAYOUT_RE = re.compile(r'\bdata-layout="[^"]*"', re.IGNORECASE)


def normalize_theme(raw: str | None) -> str | None:
    """Normalize query/cookie theme token to 'we1' | 'we2-a' | 'we2-b' (compat: 'we2' -> 'we2-b')."""
    if not raw:
        return None
    token = str(raw).strip().lower()
    if token == "we2":
        return "we2-b"
    if token in VALID_THEMES:
        return token
    return None


def resolve_request_theme(request: web.Request) -> tuple[str, bool]:
    """Return (resolved_theme, should_set_cookie) honoring ?theme= > Cookie > 'we1'."""
    q_theme = normalize_theme(request.query.get("theme"))
    if q_theme is not None:
        return q_theme, True
    c_theme = normalize_theme(request.cookies.get(THEME_COOKIE_NAME))
    if c_theme is not None:
        return c_theme, False
    return "we1", False


def inject_we2_html(html_text: str, *, theme: str | None = None, base_href: str = "/fui-we2/") -> str:
    """Inject <base href="/fui-we2/"> and optional initial WE2 theme/layout metadata into HTML."""
    out = str(html_text or "")
    head_tags: list[str] = []
    if base_href and "<base " not in out.lower():
        head_tags.append(f'  <base href="{base_href}">')
    if theme in THEME_TO_WE2_LAYOUT:
        if 'name="we2-initial-theme"' not in out.lower():
            head_tags.append(f'  <meta name="we2-initial-theme" content="{theme}">')
        layout = THEME_TO_WE2_LAYOUT[theme]

        def _patch_html_tag(match: re.Match[str]) -> str:
            head_part, close_ch = match.group(1), match.group(2)
            if _DATA_LAYOUT_RE.search(head_part):
                head_part = _DATA_LAYOUT_RE.sub(f'data-layout="{layout}"', head_part, count=1)
            else:
                head_part += f' data-layout="{layout}"'
            if "data-initial-layout=" not in head_part.lower():
                head_part += f' data-initial-layout="{layout}"'
            return head_part + close_ch

        out = _HTML_OPEN_RE.sub(_patch_html_tag, out, count=1)

    if head_tags:
        injection = "\n" + "\n".join(head_tags)
        out = _HEAD_OPEN_RE.sub(lambda m: m.group(1) + injection, out, count=1)
    return out


def build_theme_index_response(
    request: web.Request,
    *,
    fui_public: Path | None,
    root_dir: Path,
    fui_we2_dir: Path | None = None,
) -> web.StreamResponse:
    """Serve / and /index.html with tri-theme routing while keeping /conversation & legacy fallback intact."""
    if fui_public is None or request.path == "/conversation":
        return web.FileResponse(root_dir / "static/conversation.html", headers={"Cache-Control": "no-cache"})

    theme, should_set_cookie = resolve_request_theme(request)
    we2_dir = fui_we2_dir if fui_we2_dir is not None else (root_dir / "fui-we2")
    we2_index = we2_dir / "index.html"
    if theme in THEME_TO_WE2_LAYOUT and we2_index.is_file():
        raw_html = we2_index.read_text(encoding="utf-8")
        rendered = inject_we2_html(raw_html, theme=theme)
        response: web.StreamResponse = web.Response(
            text=rendered,
            content_type="text/html",
            charset="utf-8",
            headers={"Cache-Control": "no-cache"},
        )
    else:
        effective_theme = "we1"
        if theme != "we1":
            theme = effective_theme
        response = web.FileResponse(fui_public / "index.html", headers={"Cache-Control": "no-cache"})

    if should_set_cookie:
        response.set_cookie(
            THEME_COOKIE_NAME,
            theme,
            path="/",
            samesite="Lax",
            max_age=THEME_COOKIE_MAX_AGE,
        )
    return response


def install_we2_theme_routes(
    app: web.Application,
    *,
    root_dir: Path,
    fui_we2_dir: Path | None = None,
) -> None:
    """Register /api/wireframes, /we2-stage/*, /wall, /wall.html, and /fui-we2 static routes."""
    we2_dir = fui_we2_dir if fui_we2_dir is not None else (root_dir / "fui-we2")

    async def api_wireframes(_request: web.Request) -> web.Response:
        return web.json_response(
            {"items": list_wireframe_catalog(), "count": len(WIREFRAME_CATALOG)},
            headers={"Cache-Control": "no-store"},
        )

    routes: list[web.AbstractRouteDef] = [
        web.get("/api/wireframes", api_wireframes),
    ]
    fui_core_dir = root_dir / "fui-core"
    if fui_core_dir.is_dir():
        routes.append(web.static("/fui-core", fui_core_dir, follow_symlinks=False))

    if we2_dir.is_dir():
        async def we2_stage_view(_request: web.Request) -> web.StreamResponse:
            return web.FileResponse(
                root_dir / "static/conversation-assets/moss-view.js",
                headers={"Cache-Control": "no-cache"},
            )

        async def we2_stage_worker(_request: web.Request) -> web.StreamResponse:
            worker = we2_dir / "js/we2-stage-reveal-worker.js"
            if not worker.is_file():
                raise web.HTTPNotFound()
            return web.FileResponse(worker, headers={"Cache-Control": "no-cache"})

        async def we2_wall_page(_request: web.Request) -> web.StreamResponse:
            wall_file = we2_dir / "wall.html"
            if not wall_file.is_file():
                raise web.HTTPNotFound()
            rendered = inject_we2_html(wall_file.read_text(encoding="utf-8"), theme=None)
            return web.Response(
                text=rendered,
                content_type="text/html",
                charset="utf-8",
                headers={"Cache-Control": "no-cache"},
            )

        async def we2_subpath_index(request: web.Request) -> web.StreamResponse:
            idx_file = we2_dir / "index.html"
            if not idx_file.is_file():
                raise web.HTTPNotFound()
            theme, _ = resolve_request_theme(request)
            init_theme = theme if theme in THEME_TO_WE2_LAYOUT else None
            rendered = inject_we2_html(idx_file.read_text(encoding="utf-8"), theme=init_theme)
            return web.Response(
                text=rendered,
                content_type="text/html",
                charset="utf-8",
                headers={"Cache-Control": "no-cache"},
            )

        routes.extend([
            web.get("/we2-stage/moss-view.js", we2_stage_view),
            web.get("/we2-stage/moss-render.js", we2_stage_worker),
            web.get("/wall", we2_wall_page),
            web.get("/wall.html", we2_wall_page),
            web.get("/fui-we2/", we2_subpath_index),
            web.static("/fui-we2", we2_dir, follow_symlinks=False),
        ])

    app.add_routes(routes)
