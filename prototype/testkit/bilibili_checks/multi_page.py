"""Offline isolated verification suite for MOSS v10.5 Bilibili Multi-P/Seek & AI Vision Linkage:
  1. Architecture & static gates (monotonic FILE_LINE_LIMITS >= 48, LEAF_NO_BRAIN_MODULES >= 23,
     audit_python_architecture, audit_js_esm_hygiene, audit_js_contracts, fui_lint 0/0/0,
     1:1 EN/ZH i18n parity including all 11 v10.5 keys, release_gate.py Stage 2 wiring).
  2. Offline Python unit tests (mocked aiohttp, ZERO live network calls):
     - online_bilibili.build_embed_url (p=2&t=45 vs t omitted when start_s=0)
     - mocked BilibiliVideoClient.get_pagelist (normalizes multi-P episodes + TTL cache + is_isolated())
     - BilibiliVideoClient.lookup_bvid resolves pagelist title, page, start_s & pages
     - media_intent_parser.classify parses https://www.bilibili.com/video/BV18j411T7Dp?p=2&t=90
     - aiohttp route GET /api/video/bilibili/pages?bvid=BV18j411T7Dp (200 CS & C, 400 invalid, 503 isolated)
  3. Node ESM unit tests:
     - vision-capture.js: zero bare document.*, captureScreenPng track stop in finally,
       captureVideoFramePng, extractClipboardImageFile
     - hud/media-embed-deck.js: buildBilibiliEmbedSrc encodes p= & t=
     - mobile/bilibili-turn-view.js: per-turn Danmaku state persists across re-render on same turn.id
     - cmdk-palette.js & app-shortcuts.js: cmd:screen-vision, cmd:cam-vision (CS & C),
       Alt+S hotkey, and /screen ('screen-vision') slash action wired cleanly.
"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

import aiohttp
from aiohttp import web

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import gate_static_audit  # noqa: E402
from local_media.library import MediaLibrary  # noqa: E402
import media_intent_parser as mip  # noqa: E402
import online_bilibili as ob  # noqa: E402
import online_music_routes  # noqa: E402
import release_gate  # noqa: E402
import serve as moss_serve  # noqa: E402
from core import Moss  # noqa: E402
from testkit.domain_verifiers import bilibili_suite_registered  # noqa: E402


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

    limits = release_gate.FILE_LINE_LIMITS
    _check(len(limits) >= 48, f"Expected FILE_LINE_LIMITS >= 48, got {len(limits)}")
    for rel, max_cap in (
        ("fui/public/js/vision-capture.js", 180),
        ("fui/public/js/hud/media-embed-deck.js", 220),
        ("fui/public/js/app-shortcuts.js", 280),
    ):
        val = limits.get(rel)
        _check(isinstance(val, int) and 0 < val <= max_cap, f"Bad FILE_LINE_LIMITS[{rel!r}]: {val} (expected <= {max_cap})")

    gate_static_audit.audit_python_architecture()
    gate_static_audit.audit_js_esm_hygiene()
    gate_static_audit.audit_js_contracts()
    parity = gate_static_audit.check_i18n_parity()
    _check(not parity["missZh"] and not parity["missEn"], f"i18n parity drift: {parity}")
    _check(parity["en"] >= 1223 and parity["zh"] >= 1223, f"Expected >= 1223 i18n keys, got {parity}")

    _check(gate_static_audit.FUI_LINT.is_file(), f"fui_lint.py not found at {gate_static_audit.FUI_LINT}")
    env = {**os.environ, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"}
    lint_proc = subprocess.run(
        [sys.executable, str(gate_static_audit.FUI_LINT), str(gate_static_audit.FUI_PUBLIC)],
        cwd=str(ROOT), env=env, capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    lint_out = (lint_proc.stdout + "\n" + lint_proc.stderr).strip()
    _check(
        lint_proc.returncode == 0 and bool(re.search(r"0 blocker\s*[·•]\s*0 major\s*[·•]\s*0 minor", lint_out)),
        f"fui_lint failed or non-zero findings:\n{lint_out}",
    )

    rg_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check(
        bilibili_suite_registered("v105_bili_multip_and_vision", "testkit.bilibili_checks.multi_page", rg_src),
        "release_gate.py Stage 2 missing the Bilibili multi-page and vision suite",
    )
    print("  [OK] arch_and_static_gates")


async def test_online_bilibili_multip_and_seek() -> None:
    embed_seek = ob.build_embed_url("BV18j411T7Dp", page=2, start_s=45, autoplay=True, danmaku=False, high_quality=True)
    _check("bvid=BV18j411T7Dp" in embed_seek and "p=2" in embed_seek and "t=45" in embed_seek, f"Bad seek embed URL: {embed_seek}")

    embed_zero = ob.build_embed_url("BV18j411T7Dp", page=1, start_s=0)
    _check("p=1" in embed_zero and "t=" not in embed_zero, f"Unexpected t= when start_s=0: {embed_zero}")

    def responder(url: str, params, headers):
        if url == ob.BilibiliVideoClient.SPI_URL:
            return _FakeResponse({"code": 0, "data": {"b_3": "b3_tok", "b_4": "b4_tok"}})
        if url == ob.BilibiliVideoClient.PAGELIST_URL:
            _check((params or {}).get("bvid") == "BV18j411T7Dp", f"Unexpected pagelist params: {params}")
            return _FakeResponse({
                "code": 0,
                "data": [
                    {"cid": 1001, "page": 1, "part": "P1 序章", "duration": 125, "dimension": {"width": 1920, "height": 1080}},
                    {"cid": 1002, "page": 2, "part": "P2 550W 核心拆解", "duration": 240, "dimension": {"width": 1920, "height": 1080}},
                ],
            })
        if url == ob.BilibiliVideoClient.VIEW_URL:
            raise aiohttp.ClientError("simulated 412 on view endpoint")
        raise AssertionError(f"Unexpected URL: {url}")

    fake_sess = _FakeBiliSession(responder)
    client = ob.BilibiliVideoClient(is_isolated=lambda: False, session=fake_sess)

    pl1 = await client.get_pagelist("BV18j411T7Dp")
    _check(pl1["ok"] is True and pl1["cached"] is False and pl1["count"] == 2, f"Bad pagelist result: {pl1}")
    pages = pl1["pages"]
    _check(
        pages[0]["page"] == 1 and pages[0]["cid"] == 1001 and pages[0]["duration_s"] == 125
        and pages[1]["page"] == 2 and pages[1]["part"] == "P2 550W 核心拆解"
        and pages[1]["duration_text"] == "04:00" and pages[1]["width"] == 1920 and pages[1]["height"] == 1080,
        f"Bad normalized pages: {pages}",
    )
    calls_after_first = len(fake_sess.calls)

    pl2 = await client.get_pagelist("BV18j411T7Dp")
    _check(pl2["cached"] is True and len(fake_sess.calls) == calls_after_first, f"Expected cached pagelist hit: {pl2}")

    iso_client = ob.BilibiliVideoClient(is_isolated=lambda: True, session=fake_sess)
    iso_raised = False
    try:
        await iso_client.get_pagelist("BV18j411T7Dp")
    except RuntimeError:
        iso_raised = True
    _check(iso_raised and len(fake_sess.calls) == calls_after_first, "Isolated get_pagelist must raise RuntimeError without network call")

    lk = await client.lookup_bvid("BV18j411T7Dp", page=2, start_s=90)
    _check(lk["ok"] is True and lk["count"] == 1, f"Bad lookup_bvid result: {lk}")
    item = lk["items"][0]
    _check(item["page"] == 2 and item["start_s"] == 90, f"lookup_bvid missing page/start_s: {item}")
    _check(len(item.get("pages") or []) == 2, f"lookup_bvid missing pages: {item}")
    _check("P2 550W 核心拆解" in item["title"], f"lookup_bvid did not resolve pagelist part title: {item}")
    _check("p=2" in item["embed_url"] and "t=90" in item["embed_url"], f"lookup_bvid bad embed_url: {item['embed_url']}")
    print("  [OK] online_bilibili_multip_and_seek")


def test_intent_parser_multip_and_seek() -> None:
    parsed = mip.classify("https://www.bilibili.com/video/BV18j411T7Dp?p=2&t=90", None)
    _check(
        parsed and parsed["action"] == "bilibili_video" and parsed["bvid"] == "BV18j411T7Dp"
        and parsed.get("page") == 2 and parsed.get("start_s") == 90,
        f"Bad multi-P/seek intent parse: {parsed}",
    )
    print("  [OK] intent_parser_multip_and_seek")


async def test_http_bilibili_pages_route() -> None:
    from testkit import safe_free_port

    def responder(url: str, params, headers):
        if url == ob.BilibiliVideoClient.SPI_URL:
            return _FakeResponse({"code": 0, "data": {"b_3": "b3", "b_4": "b4"}})
        if url == ob.BilibiliVideoClient.PAGELIST_URL:
            return _FakeResponse({
                "code": 0,
                "data": [
                    {"cid": 2001, "page": 1, "part": "第一集", "duration": 95, "dimension": {"width": 1280, "height": 720}},
                    {"cid": 2002, "page": 2, "part": "第二集", "duration": 180, "dimension": {"width": 1920, "height": 1080}},
                ],
            })
        raise AssertionError(f"Unexpected URL: {url}")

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
        any("/api/video/bilibili/pages" in str(r.resource.canonical) for r in standalone_app.router.routes()),
        "install_online_music_routes did not register /api/video/bilibili/pages",
    )

    prev_iso = os.environ.pop("MOSS_ISOLATED_FUI", None)
    prev_off = os.environ.pop("MOSS_OFFLINE_ONLY", None)
    prev_sp = os.environ.get("MOSS_SPEECH_PREPARE")
    prev_mdb = os.environ.get("MOSS_MEDIA_DB")
    os.environ["MOSS_SPEECH_PREPARE"] = "0"

    with tempfile.TemporaryDirectory(prefix="moss-v105-http-", ignore_cleanup_errors=True) as td:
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

                    r_ok = await cli.get(f"{base}/api/video/bilibili/pages?bvid=BV18j411T7Dp")
                    _check(r_ok.status == 200, f"[{code}] expected 200, got {r_ok.status}: {await r_ok.text()}")
                    data = await r_ok.json()
                    _check(
                        data.get("ok") is True and data.get("bvid") == "BV18j411T7Dp"
                        and len(data.get("pages") or []) == 2,
                        f"[{code}] unexpected pages payload: {data}",
                    )

                    r_bad = await cli.get(f"{base}/api/video/bilibili/pages?bvid=invalid_bv")
                    _check(r_bad.status == 400, f"[{code}] invalid bvid expected 400, got {r_bad.status}")

            os.environ["MOSS_ISOLATED_FUI"] = "1"
            jar_iso = aiohttp.CookieJar(unsafe=True)
            async with aiohttp.ClientSession(cookie_jar=jar_iso, headers=same_origin) as cli_iso:
                await cli_iso.post(f"{base}/api/auth/verify", json={"code": "MOSS"})
                r_iso = await cli_iso.get(f"{base}/api/video/bilibili/pages?bvid=BV18j411T7Dp")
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
    print("  [OK] http_bilibili_pages_route")


def test_js_v105_units() -> None:
    vision_path = ROOT / "fui/public/js/vision-capture.js"
    _check(vision_path.is_file(), "fui/public/js/vision-capture.js missing")
    vision_cleaned = gate_static_audit._strip_js_comments_and_strings(
        vision_path.read_text(encoding="utf-8"), strip_strings=False
    )
    _check(not re.search(r"\bdocument\.", vision_cleaned), "Bare document.* reference found in vision-capture.js")

    node_script = r"""
import { captureScreenPng, captureVideoFramePng, extractClipboardImageFile } from './fui/public/js/vision-capture.js';
import { buildBilibiliEmbedSrc } from './fui/public/js/hud/media-embed-deck.js';
import { renderMobileBilibiliTurn } from './fui/public/js/mobile/bilibili-turn-view.js';
import { MESSAGES } from './fui/public/js/i18n.js';
import { createCmdkPaletteController } from './fui/public/js/cmdk-palette.js';
import { createAppShortcuts } from './fui/public/js/app-shortcuts.js';

// 1. i18n v10.5 keys (11 EN/ZH pairs)
const expectedKeys = [
  'hud.bili_pages', 'hud.bili_jump_30', 'hud.bili_jump_0',
  'comms.screen', 'comms.screen_title', 'comms.screen_prompt', 'comms.cam_prompt',
  'comms.screen_denied', 'comms.cam_inactive', 'cmd.screen_vision', 'cmd.cam_vision',
];
for (const k of expectedKeys) {
  if (!MESSAGES.en?.[k] || !MESSAGES['zh-CN']?.[k]) {
    throw new Error('Missing EN/ZH i18n key: ' + k);
  }
}

// 2. vision-capture.js unit tests
const pngB64 = Buffer.from('moss-fake-png-bytes').toString('base64');
function makeMockDoc({ failToDataUrl = false } = {}) {
  return {
    createElement(tag) {
      if (tag === 'video') {
        const listeners = {};
        const vEl = {
          muted: false,
          playsInline: false,
          videoWidth: 1920,
          videoHeight: 1080,
          readyState: 2,
          onloadedmetadata: null,
          onloadeddata: null,
          oncanplay: null,
          set srcObject(_s) {
            queueMicrotask(() => {
              vEl.onloadedmetadata?.();
              vEl.onloadeddata?.();
              vEl.oncanplay?.();
              (listeners.loadedmetadata || []).forEach((fn) => fn());
              (listeners.loadeddata || []).forEach((fn) => fn());
              (listeners.canplay || []).forEach((fn) => fn());
            });
          },
          addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); },
          removeEventListener() {},
          play: async () => {},
        };
        return vEl;
      }
      if (tag === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext() { return { drawImage() {} }; },
          toDataURL() {
            if (failToDataUrl) throw new Error('canvas encode fail');
            return `data:image/png;base64,${pngB64}`;
          },
        };
      }
      return {};
    },
  };
}

let stoppedOk = 0;
const screenRes = await captureScreenPng({
  mediaDevices: {
    getDisplayMedia: async () => ({
      getTracks: () => [{ stop() { stoppedOk += 1; } }, { stop() { stoppedOk += 1; } }],
    }),
  },
  doc: makeMockDoc(),
  maxWidth: 1440,
});
if (stoppedOk !== 2 || screenRes.mime !== 'image/png' || screenRes.data_b64 !== `data:image/png;base64,${pngB64}` || screenRes.width !== 1440 || screenRes.height !== 810) {
  throw new Error('captureScreenPng mismatch: ' + JSON.stringify({ stoppedOk, screenRes }));
}

let stoppedOnError = 0;
let caughtErr = false;
try {
  await captureScreenPng({
    mediaDevices: {
      getDisplayMedia: async () => ({
        getTracks: () => [{ stop() { stoppedOnError += 1; } }],
      }),
    },
    doc: makeMockDoc({ failToDataUrl: true }),
  });
} catch {
  caughtErr = true;
}
if (!caughtErr || stoppedOnError !== 1) {
  throw new Error('captureScreenPng failed to stop tracks in finally on error');
}

const camRes = captureVideoFramePng(
  { readyState: 2, videoWidth: 1600, videoHeight: 900 },
  { doc: makeMockDoc(), maxWidth: 1280 },
);
if (camRes.mime !== 'image/png' || camRes.data_b64 !== `data:image/png;base64,${pngB64}` || camRes.width !== 1280 || camRes.height !== 720) {
  throw new Error('captureVideoFramePng mismatch: ' + JSON.stringify(camRes));
}

const fakeFile = { name: 'clip.png', type: 'image/png', size: 42 };
const extracted = extractClipboardImageFile({
  items: [
    { kind: 'string', type: 'text/plain', getAsFile: () => null },
    { kind: 'file', type: 'image/png', getAsFile: () => fakeFile },
  ],
});
if (extracted !== fakeFile || extractClipboardImageFile({ items: [] }) !== null) {
  throw new Error('extractClipboardImageFile mismatch');
}

// 3. media-embed-deck.js buildBilibiliEmbedSrc encodes p= & t=
const srcSeek = buildBilibiliEmbedSrc('BV18j411T7Dp', { autoplay: true, danmaku: false, highQuality: true, page: 2, startS: 45 });
const srcNoSeek = buildBilibiliEmbedSrc('BV18j411T7Dp', { autoplay: false, danmaku: true, highQuality: true, page: 3, startS: 0 });
if (!srcSeek.includes('p=2') || !srcSeek.includes('t=45') || !srcNoSeek.includes('p=3') || srcNoSeek.includes('t=')) {
  throw new Error('buildBilibiliEmbedSrc p/t mismatch: ' + JSON.stringify({ srcSeek, srcNoSeek }));
}

// 4. mobile/bilibili-turn-view.js per-turn Danmaku state persists across re-render on same turn.id
function makeMockEl(tag = 'div') {
  const attrs = {};
  const listeners = {};
  const el = {
    tagName: tag.toUpperCase(),
    className: '',
    classList: { add() {}, remove() {}, toggle() {} },
    dataset: {},
    style: {},
    children: [],
    textContent: '',
    title: '',
    type: '',
    href: '',
    src: '',
    target: '',
    rel: '',
    setAttribute(k, v) {
      attrs[k] = String(v);
      if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        el.dataset[key] = String(v);
      }
    },
    getAttribute(k) { return k in attrs ? attrs[k] : null; },
    append(...nodes) { el.children.push(...nodes); },
    replaceChildren() { el.children.length = 0; },
    addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); },
    removeEventListener() {},
    click() { (listeners.click || []).forEach((fn) => fn({ currentTarget: el })); },
    scrollIntoView() {},
    focus() {},
    set innerHTML(v) { this._html = v; },
    get innerHTML() { return this._html || ''; },
    querySelectorAll(sel) {
      const out = [];
      const match = (node) => {
        if (sel.startsWith('.')) return (node.className || '').split(/\s+/).includes(sel.slice(1));
        const mAttr = sel.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
        if (mAttr) {
          const val = node.getAttribute?.(mAttr[1]);
          return mAttr[2] === undefined ? val !== null && val !== undefined : val === mAttr[2];
        }
        return node.tagName === sel.toUpperCase();
      };
      const walk = (node) => {
        for (const ch of node.children || []) {
          if (match(ch)) out.push(ch);
          walk(ch);
        }
      };
      walk(el);
      return out;
    },
    querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
  };
  return el;
}

const mockDoc = {
  createElement: (tag) => makeMockEl(tag),
  documentElement: { lang: 'zh-CN' },
  querySelectorAll: () => [],
};
globalThis.localStorage = { getItem: () => null, setItem: () => {} };
globalThis.document = mockDoc;

const itemA = {
  media_id: 'bili_BV18j411T7Dp', kind: 'video', provider: 'bilibili', embed_kind: 'bilibili',
  bvid: 'BV18j411T7Dp', title: 'P1', embed_url: 'https://player.bilibili.com/player.html?bvid=BV18j411T7Dp',
};
const itemB = {
  media_id: 'bili_BV1Ab411c7De', kind: 'video', provider: 'bilibili', embed_kind: 'bilibili',
  bvid: 'BV1Ab411c7De', title: 'P2', embed_url: 'https://player.bilibili.com/player.html?bvid=BV1Ab411c7De',
};
const turnSameId = { id: 'turn-dm-persist', media: { provider: 'bilibili', selected: itemA, items: [itemA, itemB] } };
const r1 = renderMobileBilibiliTurn(turnSameId, { doc: mockDoc });
const dm1 = r1.querySelector('[data-m-bili-danmaku]');
if (!dm1 || dm1.getAttribute('aria-pressed') !== 'false') throw new Error('Expected initial danmaku=false');
dm1.click();
const r2 = renderMobileBilibiliTurn({ ...turnSameId, media: { provider: 'bilibili', selected: itemB, items: [itemA, itemB] } }, { doc: mockDoc });
const dm2 = r2.querySelector('[data-m-bili-danmaku]');
const fr2 = r2.querySelector('.m-bili__frame');
if (!dm2 || dm2.getAttribute('aria-pressed') !== 'true' || !fr2?.src?.includes('danmaku=1')) {
  throw new Error('Danmaku state did not persist across re-render on same turn.id: ' + fr2?.src);
}

// 5. cmdk-palette.js & app-shortcuts.js: cmd:screen-vision, cmd:cam-vision, Alt+S, /screen
for (const adminFlag of [true, false]) {
  let screenCount = 0;
  let camCount = 0;
  const listEl = makeMockEl('ul');
  const inputEl = { value: '', addEventListener() {}, focus() {} };
  const dlgEl = { open: true, showModal() { this.open = true; }, close() { this.open = false; } };
  const ctrl = createCmdkPaletteController({
    dlgEl, inputEl, listEl,
    isAdmin: () => adminFlag,
    getMode: () => 'simulated',
    getState: () => ({}),
    onScreenVision: () => { screenCount += 1; },
    onCamVision: () => { camCount += 1; },
  });
  ctrl.renderList('Alt+S');
  const screenItem = listEl.children.find((li) => (li.innerHTML || '').includes('Alt+S') && (li.innerHTML || '').includes('MOSS'));
  if (!screenItem) throw new Error('cmd:screen-vision missing for admin=' + adminFlag);
  screenItem.click();
  ctrl.renderList(MESSAGES['zh-CN']['cmd.cam_vision']);
  const camItem = listEl.children.find((li) => (li.innerHTML || '').includes(MESSAGES['zh-CN']['cmd.cam_vision']));
  if (!camItem) throw new Error('cmd:cam-vision missing for admin=' + adminFlag);
  camItem.click();
  if (screenCount !== 1 || camCount !== 1) {
    throw new Error('CmdK vision callbacks failed for admin=' + adminFlag);
  }
}

let scScreen = 0;
let scCam = 0;
const keyListeners = {};
const sc = createAppShortcuts({
  onScreenVision: () => { scScreen += 1; },
  onCamVision: () => { scCam += 1; },
  keyTarget: {
    addEventListener(ev, fn) { (keyListeners[ev] ||= []).push(fn); },
    removeEventListener() {},
  },
  eventTarget: null,
});
sc.handleSlashCommand('screen-vision');
let altPrevented = false;
for (const fn of keyListeners.keydown || []) {
  fn({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, key: 's', preventDefault() { altPrevented = true; } });
}
sc.getCmdkHandlers().onScreenVision();
sc.getCmdkHandlers().onCamVision();
if (scScreen !== 3 || scCam !== 1 || !altPrevented) {
  throw new Error('app-shortcuts vision wiring mismatch: ' + JSON.stringify({ scScreen, scCam, altPrevented }));
}

console.log('V105_JS_UNIT_OK');
"""
    gate_static_audit.run_cmd(["node", "--input-type=module", "-e", node_script], label="v105 JS vision & bilibili multi-P units")
    print("  [OK] js_v105_units")


async def main() -> None:
    test_arch_and_static_gates()
    await test_online_bilibili_multip_and_seek()
    test_intent_parser_multip_and_seek()
    await test_http_bilibili_pages_route()
    test_js_v105_units()
    print("V105_BILI_MULTIP_AND_VISION_OK")


if __name__ == "__main__":
    asyncio.run(main())
