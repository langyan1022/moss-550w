"""Offline verification suite for MOSS v10.4 Big Architecture Subtraction & Mobile Inline Bilibili Parity:
  1. Tightened FILE_LINE_LIMITS (>= 47 entries: console.css <= 2900, core.py <= 1450,
     console-hud.css <= 720, core_routing_mixin.py <= 360, mobile/bilibili-turn-view.js <= 160).
  2. Actual line counts (console.css <= 2820, console-hud.css <= 700, core.py <= 1350,
     core_routing_mixin.py <= 340, mobile/bilibili-turn-view.js <= 140, mobile.js <= 780,
     console-emotion-think.css <= 870).
  3. Architecture & static gates: index.html links /styles/console-hud.css, release_gate.py
     wiring, audit_python_architecture(), audit_js_esm_hygiene(), audit_js_contracts(),
     fui_lint 0/0/0, and isolated temp-dir line-limit enforcement.
  4. Node ESM unit test for fui/public/js/mobile/bilibili-turn-view.js: zero bare document.*,
     untrusted URL & non-Bilibili rejection, autoplay=0&danmaku=0 default iframe,
     Danmaku toggle switches danmaku=1, candidate pill #2 switch updates bvid/src & triggers onSelectItem.
"""

from __future__ import annotations

import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import gate_static_audit  # noqa: E402
import release_gate  # noqa: E402
from testkit.domain_verifiers import bilibili_suite_registered  # noqa: E402


def _check(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(f"CHECK FAILED: {msg}")


def test_subtraction_and_arch_gates() -> None:
    limits = release_gate.FILE_LINE_LIMITS
    _check(len(limits) >= 47, f"Expected FILE_LINE_LIMITS >= 47, got {len(limits)}")

    for rel, max_cap in (
        ("fui/public/styles/console.css", 2900),
        ("core.py", 1450),
        ("fui/public/styles/console-hud.css", 720),
        ("core_routing_mixin.py", 360),
        ("fui/public/js/mobile/bilibili-turn-view.js", 160),
    ):
        val = limits.get(rel)
        _check(isinstance(val, int) and 0 < val <= max_cap, f"Bad FILE_LINE_LIMITS[{rel!r}]: {val} (expected <= {max_cap})")

    for rel, hard_max in (
        ("fui/public/styles/console.css", 2820),
        ("fui/public/styles/console-hud.css", 700),
        ("core.py", 1350),
        ("core_routing_mixin.py", 340),
        ("fui/public/js/mobile/bilibili-turn-view.js", 140),
        ("fui/public/js/mobile.js", 780),
        ("fui/public/styles/console-emotion-think.css", 870),
    ):
        p = ROOT / rel
        _check(p.is_file(), f"Required file missing: {rel}")
        cnt = len(p.read_text(encoding="utf-8").splitlines())
        _check(cnt <= hard_max, f"{rel} has {cnt}L > {hard_max}L budget")

    index_html = (gate_static_audit.FUI_PUBLIC / "index.html").read_text(encoding="utf-8")
    _check("/styles/console-hud.css" in index_html, "index.html must link /styles/console-hud.css")

    rg_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check(
        bilibili_suite_registered("v104_subtraction_and_mobile_bili", "testkit.bilibili_checks.mobile", rg_src),
        "release_gate.py Stage 2 missing the mobile Bilibili suite",
    )

    gate_static_audit.audit_python_architecture()
    gate_static_audit.audit_js_esm_hygiene()
    gate_static_audit.audit_js_contracts()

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

    for rel in (
        "fui/public/styles/console-hud.css",
        "core_routing_mixin.py",
        "fui/public/js/mobile/bilibili-turn-view.js",
    ):
        lim = limits[rel]
        with tempfile.TemporaryDirectory(prefix="v104-lim-") as td:
            r = Path(td)
            target = r / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("# line\n" * (lim + 1), encoding="utf-8")
            try:
                gate_static_audit.audit_python_architecture(root=r, check_line_limits=True)
            except RuntimeError as exc:
                _check("exceeds line limit" in str(exc), f"Unexpected line-limit error for {rel}: {exc}")
            else:
                raise AssertionError(f"Expected RuntimeError when {rel} exceeds {lim}L")
    print("  [OK] subtraction_and_arch_gates")


def test_mobile_bilibili_wiring_and_unit() -> None:
    bili_src = (ROOT / "fui/public/js/mobile/bilibili-turn-view.js").read_text(encoding="utf-8")
    cleaned = gate_static_audit._strip_js_comments_and_strings(bili_src, strip_strings=False)
    _check(
        not re.search(r"\bdocument\.", cleaned),
        "Bare document.* reference found in fui/public/js/mobile/bilibili-turn-view.js",
    )

    mobile_src = (ROOT / "fui/public/js/mobile.js").read_text(encoding="utf-8")
    _check("./mobile/bilibili-turn-view.js" in mobile_src, "mobile.js missing bilibili-turn-view.js import")
    _check("renderMobileBilibiliTurn" in mobile_src, "mobile.js missing renderMobileBilibiliTurn call")
    _check("turn.media?.selected?.media_id" in mobile_src, "mobile.js extraSig missing turn.media?.selected?.media_id")
    _check("/api/media-select" in mobile_src, "mobile.js missing /api/media-select call")

    css_src = (ROOT / "fui/public/styles/console-emotion-think.css").read_text(encoding="utf-8")
    for sel in (".m-bili", ".m-bili__wrap", ".m-bili__frame", ".m-bili__bar", ".m-bili__meta", ".m-bili__pills", ".m-bili__pill"):
        _check(sel in css_src, f"console-emotion-think.css missing {sel}")

    node_script = r"""
import { renderMobileBilibiliTurn } from './fui/public/js/mobile/bilibili-turn-view.js';

function makeMockEl(tag = 'div') {
  const attrs = {};
  const listeners = {};
  const el = {
    tagName: tag.toUpperCase(),
    className: '',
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
    addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); },
    click() { (listeners.click || []).forEach((fn) => fn({ currentTarget: el })); },
    querySelectorAll(sel) {
      const out = [];
      const match = (node) => {
        if (sel.startsWith('.')) return (node.className || '').split(/\s+/).includes(sel.slice(1));
        const mAttr = sel.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
        if (mAttr) {
          const val = node.getAttribute(mAttr[1]);
          return mAttr[2] === undefined ? val !== null : val === mAttr[2];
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

const mockDoc = { createElement: (tag) => makeMockEl(tag) };
globalThis.localStorage = { getItem: () => null, setItem: () => {} };

// 1. Rejects non-Bilibili & untrusted URLs
for (const badTurn of [
  null,
  {},
  { id: 't1', media: { selected: { kind: 'audio', media_id: 'a1', provider: 'navidrome' } } },
  { id: 't2', media: { selected: { embed_kind: 'bilibili', embed_url: 'javascript:alert(1)' } } },
  { id: 't3', media: { selected: { embed_url: 'https://evil.example/player.html?bvid=BV18j411T7Dp' } } },
  { id: 't4', media: { selected: { embed_kind: 'bilibili', bvid: 'BV18j411T7Dp', embed_url: 'http://player.bilibili.com/player.html?bvid=BV18j411T7Dp' } } },
  { id: 't5', media: { selected: { provider: 'bilibili', bvid: 'invalid_bv' } } },
]) {
  if (renderMobileBilibiliTurn(badTurn, { doc: mockDoc }) !== null) {
    throw new Error('Should reject bad turn: ' + JSON.stringify(badTurn));
  }
}

// 2. Renders valid Bilibili turn with autoplay=0&danmaku=0, Danmaku toggle, and candidate pill switch
const item1 = {
  media_id: 'bili_BV18j411T7Dp',
  kind: 'video',
  provider: 'bilibili',
  embed_kind: 'bilibili',
  bvid: 'BV18j411T7Dp',
  title: '550W 实机测试',
  artist: 'MOSS_DEV',
  duration_text: '03:15',
  embed_url: 'https://player.bilibili.com/player.html?bvid=BV18j411T7Dp',
};
const item2 = {
  media_id: 'bili_BV1Ab411c7De',
  kind: 'video',
  provider: 'bilibili',
  embed_kind: 'bilibili',
  bvid: 'BV1Ab411c7De',
  title: '数字生命计划',
  artist: '图恒宇',
  duration_text: '05:20',
  embed_url: 'https://player.bilibili.com/player.html?bvid=BV1Ab411c7De',
};
const turn = {
  id: 'turn-v104-1',
  chat_id: 'chat-v104',
  media: { provider: 'bilibili', selected: item1, items: [item1, item2] },
};

const selectedCalls = [];
const root = renderMobileBilibiliTurn(turn, {
  doc: mockDoc,
  onSelectItem: (tr, it, idx) => selectedCalls.push({ trId: tr.id, mediaId: it.media_id, bvid: it.bvid, idx }),
});
if (!root || root.className !== 'm-bili' || root.getAttribute('data-bvid') !== 'BV18j411T7Dp') {
  throw new Error('Bad root .m-bili element');
}
const iframe = root.querySelector('.m-bili__frame');
if (!iframe || !iframe.src.includes('bvid=BV18j411T7Dp') || !iframe.src.includes('autoplay=0') || !iframe.src.includes('danmaku=0')) {
  throw new Error('Unexpected initial iframe src: ' + iframe?.src);
}
if (iframe.getAttribute('referrerpolicy') !== 'no-referrer' || !String(iframe.getAttribute('sandbox') || '').includes('allow-scripts')) {
  throw new Error('Missing iframe security attributes');
}
const openLink = root.querySelector('[data-m-bili-open]');
if (!openLink || openLink.href !== 'https://www.bilibili.com/video/BV18j411T7Dp') {
  throw new Error('Unexpected external link href: ' + openLink?.href);
}

// Toggle danmaku on
const dmBtn = root.querySelector('[data-m-bili-danmaku]');
if (!dmBtn || dmBtn.getAttribute('aria-pressed') !== 'false') {
  throw new Error('Danmaku button should start aria-pressed=false');
}
dmBtn.click();
if (dmBtn.getAttribute('aria-pressed') !== 'true' || !iframe.src.includes('danmaku=1')) {
  throw new Error('Danmaku toggle failed: ' + iframe.src);
}

// Click candidate pill #2
const pills = root.querySelectorAll('.m-bili__pill');
if (pills.length !== 2 || pills[0].getAttribute('aria-current') !== 'true' || pills[1].getAttribute('aria-current') !== 'false') {
  throw new Error('Unexpected candidate pills initial state');
}
pills[1].click();
if (root.getAttribute('data-bvid') !== 'BV1Ab411c7De' || !iframe.src.includes('bvid=BV1Ab411c7De')) {
  throw new Error('Candidate switch did not update data-bvid/src: ' + iframe.src);
}
if (pills[0].getAttribute('aria-current') !== 'false' || pills[1].getAttribute('aria-current') !== 'true') {
  throw new Error('Candidate switch did not update aria-current');
}
if (openLink.href !== 'https://www.bilibili.com/video/BV1Ab411c7De') {
  throw new Error('Candidate switch did not update external link href: ' + openLink.href);
}
if (selectedCalls.length !== 1 || selectedCalls[0].mediaId !== 'bili_BV1Ab411c7De' || selectedCalls[0].idx !== 2) {
  throw new Error('Unexpected onSelectItem calls: ' + JSON.stringify(selectedCalls));
}
console.log('V104_MOBILE_BILI_JS_UNIT_OK');
"""
    gate_static_audit.run_cmd(
        ["node", "--input-type=module", "-e", node_script],
        label="v104 mobile bilibili-turn-view unit",
    )
    print("  [OK] mobile_bilibili_wiring_and_unit")


def main() -> None:
    test_subtraction_and_arch_gates()
    test_mobile_bilibili_wiring_and_unit()
    print("V104_SUBTRACTION_AND_MOBILE_BILI_OK")


if __name__ == "__main__":
    main()
