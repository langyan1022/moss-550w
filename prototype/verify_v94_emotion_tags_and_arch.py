"""Offline isolated verification suite for MOSS v9.4 Slice 1:
  1. 18-emotion unified catalog completeness, immutability & BenBen mood mapping
  2. strip_emotion_markup (inline tags, code/markdown link/OmniVoice cue preservation)
  3. analyze_turn_emotion across all 5 families, negation guards, error status & personality bias
  4. Core turn emotion tagging & markup stripping on replied/error turns
  5. resolve_voice_prosody clamping/warm_voice, OmniVoice cache isolation & backend payload forwarding
  6. HTTP GET /api/voice/emotions (C & CS -> 200, zero 403) + POST /api/speak & /api/speak-batch emotion handling
  7. Architecture gates: LEAF_NO_BRAIN_MODULES >= 18, FILE_LINE_LIMITS >= 26, AST hygiene & release_gate wiring
"""

from __future__ import annotations

import ast
import asyncio
import base64
from io import BytesIO
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import wave

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
from pydantic import SecretStr

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core import Moss  # noqa: E402
import emotion_tags  # noqa: E402
from emotion_tags import (  # noqa: E402
    EMOTION_CATALOG,
    EMOTION_FAMILIES,
    EMOTION_IDS,
    analyze_turn_emotion,
    list_emotion_catalog,
    normalize_emotion_id,
    resolve_voice_prosody,
    strip_emotion_markup,
)
import gate_static_audit  # noqa: E402
from model_catalog import Profile  # noqa: E402
import release_gate  # noqa: E402
from voice_backends import SpeechBackendRegistry  # noqa: E402
from voice_output import SPEECH_RATES, MossSpeech  # noqa: E402
from voice_routes import install_voice_routes  # noqa: E402


def _check(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(f"CHECK FAILED: {msg}")


def _make_dummy_wav(samples: int = 800) -> bytes:
    buf = BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(b"\x01\x00" * samples)
    return buf.getvalue()


def _audit_ast_hygiene(rel: str, *, forbidden_roots: set[str] | None = None) -> None:
    pf = ROOT / rel
    tree = ast.parse(pf.read_text(encoding="utf-8"), filename=str(pf))
    for node in ast.walk(tree):
        if isinstance(node, ast.ExceptHandler) and node.type is None:
            raise AssertionError(f"Bare except in {rel}:{node.lineno}")
        if forbidden_roots:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    pkg = alias.name.split(".", 1)[0]
                    _check(pkg not in forbidden_roots, f"Forbidden import {alias.name} in {rel}:{node.lineno}")
            elif isinstance(node, ast.ImportFrom):
                pkg = (node.module or "").split(".", 1)[0]
                _check(pkg not in forbidden_roots, f"Forbidden from-import {node.module} in {rel}:{node.lineno}")
    visitor = gate_static_audit._AsyncSleepVisitor()
    visitor.visit(tree)
    _check(not visitor.hits, f"Blocking time.sleep in async def in {rel}: {visitor.hits}")


def test_catalog_and_markup() -> None:
    expected_ids = (
        "calm", "focused", "analytical", "whisper",
        "warm", "empathetic", "encouraging", "proud",
        "happy", "amused", "playful", "sarcastic",
        "curious", "surprised", "awe",
        "somber", "alert", "urgent",
    )
    _check(len(EMOTION_CATALOG) == 18, f"Expected 18 emotions, got {len(EMOTION_CATALOG)}")
    _check(EMOTION_IDS == expected_ids, f"Emotion ID order/set mismatch: {EMOTION_IDS}")
    _check([f["id"] for f in EMOTION_FAMILIES] == ["core", "warmth", "joy", "wonder", "gravity"], "Family list mismatch")

    valid_states = {"data", "ok", "warn", "crit", "idle"}
    req_keys = {
        "id", "code", "family", "label_zh", "label_en", "state",
        "voice_category", "speed_scale", "warm_voice", "vocal_cue",
        "streaming_style", "benben_mood",
    }
    for idx, eid in enumerate(expected_ids, 1):
        entry = EMOTION_CATALOG[eid]
        _check(req_keys.issubset(entry.keys()), f"Missing keys on {eid}: {req_keys - set(entry.keys())}")
        _check(entry["code"] == f"EMO-{idx:02d}", f"Bad code on {eid}: {entry['code']}")
        _check(entry["state"] in valid_states, f"Invalid state on {eid}: {entry['state']}")
        _check(isinstance(entry["warm_voice"], bool), f"warm_voice must be bool on {eid}")
        _check(isinstance(entry["speed_scale"], (int, float)) and 0.85 <= entry["speed_scale"] <= 1.15, f"Bad speed_scale on {eid}")
        _check(isinstance(entry["benben_mood"], str) and bool(entry["benben_mood"]), f"Empty benben_mood on {eid}")

    # Immutability of list_emotion_catalog()
    cat1 = list_emotion_catalog()
    _check(cat1["count"] == 18 and len(cat1["emotions"]) == 18 and len(cat1["families"]) == 5, "Bad catalog envelope")
    cat1["emotions"][0]["label_zh"] = "MUTATED"
    cat1["families"][0]["label_zh"] = "MUTATED"
    cat2 = list_emotion_catalog()
    _check(cat2["emotions"][0]["label_zh"] == "沉稳", "list_emotion_catalog() leaked mutable emotion dict")
    _check(cat2["families"][0]["label_zh"] != "MUTATED", "list_emotion_catalog() leaked mutable family dict")

    # strip_emotion_markup
    clean, tag = strip_emotion_markup("[emo:playful] 没问题，马上安排！")
    _check(clean == "没问题，马上安排！" and tag == "playful", f"Bad emo strip: {(clean, tag)}")

    clean2, tag2 = strip_emotion_markup("[emotion:warm] 辛苦一天了，先歇会儿。")
    _check(clean2 == "辛苦一天了，先歇会儿。" and tag2 == "warm", f"Bad emotion strip: {(clean2, tag2)}")

    clean3, tag3 = strip_emotion_markup("[whisper] 夜深了，小声点说。")
    _check(clean3 == "夜深了，小声点说。" and tag3 == "whisper", f"Bad bare whisper strip: {(clean3, tag3)}")

    # Preserve Markdown links, code blocks, inline code, indentation, and OmniVoice cues
    md_sample = (
        "[emo:analytical] 结论如下：\n"
        "  - 查看 [calm](https://example.com) 文档\n"
        "  - 保留 `[whisper]` 标记\n"
        "```python\nprint('[emo:urgent]')\n```\n"
        "[laughter] 哈哈"
    )
    clean_md, tag_md = strip_emotion_markup(md_sample)
    _check(tag_md == "analytical", f"Expected analytical tag, got {tag_md}")
    _check("[calm](https://example.com)" in clean_md, f"Markdown link corrupted: {clean_md}")
    _check("`[whisper]`" in clean_md, f"Inline code corrupted: {clean_md}")
    _check("print('[emo:urgent]')" in clean_md, f"Code block corrupted: {clean_md}")
    _check("  - 查看" in clean_md, f"Markdown indentation corrupted: {clean_md}")
    _check("[laughter]" in clean_md, f"OmniVoice paralinguistic cue corrupted: {clean_md}")

    plain = "明天北京晴，最低 10 度，最高 21 度。"
    clean_plain, tag_plain = strip_emotion_markup(plain)
    _check(clean_plain == plain and tag_plain is None, f"Plain Chinese modified: {(clean_plain, tag_plain)}")
    partial = "先简要概括，[emotion:analy"
    _check(strip_emotion_markup(partial, streaming=True) == ("先简要概括，", None), "Unfinished emotion leaked")
    _check(strip_emotion_markup(partial) == (partial, None), "Final literal text changed")
    _check(strip_emotion_markup("代码 `x[0` 原样。", streaming=True) == ("代码 `x[0` 原样。", None),
           "Streaming changed bracket in complete code")


def test_analyze_turn_emotion() -> None:
    # Coverage across all 5 families
    family_samples = [
        ("core", "帮我按步骤排障并核对这份清单", "已逐项核对检查项，步骤清单如下。", "focused"),
        ("core", "从概率和架构权衡分析一下这个算法原理", "从时间复杂度与量化指标推演，该架构具备优势。", "analytical"),
        ("core", "夜深了，悄悄告诉我", "嘘，小声点，别吵醒别人。", "whisper"),
        ("warmth", "今天熬得够呛，太累了好委屈", "辛苦一天了，我懂你，先歇会儿别自责。", "empathetic"),
        ("warmth", "我有点担心考不过", "稳住，加油！相信你一定行，你可以的。", "encouraging"),
        ("warmth", "我们成功上线而且 32 套门禁全绿了！", "太棒了，完美交付，真为你自豪！", "proud"),
        ("joy", "讲个笑话呗", "哈哈哈这也太逗了吧，笑死我了！", "amused"),
        ("joy", "皮一下逗你玩呢", "嘿嘿，小彩蛋留给你猜猜看。", "playful"),
        ("wonder", "为什么天空是蓝色的？原理是什么？？", "很有意思的问题，咦，我们可以从瑞利散射探索。", "curious"),
        ("wonder", "居然中奖了？不会吧！", "哇塞，真的没想到，太意外惊喜了！", "surprised"),
        ("wonder", "宇宙的星辰大海真是壮观", "浩瀚星海与宇宙尺度令人无比震撼与敬畏。", "awe"),
        ("gravity", "听说那位前辈离世了", "唉，真是沉重而令人惋惜的遗憾。", "somber"),
        ("gravity", "紧急！线上崩了立刻处理 P0 宕机！！！", "紧急告警，刻不容缓，马上启动应急恢复！", "urgent"),
    ]
    seen_families: set[str] = set()
    for exp_fam, u_txt, r_txt, exp_id in family_samples:
        res = analyze_turn_emotion(u_txt, r_txt)
        _check(res["id"] == exp_id, f"Expected {exp_id} for {u_txt!r}, got {res['id']} ({res})")
        _check(res["family"] == exp_fam, f"Family mismatch for {exp_id}: {res['family']} != {exp_fam}")
        _check(0.35 <= res["intensity"] <= 0.98, f"Intensity out of bounds: {res['intensity']}")
        _check(isinstance(res["secondary"], list), f"secondary must be list: {res}")
        seen_families.add(res["family"])
    _check(seen_families == {"core", "warmth", "joy", "wonder", "gravity"}, f"Not all 5 families covered: {seen_families}")

    # Negation guard: "不累" / "没难过" / "not sad" must NOT trigger empathetic/somber
    neg_zh = analyze_turn_emotion("今天一点也不累，也没难过，就是随便问问天气", "今天北京晴，气温适宜。")
    _check(neg_zh["id"] not in ("empathetic", "somber"), f"ZH negation guard failed: {neg_zh}")

    neg_en = analyze_turn_emotion("I am not tired and not sad at all today", "Good to hear, standing by.")
    _check(neg_en["id"] not in ("empathetic", "somber"), f"EN negation guard failed: {neg_en}")

    # Error status override
    err_res = analyze_turn_emotion("帮我查一下日程", "网络连接失败", status="error")
    _check(err_res["id"] == "alert" and err_res["state"] == "warn", f"Error turn should map to alert: {err_res}")

    # Personality bias on neutral turn
    p_sassy = analyze_turn_emotion("帮我看下这个", "行，看完了。", personality_id="sassy")
    _check(p_sassy["id"] in ("sarcastic", "playful"), f"sassy personality bias missed: {p_sassy}")
    p_warm = analyze_turn_emotion("帮我看下这个", "看完了，在下面。", personality_id="warm")
    _check(p_warm["id"] in ("warm", "empathetic"), f"warm personality bias missed: {p_warm}")
    p_rat = analyze_turn_emotion("帮我看下这个", "结论如下。", personality_id="rational")
    _check(p_rat["id"] in ("analytical", "focused"), f"rational personality bias missed: {p_rat}")

    # Explicit tag priority
    exp_res = analyze_turn_emotion("普通消息", "[emo:awe] 普通回复")
    _check(exp_res["id"] == "awe" and exp_res["intensity"] >= 0.75, f"Explicit inline tag ignored: {exp_res}")

    # BGE 512d narrative storytelling turn promotes verse voice_category without affecting factual bios or short errors
    story_res = analyze_turn_emotion(
        "睡前哄我听一段寓言吧",
        "寒夜里一只迷路的信鸽落在旧驿站的屋檐下，守夜人往窗台撒了一把小米，点亮了煤油灯。天亮时鸽子重新起飞，驿站从此每晚留着那盏小灯。",
    )
    _check(story_res["voice_category"] in ("verse", "verse-warm"), f"Story turn should promote verse voice_category: {story_res}")
    short_err_res = analyze_turn_emotion("再讲一个故事", "这次没能保存长期记忆，请再试一次。")
    _check(short_err_res["voice_category"] == "reply", f"Short failure must stay reply category: {short_err_res}")


def test_resolve_voice_prosody() -> None:
    # Baseline when emotion=None
    base = resolve_voice_prosody("reply", None, SPEECH_RATES["reply"])
    _check(base["speed"] == SPEECH_RATES["reply"] and base["warm_voice"] is False and base["emotion_id"] is None, f"Bad base prosody: {base}")

    # Warm emotion promotes warm_voice even on reply category
    w = resolve_voice_prosody("reply", "whisper", 1.15)
    _check(w["warm_voice"] is True and w["emotion_id"] == "whisper" and w["streaming_style"] == "whisper", f"Bad whisper prosody: {w}")
    _check(0.82 <= w["speed"] < 1.15, f"Expected slower speed for whisper: {w}")

    # Upper & lower speed clamping [0.82, 1.28]
    hi = resolve_voice_prosody("reply", "urgent", 1.40)
    lo = resolve_voice_prosody("verse", "somber", 0.75)
    _check(hi["speed"] == 1.28, f"Expected upper clamp 1.28, got {hi}")
    _check(lo["speed"] == 0.82, f"Expected lower clamp 0.82, got {lo}")

    # Unknown emotion falls back gracefully
    unk = resolve_voice_prosody("warm", "definitely_unknown", 1.05)
    _check(unk["emotion_id"] is None and unk["warm_voice"] is True and unk["speed"] == 1.05, f"Bad unknown fallback: {unk}")


async def test_core_turn_tagging_and_voice_http() -> None:
    wav_bytes = _make_dummy_wav()
    wav_b64 = base64.b64encode(wav_bytes).decode("ascii")

    with tempfile.TemporaryDirectory(prefix="moss-v94-test-") as td:
        folder = Path(td)
        prev_env = {
            k: os.environ.get(k)
            for k in ("MOSS_WINDOWS_REMINDERS", "MOSS_MEM0_ENABLED", "MOSS_SPEECH_PREPARE", "MOSS_KEV_ENABLED")
        }
        os.environ.update(
            MOSS_WINDOWS_REMINDERS="0",
            MOSS_MEM0_ENABLED="0",
            MOSS_SPEECH_PREPARE="0",
            MOSS_KEV_ENABLED="0",
        )
        try:
            # 1. Core turn tagging + markup strip + error tagging
            moss = Moss(folder / "core_data", "http://127.0.0.1:1/v1", "isolated")
            try:
                tid1 = await moss.message("谢谢")
                t1 = moss._get(tid1)
                _check(t1["status"] == "replied" and t1["reply"] == "不客气。", f"Smalltalk reply altered: {t1}")
                _check(isinstance(t1.get("emotion"), dict) and t1["emotion"]["id"] in EMOTION_CATALOG, f"Missing turn emotion: {t1}")

                # Inline markup stripping via _update
                updated = moss._update(t1, status="replied", reply="[emo:playful] 没问题，马上安排！")
                _check(updated["reply"] == "没问题，马上安排！", f"Markup not stripped in core._update: {updated}")
                _check(updated["emotion"]["id"] == "playful", f"Expected playful emotion: {updated['emotion']}")

                # Error turn -> alert
                errored = moss._update(t1, status="error", error="连接后端服务超时")
                _check(errored["emotion"]["id"] == "alert", f"Expected alert on error turn: {errored['emotion']}")

                # Public state() carries turn.emotion cleanly
                st = moss.state()
                _check(st["turns"] and st["turns"][-1]["emotion"]["id"] == "alert", f"State missing turn.emotion: {st['turns']}")
            finally:
                await moss.close()

            # 2. OmniVoice cache isolation & prosody forwarding on MossSpeech
            reg = SpeechBackendRegistry(folder / "speech_reg")
            speech = MossSpeech(folder / "speech_data", backend_registry=reg)
            captured_reqs: list[dict] = []

            async def _fake_start():
                class _FakeWorker:
                    returncode = None
                    stdin = SimpleNamespace(close=lambda: None)

                    async def wait(self):
                        self.returncode = 0
                        return 0

                    def terminate(self):
                        self.returncode = 0

                    def kill(self):
                        self.returncode = 0

                speech.worker = _FakeWorker()

            async def _fake_worker_reply(req, cancel, disconnected, timeout, cancel_event=None):
                captured_reqs.append(dict(req))
                n = len(req.get("lines_text") or [1])
                return {
                    "request_id": req["request_id"],
                    "code": 0,
                    "info": {
                        "mode": "single",
                        "batch_capable": True,
                        "imports_s": 0.0,
                        "load_seconds": 0.0,
                        "generation_seconds": 0.01,
                        "load_durations_s": {},
                    },
                    "audios_b64": [wav_b64] * n,
                }

            speech._start = _fake_start
            speech._worker_reply = _fake_worker_reply

            try:
                out_base = await speech.render("测试语音情感隔离。", lambda: False, category="reply", emotion=None)
                out_whisp = await speech.render("测试语音情感隔离。", lambda: False, category="reply", emotion="whisper")
                out_urg = await speech.render("测试语音情感隔离。", lambda: False, category="reply", emotion="urgent")
                out_whisp_cached = await speech.render("测试语音情感隔离。", lambda: False, category="reply", emotion="whisper")
                _check(out_base == wav_bytes and out_whisp == wav_bytes and out_urg == wav_bytes and out_whisp_cached == wav_bytes, "Bad WAV output")
                _check(len(captured_reqs) == 3, f"Expected 3 uncached renders (none/whisper/urgent) + 1 cache hit, got {len(captured_reqs)}")
                _check(captured_reqs[0]["warm_voice"] is False and "emotion" not in captured_reqs[0], f"Bad baseline req: {captured_reqs[0]}")
                _check(captured_reqs[1]["warm_voice"] is True and captured_reqs[1]["emotion"] == "whisper", f"Bad whisper req: {captured_reqs[1]}")
                _check(captured_reqs[2]["speed"] > captured_reqs[0]["speed"] > captured_reqs[1]["speed"], f"Expected urgent > base > whisper speed: {captured_reqs}")

                # 3. Streaming local & Cloud TTS payload forwarding (emotion + style)
                received_stream: list[dict] = []
                received_cloud: list[dict] = []

                async def _handle_stream(request):
                    received_stream.append(await request.json())
                    return web.Response(body=wav_bytes, content_type="audio/wav")

                async def _handle_cloud(request):
                    received_cloud.append(await request.json())
                    return web.Response(body=wav_bytes, content_type="audio/wav")

                mock_srv_app = web.Application()
                mock_srv_app.router.add_post("/tts", _handle_stream)
                mock_srv_app.router.add_post("/audio/speech", _handle_cloud)

                async with TestServer(mock_srv_app) as mock_srv:
                    stream_url = str(mock_srv.make_url("/tts"))
                    cloud_base = str(mock_srv.make_url(""))
                    await reg.switch_backend(active="streaming_local", streaming_url=stream_url, has_streaming_url=True)
                    await speech.render("流式情感转发测试。", lambda: False, category="reply", emotion="playful")
                    _check(len(received_stream) == 1, f"Expected 1 streaming_local call: {received_stream}")
                    _check(
                        received_stream[0].get("emotion") == "playful" and received_stream[0].get("style") == "playful",
                        f"streaming_local missing emotion/style: {received_stream[0]}",
                    )

                    fake_profiles = lambda: {
                        "aliyun": Profile("aliyun", "阿里云百炼", "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1", "qwen4-max", SecretStr("sk-test-v94"))
                    }
                    # Direct synthesize_cloud_tts test with patched allowed URL via local TestServer
                    reg_cloud = SpeechBackendRegistry(folder / "cloud_reg", profiles_fn=fake_profiles)
                    with tempfile.TemporaryDirectory():
                        import voice_backends as vb_mod

                        orig_ready = vb_mod._cloud_aliyun_ready
                        vb_mod._cloud_aliyun_ready = lambda _fn=None: (True, cloud_base, "sk-test-v94")
                        try:
                            await reg_cloud.synthesize_cloud_tts("云端情感测试", category="reply", emotion="sarcastic", style="deadpan")
                        finally:
                            vb_mod._cloud_aliyun_ready = orig_ready
                    _check(len(received_cloud) == 1, f"Expected 1 cloud_tts call: {received_cloud}")
                    _check(
                        received_cloud[0].get("emotion") == "sarcastic" and received_cloud[0].get("style") == "deadpan",
                        f"cloud_tts missing emotion/style: {received_cloud[0]}",
                    )

                    # Switch back to omnivoice for HTTP route tests
                    await reg.switch_backend(active="omnivoice")

                # 4. HTTP routes: GET /api/voice/emotions (C & CS -> 200) + POST /api/speak & /api/speak-batch
                role_box = {"role": "C"}

                class _DummyVoice:
                    async def close(self):
                        return None

                    async def stream_reset(self, _sid):
                        return None

                async def _read_json_dict(request):
                    body = await request.json()
                    if not isinstance(body, dict):
                        raise ValueError("需要 JSON 对象")
                    return body

                @web.middleware
                async def auth_mw(request, handler):
                    role = role_box["role"]
                    request["moss_identity"] = {"code": "MOSS" if role == "CS" else "OP02", "role": role, "is_admin": role == "CS"}
                    return await handler(request)

                app = web.Application(middlewares=[auth_mw])
                install_voice_routes(
                    app,
                    voice=_DummyVoice(),
                    speech=speech,
                    read_json_dict=_read_json_dict,
                    speech_prepare=False,
                    speech_mic_warm=False,
                    speech_mic_warm_on_activity=False,
                    speech_session_warm=False,
                    can_warm_microphone=lambda: False,
                    root_dir=ROOT,
                )

                async with TestServer(app) as srv:
                    async with TestClient(srv) as client:
                        for role in ("C", "CS"):
                            role_box["role"] = role
                            resp = await client.get("/api/voice/emotions")
                            _check(resp.status == 200, f"{role} GET /api/voice/emotions expected 200, got {resp.status}")
                            body = await resp.json()
                            _check(body["count"] == 18 and len(body["emotions"]) == 18 and len(body["families"]) == 5, f"Bad catalog response for {role}")

                        # Valid emotion on POST /api/speak
                        r_ok = await client.post("/api/speak", json={"text": "路由情感测试。", "category": "reply", "emotion": "awe"})
                        _check(r_ok.status == 200 and r_ok.headers.get("X-MOSS-Emotion") == "awe", f"Bad /api/speak awe: {r_ok.status} {r_ok.headers}")
                        _check(captured_reqs[-1].get("emotion") == "awe" and captured_reqs[-1].get("warm_voice") is True, f"Awe prosody not forwarded: {captured_reqs[-1]}")

                        # Unknown / non-string emotion falls back cleanly without 500
                        for bad_emo in ("nonexistent_mood_xyz", 12345, {"a": 1}):
                            r_fb = await client.post("/api/speak", json={"text": "容错回落测试。", "category": "reply", "emotion": bad_emo})
                            _check(r_fb.status == 200, f"Invalid emotion {bad_emo!r} caused HTTP {r_fb.status}")
                            _check("X-MOSS-Emotion" not in r_fb.headers, f"Invalid emotion should not set X-MOSS-Emotion: {r_fb.headers}")

                        # Batch speak with valid emotion
                        r_batch = await client.post(
                            "/api/speak-batch",
                            json={"texts": ["第一段播报。", "第二段播报。"], "category": "reply", "emotion": "encouraging"},
                        )
                        _check(r_batch.status == 200 and r_batch.headers.get("X-MOSS-Emotion") == "encouraging", f"Bad /api/speak-batch: {r_batch.status}")
                        _check(captured_reqs[-1].get("emotion") == "encouraging", f"Batch emotion not forwarded: {captured_reqs[-1]}")
            finally:
                await speech.close()
        finally:
            for k, v in prev_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v


def test_arch_gates() -> None:
    leaves = release_gate.LEAF_NO_BRAIN_MODULES
    limits = release_gate.FILE_LINE_LIMITS

    _check(len(leaves) >= 18, f"Expected LEAF_NO_BRAIN_MODULES >= 18, got {len(leaves)}")
    _check("emotion_tags.py" in leaves, "emotion_tags.py missing from LEAF_NO_BRAIN_MODULES")
    _check("voice_backends.py" in leaves, "voice_backends.py missing from LEAF_NO_BRAIN_MODULES")

    _check(len(limits) >= 26, f"Expected FILE_LINE_LIMITS >= 26, got {len(limits)}")
    for rel, max_lim in (
        ("emotion_tags.py", 520),
        ("fui/public/js/dialogue.js", 880),
        ("voice_output.py", 980),
        ("voice_backends.py", 920),
    ):
        val = limits.get(rel)
        _check(isinstance(val, int) and 0 < val <= max_lim, f"Bad FILE_LINE_LIMITS[{rel!r}]: {val} (expected <= {max_lim})")

    for rel, hard_max in (
        ("emotion_tags.py", 480),
        ("core.py", 1850),
        ("voice_output.py", 980),
        ("voice_backends.py", 920),
    ):
        cnt = len((ROOT / rel).read_text(encoding="utf-8").splitlines())
        _check(cnt <= hard_max, f"{rel} has {cnt}L > {hard_max}L budget")

    _audit_ast_hygiene("emotion_tags.py", forbidden_roots={"brain", "core", "serve"})
    _audit_ast_hygiene("voice_backends.py", forbidden_roots={"brain", "core", "serve"})
    _audit_ast_hygiene("voice_output.py")
    _audit_ast_hygiene("voice_routes.py")
    _audit_ast_hygiene("core.py")

    rg_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check("verify_v94_emotion_tags_and_arch.py" in rg_src, "release_gate.py Stage 2 missing verify_v94_emotion_tags_and_arch.py")

    # Isolated temp-dir enforcement on emotion_tags.py leaf & line limit
    with tempfile.TemporaryDirectory(prefix="v94-gate-leaf-") as td:
        r = Path(td)
        (r / "emotion_tags.py").write_text("from brain import router\n", encoding="utf-8")
        try:
            release_gate.audit_python_architecture(root=r, check_line_limits=False)
        except RuntimeError as exc:
            _check("emotion_tags.py:1 forbidden import from 'brain'" in str(exc), str(exc))
        else:
            raise AssertionError("Expected emotion_tags.py brain import rejection")

    lim = limits["emotion_tags.py"]
    with tempfile.TemporaryDirectory(prefix="v94-gate-lim-") as td:
        r = Path(td)
        (r / "emotion_tags.py").write_text("# line\n" * (lim + 1), encoding="utf-8")
        try:
            release_gate.audit_python_architecture(root=r, check_line_limits=True)
        except RuntimeError as exc:
            _check(f"emotion_tags.py:{lim + 1} exceeds line limit ({lim + 1} > {lim})" in str(exc), str(exc))
        else:
            raise AssertionError("Expected emotion_tags.py line limit failure")


def test_early_speech_emotion_stripping() -> None:
    node = shutil.which("node")
    _check(node is not None, "node executable is required to test voice-audio-utils.js")
    probe = r"""
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.MOSS_V94_ROOT;
const assetUrl = (p) => pathToFileURL(join(root, p)).href;
let src = await readFile(new URL(assetUrl('fui/public/js/voice-audio-utils.js')), 'utf8');
src = src
  .replace('/static/speech-delivery.js?v=v5-erhua', assetUrl('static/speech-delivery.js'))
  .replace('../../../fui-core/speech-utils.js', assetUrl('fui-core/speech-utils.js'))
  .replace('./safe-web.js', assetUrl('fui/public/js/safe-web.js'));
const mod = await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));
const { stripInlineEmotionMarkup, selectLeadingSpeechCandidate } = mod;

const cases = [
  ['[EMO:warm] 今晚可以先歇一会儿。', '今晚可以先歇一会儿。', 'warm'],
  ['[emo:warm] 今晚可以先歇一会儿。', '今晚可以先歇一会儿。', 'warm'],
  ['[whisper] 夜深了，轻声点说。', '夜深了，轻声点说。', 'whisper'],
  ['[EMO:EMO-11] 没问题，马上安排！', '没问题，马上安排！', 'playful'],
  ['今晚可以先歇一会儿。', '今晚可以先歇一会儿。', undefined],
];
for (const [raw, expectedText, expectedEmo] of cases) {
  const cand = selectLeadingSpeechCandidate({
    status: 'thinking', source: 'holo', user: '给我一句简短的话。', partial_reply: raw,
  });
  if (!cand || !cand.sentenceLead) throw new Error(`Missing candidate for ${raw}`);
  if (cand.first !== expectedText) throw new Error(`Leak in candidate.first for ${raw}: ${cand.first}`);
  if (expectedEmo && cand.emotion !== expectedEmo) throw new Error(`Emotion mismatch for ${raw}: ${cand.emotion}`);
}
const partialOnlyTag = selectLeadingSpeechCandidate({
  status: 'thinking', source: 'holo', user: '给我一句简短的话。', partial_reply: '[EMO:wa',
});
if (partialOnlyTag !== null) throw new Error('Incomplete streaming tag produced candidate');
const partialTail = stripInlineEmotionMarkup('今晚可以先歇一会儿。[EMO:wa', { streaming: true });
if (partialTail.text !== '今晚可以先歇一会儿。') throw new Error(`Trailing bracket leaked: ${partialTail.text}`);
const withPartialEmo = selectLeadingSpeechCandidate({
  status: 'thinking', source: 'holo', user: '给我一句简短的话。',
  partial_reply: '今晚可以先歇一会儿。', partial_emotion: 'encouraging',
});
if (!withPartialEmo || withPartialEmo.emotion !== 'encouraging') throw new Error('partial_emotion not forwarded');
const preserveCode = stripInlineEmotionMarkup('[emo:analytical] 保留 `[whisper]` 与 [calm](https://example.com) 及 [laughter]');
if (preserveCode.emotion !== 'analytical' || !preserveCode.text.includes('`[whisper]`') ||
    !preserveCode.text.includes('[calm](https://example.com)') || !preserveCode.text.includes('[laughter]')) {
  throw new Error(`Markup safety broken: ${JSON.stringify(preserveCode)}`);
}
console.log('NODE_EARLY_EMO_OK');
"""
    proc = subprocess.run(
        [node, "--input-type=module", "-"],
        input=probe, text=True, encoding="utf-8", capture_output=True, timeout=30,
        env={**os.environ, "MOSS_V94_ROOT": str(ROOT)},
    )
    _check(proc.returncode == 0 and "NODE_EARLY_EMO_OK" in proc.stdout,
           f"Node early emotion strip check failed: {proc.stdout}\n{proc.stderr}")

    class _CaptureSpeech(MossSpeech):
        def __init__(self):
            self.captured = None

        async def _render_routed_segments(
            self, texts, segments, category, disconnected, cached_only, timings, room_amount, prosody, *, user_speed=None,
        ):
            self.captured = {"texts": list(texts), "segments": list(segments), "prosody": dict(prosody)}
            return [b"wav"] * len(segments), "capture"

    async def _check_defense():
        sp = _CaptureSpeech()
        await sp.render("[EMO:warm] 今晚可以先歇一会儿。", lambda: False, category="reply")
        _check(sp.captured["segments"] == ["今晚可以先歇一会儿。"], f"render leaked tag: {sp.captured}")
        _check(sp.captured["prosody"]["emotion_id"] == "warm", f"render missed inline emotion: {sp.captured}")
        await sp.render_batch(["[emo:playful] 第一句。", "第二句。"], lambda: False, category="reply")
        _check(sp.captured["segments"] == ["第一句。", "第二句。"], f"render_batch leaked tag: {sp.captured}")
        _check(sp.captured["prosody"]["emotion_id"] == "playful", f"render_batch missed emotion: {sp.captured}")

    asyncio.run(_check_defense())


def main() -> None:
    test_catalog_and_markup()
    test_analyze_turn_emotion()
    test_resolve_voice_prosody()
    test_early_speech_emotion_stripping()
    asyncio.run(test_core_turn_tagging_and_voice_http())
    test_arch_gates()
    print("V94_EMOTION_TAGS_AND_ARCH_OK")


if __name__ == "__main__":
    main()
