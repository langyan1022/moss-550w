"""Offline isolated verification suite for MOSS v10.3 Bilibili Video Search & Embedded VID-02 Playback:
  1. Architecture & static gates (monotonic LEAF_NO_BRAIN_MODULES >= 23, FILE_LINE_LIMITS >= 44,
     audit_python_architecture, audit_js_esm_hygiene, audit_js_contracts, fui_lint 0/0/0,
     1:1 EN/ZH i18n parity including all hud.bili_* & cmd.bilibili_search keys, release_gate wiring).
  2. Offline Python unit tests for `online_bilibili` (pure helpers, cover/embed URL guards,
     mocked spi + search/type, query cache hit, offline-isolated rejection, lookup_bvid fallback).
  3. Intent parser regression tests (`media_intent_parser.classify` for Bilibili search/BV/URL
     and non-interference with existing music phrases).
  4. Offline aiohttp HTTP route tests (`GET /api/video/bilibili/search` 200 for both CS & C,
     400 on missing q, 503 under offline isolation).
  5. Node ESM unit tests for `hud/media-embed-deck.js`, `cmdk-palette.js`, and `app-shortcuts.js`,
     plus zero bare `document.getElementById`/`querySelector` check.
"""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

import aiohttp
from aiohttp import web

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import gate_static_audit  # noqa: E402
from testkit.domain_verifiers import BILIBILI_SUITES, dispatch_domain_suite  # noqa: E402
from local_media.library import MediaLibrary  # noqa: E402
import media_intent_parser as mip  # noqa: E402
import online_bilibili as ob  # noqa: E402
import online_music_routes  # noqa: E402
import release_gate  # noqa: E402
import serve as moss_serve  # noqa: E402
from core import Moss  # noqa: E402


def _check(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(f"CHECK FAILED: {msg}")


class _FakeResponse:
    def __init__(self, payload: dict, status: int = 200):
        self._payload = payload
        self.status = status

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    async def json(self, content_type=None):
        return self._payload


class _FakeBiliSession:
    def __init__(self, responder):
        self._responder = responder
        self.calls: list[tuple[str, dict | None, dict | None]] = []

    def get(self, url: str, *, params=None, headers=None):
        self.calls.append((url, dict(params) if params else None, dict(headers) if headers else None))
        return self._responder(url, params, headers)


def test_arch_and_static_gates() -> None:
    leaf = gate_static_audit.LEAF_NO_BRAIN_MODULES
    _check(len(leaf) >= 23, f"Expected LEAF_NO_BRAIN_MODULES >= 23, got {len(leaf)}")
    _check("online_bilibili.py" in leaf, "online_bilibili.py missing from LEAF_NO_BRAIN_MODULES")

    limits = gate_static_audit.FILE_LINE_LIMITS
    _check(len(limits) >= 44, f"Expected FILE_LINE_LIMITS >= 44, got {len(limits)}")
    _check(
        isinstance(limits.get("online_bilibili.py"), int) and limits["online_bilibili.py"] <= 300,
        f"Bad FILE_LINE_LIMITS['online_bilibili.py']: {limits.get('online_bilibili.py')}",
    )
    _check(
        isinstance(limits.get("fui/public/js/hud/media-embed-deck.js"), int)
        and limits["fui/public/js/hud/media-embed-deck.js"] <= 220,
        f"Bad FILE_LINE_LIMITS['fui/public/js/hud/media-embed-deck.js']: {limits.get('fui/public/js/hud/media-embed-deck.js')}",
    )

    gate_static_audit.audit_python_architecture()
    gate_static_audit.audit_js_esm_hygiene()
    gate_static_audit.audit_js_contracts()
    parity = gate_static_audit.check_i18n_parity()
    _check(not parity["missZh"] and not parity["missEn"], f"i18n parity drift: {parity}")

    _check(gate_static_audit.FUI_LINT.is_file(), f"fui_lint.py not found at {gate_static_audit.FUI_LINT}")
    lint_proc = subprocess.run(
        [sys.executable, str(gate_static_audit.FUI_LINT), str(gate_static_audit.FUI_PUBLIC)],
        cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    lint_out = (lint_proc.stdout + "\n" + lint_proc.stderr).strip()
    _check(
        lint_proc.returncode == 0 and bool(re.search(r"0 blocker\s*[·•]\s*0 major\s*[·•]\s*0 minor", lint_out)),
        f"fui_lint failed or non-zero findings:\n{lint_out}",
    )

    rg_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check(
        "verify_v103_bilibili_video.py" in rg_src,
        "release_gate.py Stage 2 missing verify_v103_bilibili_video.py",
    )
    print("  [OK] arch_and_static_gates")


async def test_online_bilibili_unit() -> None:
    _check(ob.extract_bvid("https://www.bilibili.com/video/BV18j411T7Dp?p=1") == "BV18j411T7Dp", "extract_bvid URL failed")
    _check(ob.extract_bvid("播放 BV18j411T7Dp 吧") == "BV18j411T7Dp", "extract_bvid text failed")
    _check(ob.extract_bvid("BV12345") == "", "extract_bvid rejected short BV")

    _check(
        ob.strip_em_tags('<em class="keyword">550W</em> &amp; MOSS &lt;2&gt;') == "550W & MOSS <2>",
        "strip_em_tags failed",
    )
    _check(ob.parse_duration_sec("2:05") == 125, "parse_duration_sec 2:05")
    _check(ob.parse_duration_sec("1:02:05") == 3725, "parse_duration_sec 1:02:05")
    _check(ob.parse_duration_sec("2:5") == 125, "parse_duration_sec 2:5")
    _check(ob.parse_duration_sec(180) == 180, "parse_duration_sec int")
    _check(ob.parse_duration_sec(None) == 0, "parse_duration_sec None")

    _check(ob.format_play_count(252985) == "25.3万", "format_play_count 25.3万")
    _check(ob.format_play_count(1234) == "1234", "format_play_count 1234")

    _check(
        ob.normalize_cover_url("//i0.hdslb.com/bfs/archive/550w.jpg") == "https://i0.hdslb.com/bfs/archive/550w.jpg",
        "normalize_cover_url //hdslb.com",
    )
    _check(
        ob.normalize_cover_url("http://i1.hdslb.com/bfs/archive/a.jpg") == "https://i1.hdslb.com/bfs/archive/a.jpg",
        "normalize_cover_url http upgrade",
    )
    for bad_cover in (
        "https://evil.example/a.jpg",
        "https://hdslb.com.evil.com/a.jpg",
        "javascript:alert(1)",
        "ftp://i0.hdslb.com/a.jpg",
        "https://user:pass@i0.hdslb.com/a.jpg",
    ):
        _check(ob.normalize_cover_url(bad_cover) == "", f"normalize_cover_url should reject {bad_cover}")

    embed_ok = ob.build_embed_url("BV18j411T7Dp", autoplay=True, danmaku=False, high_quality=True)
    _check(embed_ok.startswith("https://player.bilibili.com/player.html?"), f"Unexpected embed URL: {embed_ok}")
    _check("bvid=BV18j411T7Dp" in embed_ok and "danmaku=0" in embed_ok, f"Bad embed params: {embed_ok}")
    for bad_bv in ("", "BVshort", "javascript:alert(1)", "BV18j411T7Dp&x=1"):
        raised = False
        try:
            ob.build_embed_url(bad_bv)
        except ValueError:
            raised = True
        _check(raised, f"build_embed_url should reject {bad_bv!r}")

    def responder(url: str, params, headers):
        if url == ob.BilibiliVideoClient.SPI_URL:
            return _FakeResponse({"code": 0, "data": {"b_3": "b3_tok", "b_4": "b4_tok"}})
        if url == ob.BilibiliVideoClient.SEARCH_URL:
            _check("buvid3=b3_tok" in (headers or {}).get("Cookie", ""), "Missing buvid3 cookie on search")
            return _FakeResponse({
                "code": 0,
                "data": {
                    "result": [
                        {
                            "bvid": "BV18j411T7Dp",
                            "aid": 998877,
                            "title": '<em class="keyword">550W</em> &amp; MOSS 量子机箱',
                            "author": "硬核实验室",
                            "duration": "2:05",
                            "play": 252985,
                            "pic": "//i0.hdslb.com/bfs/archive/550w.jpg",
                        }
                    ]
                },
            })
        raise AssertionError(f"Unexpected URL: {url}")

    fake_sess = _FakeBiliSession(responder)
    client = ob.BilibiliVideoClient(is_isolated=lambda: False, session=fake_sess)
    res1 = await client.search_videos("550W", limit=6)
    _check(res1["ok"] is True and res1["cached"] is False and res1["count"] == 1, f"Bad search result: {res1}")
    item = res1["items"][0]
    _check(item["media_id"] == "bili_BV18j411T7Dp" and item["kind"] == "video", f"Bad item id/kind: {item}")
    _check(item["title"] == "550W & MOSS 量子机箱", f"Bad stripped title: {item['title']}")
    _check(item["duration_s"] == 125 and item["play_text"] == "25.3万", f"Bad duration/play: {item}")
    _check(item["cover_url"] == "https://i0.hdslb.com/bfs/archive/550w.jpg", f"Bad cover_url: {item}")
    _check(len(fake_sess.calls) == 2, f"Expected spi + search calls (2), got {len(fake_sess.calls)}")

    res2 = await client.search_videos("550W", limit=6)
    _check(res2["cached"] is True and len(fake_sess.calls) == 2, "Second search should hit in-memory cache")

    iso_client = ob.BilibiliVideoClient(is_isolated=lambda: True, session=fake_sess)
    iso_raised = False
    try:
        await iso_client.search_videos("550W")
    except RuntimeError:
        iso_raised = True
    _check(iso_raised, "Offline-isolated client must raise RuntimeError")
    _check(len(fake_sess.calls) == 2, "Offline-isolated client must not touch session")

    def failing_responder(url: str, params, headers):
        if url == ob.BilibiliVideoClient.SPI_URL:
            return _FakeResponse({"code": 0, "data": {"b_3": "x", "b_4": "y"}})
        raise aiohttp.ClientError("simulated upstream outage")

    fb_client = ob.BilibiliVideoClient(is_isolated=lambda: False, session=_FakeBiliSession(failing_responder))
    fb_res = await fb_client.lookup_bvid("BV18j411T7Dp")
    _check(fb_res["ok"] is True and fb_res["count"] == 1, f"lookup_bvid fallback failed: {fb_res}")
    _check(fb_res["items"][0]["bvid"] == "BV18j411T7Dp", f"lookup_bvid wrong bvid: {fb_res}")
    _check("bvid=BV18j411T7Dp" in fb_res["items"][0]["embed_url"], f"lookup_bvid missing embed_url: {fb_res}")
    print("  [OK] online_bilibili_unit")


def test_intent_parser() -> None:
    i1 = mip.classify("去B站搜流浪地球550W", None)
    _check(i1 and i1["action"] == "bilibili_search" and "550W" in i1["query"], f"Bad intent i1: {i1}")

    i2 = mip.classify("帮我搜个B站550W视频放一下", None)
    _check(i2 and i2["action"] == "bilibili_search" and i2["play"] is True and "550W" in i2["query"], f"Bad intent i2: {i2}")

    i3 = mip.classify("播放 BV18j411T7Dp", None)
    _check(i3 and i3["action"] == "bilibili_video" and i3["bvid"] == "BV18j411T7Dp" and i3["play"] is True, f"Bad intent i3: {i3}")

    i4 = mip.classify("https://www.bilibili.com/video/BV18j411T7Dp", None)
    _check(i4 and i4["action"] == "bilibili_video" and i4["bvid"] == "BV18j411T7Dp" and i4["play"] is True, f"Bad intent i4: {i4}")

    m1 = mip.classify("放一首歌", None)
    _check(m1 and m1["action"] == "listen" and m1["kind"] == "audio", f"Music regression m1: {m1}")

    m2 = mip.classify("播放周杰伦的歌", None)
    _check(m2 and m2["action"] == "listen" and m2["kind"] == "audio" and m2.get("artist") == "周杰伦", f"Music regression m2: {m2}")

    m3 = mip.classify("换一首", None)
    _check(m3 and m3["action"] == "select" and m3.get("kind") == "audio", f"Music regression m3: {m3}")
    print("  [OK] intent_parser")


async def test_http_bilibili_route() -> None:
    from testkit import safe_free_port

    def responder(url: str, params, headers):
        if url == ob.BilibiliVideoClient.SPI_URL:
            return _FakeResponse({"code": 0, "data": {"b_3": "b3", "b_4": "b4"}})
        if url == ob.BilibiliVideoClient.SEARCH_URL:
            q = (params or {}).get("keyword", "")
            return _FakeResponse({
                "code": 0,
                "data": {
                    "result": [
                        {
                            "bvid": "BV18j411T7Dp",
                            "aid": 550,
                            "title": f'<em class="keyword">{q}</em> 实机演示',
                            "author": "MOSS_DEV",
                            "duration": "3:15",
                            "play": 18221,
                            "pic": "//i0.hdslb.com/bfs/archive/demo.jpg",
                        }
                    ]
                },
            })
        raise AssertionError(f"Unexpected URL: {url}")

    # 1. Standalone route registration check via online_music_routes.install_online_music_routes
    standalone_app = web.Application()
    fake_moss = type(
        "FakeMoss",
        (),
        {
            "online_music": type("OM", (), {"is_isolated": staticmethod(lambda: False), "is_active": staticmethod(lambda: False)})(),
            "bilibili": ob.BilibiliVideoClient(is_isolated=lambda: False, session=_FakeBiliSession(responder)),
        },
    )()
    online_music_routes.install_online_music_routes(standalone_app, fake_moss)
    _check(
        any("/api/video/bilibili/search" in str(r.resource.canonical) for r in standalone_app.router.routes()),
        "install_online_music_routes did not register /api/video/bilibili/search",
    )

    # 2. Full serve.application RBAC + HTTP 200/400/503 test for both CS and C
    prev_iso = os.environ.pop("MOSS_ISOLATED_FUI", None)
    prev_off = os.environ.pop("MOSS_OFFLINE_ONLY", None)
    prev_sp = os.environ.get("MOSS_SPEECH_PREPARE")
    prev_mdb = os.environ.get("MOSS_MEDIA_DB")
    os.environ["MOSS_SPEECH_PREPARE"] = "0"

    with tempfile.TemporaryDirectory(prefix="moss-v103-http-", ignore_cleanup_errors=True) as td:
        td_path = Path(td)
        empty_mdb = td_path / "empty-media.sqlite3"
        MediaLibrary(empty_mdb)
        os.environ["MOSS_MEDIA_DB"] = str(empty_mdb)

        app_port = safe_free_port()
        moss = Moss(td_path / "moss-data", "http://127.0.0.1:19999", "qwen3")
        moss.bilibili = ob.BilibiliVideoClient(
            is_isolated=moss.online_music.is_isolated,
            session=_FakeBiliSession(responder),
        )
        stopped = asyncio.Event()
        app = moss_serve.application(
            moss,
            lambda: "standby",
            td_path / "moss-data",
            app_port,
            "test-token",
            stopped,
            fui_public=ROOT / "fui" / "public",
        )
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", app_port)
        await site.start()
        base = f"http://127.0.0.1:{app_port}"
        same_origin = {"Origin": base}

        try:
            for code in ("MOSS", "TEST"):
                jar = aiohttp.CookieJar(unsafe=True)
                async with aiohttp.ClientSession(cookie_jar=jar, headers=same_origin) as cli:
                    r_auth = await cli.post(f"{base}/api/auth/verify", json={"code": code})
                    _check(r_auth.status == 200, f"Auth verify {code} failed: {r_auth.status}")

                    r_ok = await cli.get(f"{base}/api/video/bilibili/search?q=550W")
                    _check(r_ok.status == 200, f"[{code}] expected 200, got {r_ok.status}: {await r_ok.text()}")
                    data = await r_ok.json()
                    _check(data["ok"] is True and data["provider"] == "bilibili", f"[{code}] bad payload: {data}")
                    _check(data["items"][0]["bvid"] == "BV18j411T7Dp", f"[{code}] bad bvid: {data}")

                    r_bad = await cli.get(f"{base}/api/video/bilibili/search")
                    _check(r_bad.status == 400, f"[{code}] missing q expected 400, got {r_bad.status}")

            os.environ["MOSS_ISOLATED_FUI"] = "1"
            jar_iso = aiohttp.CookieJar(unsafe=True)
            async with aiohttp.ClientSession(cookie_jar=jar_iso, headers=same_origin) as cli_iso:
                await cli_iso.post(f"{base}/api/auth/verify", json={"code": "MOSS"})
                r_iso = await cli_iso.get(f"{base}/api/video/bilibili/search?q=550W")
                _check(r_iso.status == 503, f"Isolated mode expected 503, got {r_iso.status}")
        finally:
            stopped.set()
            await runner.cleanup()
            await moss.close()
            if prev_iso is not None:
                os.environ["MOSS_ISOLATED_FUI"] = prev_iso
            else:
                os.environ.pop("MOSS_ISOLATED_FUI", None)
            if prev_off is not None:
                os.environ["MOSS_OFFLINE_ONLY"] = prev_off
            else:
                os.environ.pop("MOSS_OFFLINE_ONLY", None)
            if prev_sp is not None:
                os.environ["MOSS_SPEECH_PREPARE"] = prev_sp
            else:
                os.environ.pop("MOSS_SPEECH_PREPARE", None)
            if prev_mdb is not None:
                os.environ["MOSS_MEDIA_DB"] = prev_mdb
            else:
                os.environ.pop("MOSS_MEDIA_DB", None)
    print("  [OK] http_bilibili_route")


def test_js_embed_deck_and_cmdk() -> None:
    deck_src = (ROOT / "fui/public/js/hud/media-embed-deck.js").read_text(encoding="utf-8")
    cleaned = gate_static_audit._strip_js_comments_and_strings(deck_src, strip_strings=False)
    bare_dom_re = re.compile(r"\bdocument\.(?:getElementById|querySelector(?:All)?)\s*\(")
    _check(not bare_dom_re.search(cleaned), "Bare document.getElementById/querySelector found in media-embed-deck.js")

    node_script = r"""
import { isTrustedBilibiliEmbed, buildBilibiliEmbedSrc } from './fui/public/js/hud/media-embed-deck.js';
import { MESSAGES } from './fui/public/js/i18n.js';
import { createCmdkPaletteController } from './fui/public/js/cmdk-palette.js';
import { createAppShortcuts } from './fui/public/js/app-shortcuts.js';

const expectedKeys = [
  'hud.bili_title', 'hud.bili_danmaku', 'hud.bili_hd', 'hud.bili_open',
  'hud.bili_search', 'hud.bili_search_ph', 'hud.bili_search_go',
  'hud.bili_empty', 'hud.bili_loading', 'cmd.bilibili_search',
];
for (const k of expectedKeys) {
  if (!MESSAGES.en?.[k] || !MESSAGES['zh-CN']?.[k]) {
    throw new Error('Missing EN/ZH i18n key: ' + k);
  }
}

for (const bad of [
  '',
  'http://player.bilibili.com/player.html?bvid=BV18j411T7Dp',
  'javascript:alert(1)',
  'https://evil.example/player.html?bvid=BV18j411T7Dp',
  'https://player.bilibili.com.evil.com/player.html?bvid=BV18j411T7Dp',
  'https://player.bilibili.com/player.html?bvid=bad',
]) {
  if (isTrustedBilibiliEmbed(bad)) throw new Error('Should reject untrusted embed URL: ' + bad);
}
const okUrl = 'https://player.bilibili.com/player.html?bvid=BV18j411T7Dp';
if (!isTrustedBilibiliEmbed(okUrl)) throw new Error('Should accept trusted embed URL');

const srcLow = buildBilibiliEmbedSrc('BV18j411T7Dp', { autoplay: true, danmaku: false, highQuality: false });
const srcHigh = buildBilibiliEmbedSrc('BV18j411T7Dp', { autoplay: false, danmaku: true, highQuality: true });
if (!srcLow.includes('danmaku=0') || !srcLow.includes('high_quality=0') || !srcLow.includes('autoplay=1')) {
  throw new Error('Unexpected srcLow: ' + srcLow);
}
if (!srcHigh.includes('danmaku=1') || !srcHigh.includes('high_quality=1') || !srcHigh.includes('autoplay=0')) {
  throw new Error('Unexpected srcHigh: ' + srcHigh);
}
if (buildBilibiliEmbedSrc('bad') !== '') {
  throw new Error('Expected empty embed src for invalid BV');
}

// Verify cmd:bilibili-search works for BOTH CS (admin=true) and C (admin=false)
globalThis.localStorage = { getItem: () => null, setItem: () => {} };
function makeMockEl(tag = 'div') {
  const children = [];
  const listeners = {};
  return {
    tagName: tag,
    className: '',
    classList: { add() {}, remove() {}, toggle() {} },
    dataset: {},
    style: {},
    children,
    setAttribute() {},
    addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); },
    removeEventListener() {},
    click() { (listeners.click || []).forEach((fn) => fn()); },
    querySelectorAll() { return []; },
    replaceChildren() { children.length = 0; },
    append(...nodes) { children.push(...nodes); },
    scrollIntoView() {},
    focus() {},
    set innerHTML(v) { this._html = v; },
    get innerHTML() { return this._html || ''; },
  };
}
globalThis.document = {
  createElement: (tag) => makeMockEl(tag),
  documentElement: { lang: 'zh-CN' },
  querySelectorAll: () => [],
};

for (const adminFlag of [true, false]) {
  let openedBili = 0;
  const listEl = makeMockEl('ul');
  const inputEl = { value: '', addEventListener() {}, focus() {} };
  const dlgEl = { open: true, showModal() { this.open = true; }, close() { this.open = false; } };
  const ctrl = createCmdkPaletteController({
    dlgEl, inputEl, listEl,
    isAdmin: () => adminFlag,
    getMode: () => 'simulated',
    getState: () => ({}),
    onOpenBilibiliSearch: () => { openedBili += 1; },
  });
  ctrl.renderList('bilibili');
  const match = listEl.children.find((li) => (li.innerHTML || '').includes('VID-02'));
  if (!match) throw new Error('cmd:bilibili-search missing for admin=' + adminFlag);
  match.click();
  if (openedBili !== 1) throw new Error('cmd:bilibili-search did not invoke onOpenBilibiliSearch for admin=' + adminFlag);
}

let shortcutCalled = 0;
const sc = createAppShortcuts({
  hudPopups: { openBilibiliSearch: () => { shortcutCalled += 1; } },
  keyTarget: null,
  eventTarget: null,
});
sc.getCmdkHandlers().onOpenBilibiliSearch();
if (shortcutCalled !== 1) throw new Error('app-shortcuts onOpenBilibiliSearch not wired to hudPopups.openBilibiliSearch');
console.log('V103_JS_UNIT_OK');
"""
    gate_static_audit.run_cmd(["node", "--input-type=module", "-e", node_script], label="v103 JS embed-deck & cmdk units")
    print("  [OK] js_embed_deck_and_cmdk")


async def main() -> None:
    test_arch_and_static_gates()
    await test_online_bilibili_unit()
    test_intent_parser()
    await test_http_bilibili_route()
    test_js_embed_deck_and_cmdk()
    print("V103_BILIBILI_VIDEO_OK")


if __name__ == "__main__":
    dispatch_domain_suite(BILIBILI_SUITES)
    asyncio.run(main())
