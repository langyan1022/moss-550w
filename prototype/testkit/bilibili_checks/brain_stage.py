"""Offline isolated verification suite for MOSS v10.6:
  Brain `play_bilibili_video` Tool (#53), Zero-Overlap `#stage-ops-hud`, &
  Frameless Holographic `#stage-think-matrix`.

  1. Monotonic static & architecture gates:
     - ToolSpec / TOOL_DISPLAY_NAMES / runtime_log.TOOLS / TOOL_HANDLERS sync
       (len(ALL_TOOL_SPECS) >= 53, 'play_bilibili_video' registered in all 4)
     - audit_python_architecture(), audit_js_esm_hygiene(), audit_js_contracts(),
       fui_lint 0 blocker / 0 major / 0 minor, release_gate.py Stage 2 wiring
  2. Brain routing & handler unit tests (offline, zero LLM calls):
     - select_tools_for_turn(...) includes 'play_bilibili_video' for video/movie/Bilibili
       queries & BV IDs (for BOTH host CS and guest C), without breaking weather/music
     - _h_list_capabilities mentions B站 / bilibili for BOTH host CS and guest C
     - _h_play_bilibili_video with mocked moss.resolve_media_execution invokes
       bilibili_search / bilibili_video, updates turn media (provider == 'bilibili',
       selected.embed_kind == 'bilibili'), and returns clean reply
  3. CSS & Stage HUD Node ESM unit tests:
     - console-neural.css .moss-stage-ops has bottom >= 120px (zero overlap with #stage-caption)
     - console-emotion-think.css .moss-think-matrix and .moss-think-matrix__canvas
       use background: transparent
     - stage-think-canvas.js calls clearRect with zero full-frame opaque fillRect & zero shadowBlur
     - stage-ops-hud.js keeps containerEl.hidden === true for ordinary speaking-only
       { speaking: true }, while showing hidden === false for live, paused, listening,
       and active_delegations
"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
import re
import subprocess
import sys
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import gate_static_audit  # noqa: E402
from testkit.domain_verifiers import bilibili_suite_registered  # noqa: E402
import runtime_log  # noqa: E402
from brain.handler_core import _h_list_capabilities  # noqa: E402
from brain.handlers import BrainTurnContext, TOOL_HANDLERS, _h_play_bilibili_video  # noqa: E402
from brain.registry import ALL_TOOL_SPECS, TOOL_BY_NAME, TOOL_DISPLAY_NAMES  # noqa: E402
from brain.router import select_tools_for_turn  # noqa: E402


def _check(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(f"CHECK FAILED: {msg}")


def test_static_and_arch_gates() -> None:
    _check(len(ALL_TOOL_SPECS) >= 53, f"Expected len(ALL_TOOL_SPECS) >= 53, got {len(ALL_TOOL_SPECS)}")
    _check("play_bilibili_video" in TOOL_BY_NAME, "play_bilibili_video missing from TOOL_BY_NAME")
    _check("play_bilibili_video" in TOOL_DISPLAY_NAMES, "play_bilibili_video missing from TOOL_DISPLAY_NAMES")
    _check("play_bilibili_video" in runtime_log.TOOLS, "play_bilibili_video missing from runtime_log.TOOLS")
    _check("play_bilibili_video" in TOOL_HANDLERS, "play_bilibili_video missing from TOOL_HANDLERS")

    spec_names = {s.name for s in ALL_TOOL_SPECS}
    _check(set(TOOL_DISPLAY_NAMES) == spec_names, f"TOOL_DISPLAY_NAMES drift: {spec_names ^ set(TOOL_DISPLAY_NAMES)}")
    _check(
        all(runtime_log.TOOLS.get(k) == v for k, v in TOOL_DISPLAY_NAMES.items()),
        "runtime_log.TOOLS drifted from TOOL_DISPLAY_NAMES",
    )
    _check(spec_names <= set(TOOL_HANDLERS), f"Handlers missing specs: {spec_names - set(TOOL_HANDLERS)}")

    gate_static_audit.audit_python_architecture()
    gate_static_audit.audit_js_esm_hygiene()
    gate_static_audit.audit_js_contracts()

    _check(gate_static_audit.FUI_LINT.is_file(), f"fui_lint.py not found at {gate_static_audit.FUI_LINT}")
    env = {**os.environ, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"}
    lint_proc = subprocess.run(
        [sys.executable, str(gate_static_audit.FUI_LINT), str(gate_static_audit.FUI_PUBLIC)],
        cwd=str(ROOT),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    lint_out = (lint_proc.stdout + "\n" + lint_proc.stderr).strip()
    _check(
        lint_proc.returncode == 0 and bool(re.search(r"0 blocker\s*[·•]\s*0 major\s*[·•]\s*0 minor", lint_out)),
        f"fui_lint failed or non-zero findings:\n{lint_out}",
    )

    rg_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check(
        bilibili_suite_registered("v106_brain_bili_and_holo_stage", "testkit.bilibili_checks.brain_stage", rg_src),
        "release_gate.py Stage 2 missing the Brain Bilibili and Holo stage suite",
    )
    print("  [OK] static_and_arch_gates")


async def test_brain_routing_and_capabilities() -> None:
    video_queries = (
        "帮我找部适合瘫着看的电影放一下",
        "你不是接了B站吗，放个流浪地球550W解说",
        "推荐个纪录片视频放一下",
        "BV18j411T7Dp",
    )
    for is_host in (True, False):
        role = "CS" if is_host else "C"
        for model_id in ("aliyun", "local"):
            for query in video_queries:
                selected = {t["name"] for t in select_tools_for_turn(model_id, query, is_host_owner=is_host)}
                _check(
                    "play_bilibili_video" in selected,
                    f"play_bilibili_video missing for {role}/{model_id} query={query!r}: {sorted(selected)}",
                )

            weather_tools = {t["name"] for t in select_tools_for_turn(model_id, "今天上海天气怎么样", is_host_owner=is_host)}
            _check("get_weather" in weather_tools, f"get_weather missing for {role}/{model_id}: {sorted(weather_tools)}")
            _check("play_bilibili_video" not in weather_tools, f"play_bilibili_video leaked into weather for {role}/{model_id}")

            song_tools = {
                t["name"] for t in select_tools_for_turn(model_id, "放一首周杰伦的歌", is_host_owner=is_host, song_requested=True)
            }
            _check("play_song" in song_tools, f"play_song missing for {role}/{model_id}: {sorted(song_tools)}")
            _check("play_bilibili_video" not in song_tools, f"play_bilibili_video leaked into music for {role}/{model_id}")

    fake_moss = SimpleNamespace(
        self_diagnostics=lambda owner: {
            "brain": {"active_model": "qwen35-4b", "active_provider": "local", "provider_available": True, "healthy_backups": [], "memory_backend": "sqlite"},
            "subsystems": {"online_music_active": True, "online_music_sources": ["audius"], "home_assistant_mode": "off"},
            "cognition": {"memories": 0, "soul_traits": 0, "rsi_active_lessons": 0, "sag_events": 0},
        }
    )
    for is_host in (True, False):
        turn = {"id": "t-cap", "chat_id": "c-cap", "user": "你能干嘛"}
        ctx = BrainTurnContext(
            moss=fake_moss, turn=turn, token=SimpleNamespace(cancelled=False), client=None,
            text="你能干嘛", colloquial_text="你能干嘛", weather_text="你能干嘛", earlier={},
            turn_owner="MOSS" if is_host else "OP01", is_host_owner=is_host,
            ignore_memory=False, allow_personal=True, named=None, jev=None,
            previous_weather=None, weather_versions=None, nearby_location=None, location=None,
            day_follow=None, short_follow=None, follow_forecast=False,
            song_requested=False, offered_song=False, used=[],
            current_row=lambda: turn, retain_weather_memory=lambda *a, **kw: None,
            lookup_weather=lambda *a, **kw: None,
        )
        out = await _h_list_capabilities(ctx, {})
        _check(
            ("B站" in out or "bilibili" in out.lower()),
            f"_h_list_capabilities missing Bilibili mention for is_host={is_host}: {out!r}",
        )

    print("  [OK] brain_routing_and_capabilities")


async def test_play_bilibili_video_handler() -> None:
    calls: list[dict] = []

    class _FakeMoss:
        closing = False

        def _get(self, turn_id):
            return turns_by_id.get(turn_id, turn)

        def _media_context(self, chat_id=None):
            return {"chat_id": chat_id}

        def _update(self, row, **kwargs):
            row.update(kwargs)

        async def resolve_media_execution(self, intent, context, turn_arg, *, user_text=""):
            calls.append({"intent": dict(intent), "user_text": user_text})
            bvid = intent.get("bvid") or "BV18j411T7Dp"
            title = "治愈电影解说精选" if intent.get("action") == "bilibili_search" else f"视频 {bvid}"
            item = {
                "media_id": f"bili_{bvid}",
                "kind": "video",
                "provider": "bilibili",
                "embed_kind": "bilibili",
                "bvid": bvid,
                "title": title,
                "artist": "MOSS_UP",
                "embed_url": f"https://player.bilibili.com/player.html?bvid={bvid}&p=1&autoplay=1&danmaku=0",
                "source_kind": "online",
            }
            view = {
                "action": intent.get("action"),
                "kind": "video",
                "provider": "bilibili",
                "query": intent.get("query") or bvid,
                "items": [item],
                "selected": item,
                "autoplay": bool(intent.get("play", True)),
                "play_mode": "video",
            }
            return f"已在 VID-02 播放器中为你打开《{title}》。", view

    turn = {"id": "turn-v106-bili", "chat_id": "chat-v106", "user": "找个治愈电影解说放一下"}
    turn_bv = {"id": "turn-v106-bv", "chat_id": "chat-v106", "user": "打开 BV18j411T7Dp"}
    turns_by_id = {turn["id"]: turn, turn_bv["id"]: turn_bv}
    moss = _FakeMoss()
    ctx = BrainTurnContext(
        moss=moss, turn=turn, token=SimpleNamespace(cancelled=False), client=None,
        text="找个治愈电影解说放一下", colloquial_text="找个治愈电影解说放一下", weather_text="",
        earlier={}, turn_owner="OP01", is_host_owner=False,
        ignore_memory=False, allow_personal=True, named=None, jev=None,
        previous_weather=None, weather_versions=None, nearby_location=None, location=None,
        day_follow=None, short_follow=None, follow_forecast=False,
        song_requested=False, offered_song=False, used=[],
        current_row=lambda: turn, retain_weather_memory=lambda *a, **kw: None,
        lookup_weather=lambda *a, **kw: None,
    )
    reply = await _h_play_bilibili_video(ctx, {"query": "治愈电影解说"})
    _check(len(calls) == 1, f"Expected 1 resolve_media_execution call, got {calls}")
    _check(calls[0]["intent"].get("action") == "bilibili_search", f"Expected bilibili_search intent, got {calls[0]}")
    _check(calls[0]["intent"].get("query") == "治愈电影解说", f"Unexpected query in intent: {calls[0]}")
    _check(turn.get("media_in_flight") is False, f"media_in_flight was not cleared: {turn.get('media_in_flight')}")
    media = turn.get("media") or {}
    _check(media.get("provider") == "bilibili", f"Expected media.provider == 'bilibili', got {media}")
    _check((media.get("selected") or {}).get("embed_kind") == "bilibili", f"Expected selected.embed_kind == 'bilibili', got {media}")
    _check(isinstance(reply, str) and "治愈电影解说" in reply, f"Unexpected handler reply: {reply!r}")

    ctx_bv = BrainTurnContext(
        moss=moss, turn=turn_bv, token=SimpleNamespace(cancelled=False), client=None,
        text="打开 BV18j411T7Dp", colloquial_text="打开 BV18j411T7Dp", weather_text="",
        earlier={}, turn_owner="MOSS", is_host_owner=True,
        ignore_memory=False, allow_personal=True, named=None, jev=None,
        previous_weather=None, weather_versions=None, nearby_location=None, location=None,
        day_follow=None, short_follow=None, follow_forecast=False,
        song_requested=False, offered_song=False, used=[],
        current_row=lambda: turn_bv, retain_weather_memory=lambda *a, **kw: None,
        lookup_weather=lambda *a, **kw: None,
    )
    reply_bv = await _h_play_bilibili_video(ctx_bv, {"bvid": "BV18j411T7Dp", "page": 2, "start_s": 45})
    _check(len(calls) == 2 and calls[1]["intent"].get("action") == "bilibili_video", f"Expected bilibili_video intent: {calls}")
    _check(calls[1]["intent"].get("bvid") == "BV18j411T7Dp" and calls[1]["intent"].get("page") == 2 and calls[1]["intent"].get("start_s") == 45, f"Unexpected BV intent: {calls[1]}")
    _check((turn_bv.get("media") or {}).get("provider") == "bilibili" and "BV18j411T7Dp" in reply_bv, f"Unexpected BV turn/reply: {turn_bv}, {reply_bv!r}")
    print("  [OK] play_bilibili_video_handler")


def test_css_and_stage_hud_units() -> None:
    neural_css = (gate_static_audit.FUI_PUBLIC / "styles" / "console-neural.css").read_text(encoding="utf-8")
    ops_blocks = re.findall(r"(?:^|\n)\s*\.moss-stage-ops\s*\{([^}]*)\}", neural_css, re.S)
    _check(bool(ops_blocks), "console-neural.css missing .moss-stage-ops rule block")
    found_bottom_vals: list[int] = []
    for blk in ops_blocks:
        m_bot = re.search(r"\bbottom\s*:\s*(\d+)px\s*;", blk)
        if m_bot:
            found_bottom_vals.append(int(m_bot.group(1)))
    _check(
        bool(found_bottom_vals) and all(v >= 120 for v in found_bottom_vals),
        f".moss-stage-ops bottom must be >= 120px across breakpoints, got {found_bottom_vals}",
    )

    think_css = (gate_static_audit.FUI_PUBLIC / "styles" / "console-emotion-think.css").read_text(encoding="utf-8")
    m_matrix = re.search(r"(?:^|\n)\s*\.moss-think-matrix\s*\{([^}]*)\}", think_css, re.S)
    m_canvas = re.search(r"(?:^|\n)\s*\.moss-think-matrix__canvas\s*\{([^}]*)\}", think_css, re.S)
    _check(m_matrix is not None and re.search(r"\bbackground\s*:\s*transparent\b", m_matrix.group(1)) is not None,
           ".moss-think-matrix must use background: transparent")
    _check(m_canvas is not None and re.search(r"\bbackground\s*:\s*transparent\b", m_canvas.group(1)) is not None,
           ".moss-think-matrix__canvas must use background: transparent")

    node_script = r"""
import assert from 'node:assert/strict';

function makeEl(tag, { id = '', classes = [], parent = null } = {}) {
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    id,
    className: classes.join(' '),
    hidden: false,
    disabled: false,
    type: '',
    textContent: '',
    title: '',
    dataset: {},
    style: {},
    children: [],
    parentElement: parent,
    isConnected: true,
    classList: {
      add(...cs) { const s = new Set(el.className.split(/\s+/).filter(Boolean)); cs.forEach((c) => s.add(c)); el.className = [...s].join(' '); },
      remove(...cs) { const s = new Set(el.className.split(/\s+/).filter(Boolean)); cs.forEach((c) => s.delete(c)); el.className = [...s].join(' '); },
      contains(c) { return el.className.split(/\s+/).includes(c); },
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    removeAttribute(k) { attrs.delete(k); if (k.startsWith('data-')) delete el.dataset[k.slice(5)]; },
    append(...nodes) { for (const n of nodes) { if (n && n.tagName === '#FRAGMENT') el.children.push(...n.children); else el.children.push(n); } },
    replaceChildren(...nodes) { el.children.length = 0; el.append(...nodes); },
    addEventListener(t, fn) { if (!listeners.has(t)) listeners.set(t, new Set()); listeners.get(t).add(fn); },
    set innerHTML(v) { el._html = String(v); },
    get innerHTML() { return el._html || ''; },
  };
  return el;
}

const mockDoc = {
  hidden: false,
  createElement: (tag) => makeEl(tag),
  createDocumentFragment: () => makeEl('#FRAGMENT'),
};
globalThis.document = mockDoc;

// 1. stage-think-canvas.js: transparent clearRect, zero full-frame opaque fillRect, zero shadowBlur
const { drawQuantumPulseMatrix } = await import('./fui/public/js/stage-think-canvas.js');
const stats = { clearRects: 0, fullFrameFillRects: 0, shadowViolations: 0, totalFillRects: 0 };
let shadowBlurVal = 0;
const w = 352, h = 124;
const mockCtx = {
  fillStyle: '',
  strokeStyle: '',
  lineWidth: 1,
  font: '',
  textAlign: 'left',
  textBaseline: 'alphabetic',
  globalAlpha: 1,
  get shadowBlur() { return shadowBlurVal; },
  set shadowBlur(v) { shadowBlurVal = v; if (Number(v) > 0) stats.shadowViolations += 1; },
  save() {}, restore() {}, setTransform() {}, translate() {}, rotate() {}, setLineDash() {},
  beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, rect() {}, clip() {}, arc() {}, stroke() {}, fill() {}, strokeRect() {},
  fillText() {},
  clearRect(x, y, cw, ch) {
    if (x === 0 && y === 0 && cw >= w && ch >= h) stats.clearRects += 1;
  },
  fillRect(x, y, rw, rh) {
    stats.totalFillRects += 1;
    if (x <= 0 && y <= 0 && rw >= w && rh >= h) stats.fullFrameFillRects += 1;
  },
};
const mockCanvas = { width: w, height: h, getBoundingClientRect: () => ({ width: w, height: h }) };
drawQuantumPulseMatrix(mockCtx, mockCanvas, {
  turnId: 't106', phase: 'tools', phaseIdx: 3, startedAtMs: 0,
  route: '550W', model: 'QWEN', toolCount: 1, activeToolLabel: 'B站检索', memoryHits: 2,
}, 1250, { dpr: 1, reduced: false, frozen: false });

assert.ok(stats.clearRects >= 1, `Expected full-frame clearRect, got ${JSON.stringify(stats)}`);
assert.equal(stats.fullFrameFillRects, 0, `Forbidden full-frame opaque fillRect detected: ${JSON.stringify(stats)}`);
assert.equal(stats.shadowViolations, 0, `Forbidden shadowBlur detected: ${JSON.stringify(stats)}`);

// 2. stage-ops-hud.js: ordinary speaking-only stays hidden, while live/paused/listening/delegations show
const { createStageOpsHudController } = await import('./fui/public/js/stage-ops-hud.js');
const opsContainer = makeEl('aside', { id: 'stage-ops-hud' });
opsContainer.hidden = true;
const hud = createStageOpsHudController({ containerEl: opsContainer });

hud.setVoiceTelemetry({ speaking: true });
assert.equal(opsContainer.hidden, true, 'Ordinary speaking-only { speaking: true } must keep #stage-ops-hud hidden');

hud.setVoiceTelemetry({ live: true, speaking: true });
assert.equal(opsContainer.hidden, false, '{ live: true, speaking: true } must show #stage-ops-hud');

hud.setVoiceTelemetry({ paused: true });
assert.equal(opsContainer.hidden, false, '{ paused: true } must show #stage-ops-hud');

hud.setVoiceTelemetry({ listening: true });
assert.equal(opsContainer.hidden, false, '{ listening: true } must show #stage-ops-hud');

hud.setVoiceTelemetry({ speaking: true });
assert.equal(opsContainer.hidden, true, 'Returning to ordinary speaking-only must hide #stage-ops-hud again');

hud.update({ active_delegations: [{ turn_id: 'del-106', kind: 'web_search', label: '全网检索' }] });
assert.equal(opsContainer.hidden, false, 'active_delegations must show #stage-ops-hud even while speaking');

console.log('V106_STAGE_HUD_JS_OK');
"""
    gate_static_audit.run_cmd(["node", "--input-type=module", "-e", node_script], label="v106 stage-think-canvas & stage-ops-hud ESM units")
    print("  [OK] css_and_stage_hud_units")


async def main() -> None:
    test_static_and_arch_gates()
    await test_brain_routing_and_capabilities()
    await test_play_bilibili_video_handler()
    test_css_and_stage_hud_units()
    print("V106_BRAIN_BILI_AND_HOLO_STAGE_OK")


if __name__ == "__main__":
    asyncio.run(main())
