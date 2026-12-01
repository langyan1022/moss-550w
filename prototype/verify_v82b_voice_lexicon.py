"""Offline verification for v8.2-B Slice B1: Mandarin 144K lexicon preview, hot reload, cache invalidation, desktop/mobile parity, and RBAC."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
from pathlib import Path
import re
import tempfile
from unittest.mock import AsyncMock, patch
import wave

from aiohttp import MultipartReader, web
from aiohttp.test_utils import TestClient, TestServer

from voice import pronunciation
from voice_output import MossSpeech
from voice_routes import install_voice_routes


ROOT = Path(__file__).resolve().parent


def _make_fixture_wav(duration_samples: int = 320, marker: int = 1) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setparams((1, 2, 16000, 0, "NONE", ""))
        frame = (marker & 0xFF).to_bytes(1, "little") + b"\x00"
        wav.writeframes(frame * duration_samples)
    return buf.getvalue()


class _DummyVoice:
    async def close(self):
        return None

    async def stream_reset(self, sid):
        return None


async def _read_json_dict(request):
    try:
        body = await request.json()
    except (ValueError, UnicodeDecodeError) as exc:
        raise ValueError("请求体必须是合法 JSON。") from exc
    if not isinstance(body, dict):
        raise ValueError("请求体必须是 JSON 对象。")
    return body


def _build_test_app(speech: MossSpeech, role_box: dict):
    @web.middleware
    async def role_middleware(request, handler):
        if role_box.get("inject_identity", True):
            role = role_box["role"]
            request["moss_identity"] = {
                "code": "MOSS" if role == "CS" else "U001",
                "role": role,
                "is_admin": role == "CS",
            }
        return await handler(request)

    app = web.Application(middlewares=[role_middleware])
    app["moss_auth_check"] = lambda req: (
        True,
        {
            "code": "MOSS" if role_box["role"] == "CS" else "U001",
            "role": role_box["role"],
            "is_admin": role_box["role"] == "CS",
        },
    )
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
    return app


def _check_literal_routes():
    src = (ROOT / "voice_routes.py").read_text(encoding="utf-8")
    registered = set(re.findall(r"web\.(?:get|post|put|delete|patch)\(\s*r?['\"]([^'\"]+)['\"]", src))
    expected = {
        "/api/voice/pronunciations",
        "/api/voice/pronunciations/preview",
        "/api/speak",
        "/api/speak-batch",
    }
    missing = expected - registered
    assert not missing, f"Missing literal routes in voice_routes.py: {missing}"


async def verify() -> dict:
    _check_literal_routes()
    real_lexicon = pronunciation.LEXICON
    real_before_sha = hashlib.sha256(real_lexicon.read_bytes()).hexdigest()

    with tempfile.TemporaryDirectory(prefix="v82b-voice-lexicon-") as tmp:
        folder = Path(tmp)
        temp_lexicon = folder / "pronunciations.json"
        initial_entries = [
            {"term": "MOSS", "spoken": "moss", "model": "omnivoice"},
            {"term": "550W", "spoken": "五五零 W"},
        ]
        temp_lexicon.write_text(json.dumps(initial_entries, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

        speech = MossSpeech(folder / "speech-data")
        worker_calls: list[list[str]] = []
        wave_counter = {"n": 0}

        async def fake_worker(req, cancel, disconnected, timeout, cancel_event=None):
            lines = list(req["lines_text"])
            worker_calls.append(lines)
            audios = []
            for _ in lines:
                wave_counter["n"] += 1
                audios.append(base64.b64encode(_make_fixture_wav(marker=wave_counter["n"])).decode("ascii"))
            return {
                "code": 0,
                "info": {
                    "mode": "single" if len(lines) == 1 else "batch",
                    "batch_capable": True,
                    "imports_s": 0.0,
                    "load_seconds": 0.0,
                    "generation_seconds": 0.01,
                    "load_durations_s": {},
                },
                "audios_b64": audios,
            }

        role_box = {"role": "CS", "inject_identity": True}
        app = _build_test_app(speech, role_box)

        try:
            with (
                patch.object(pronunciation, "LEXICON", temp_lexicon),
                patch.object(speech, "_start", AsyncMock()),
                patch.object(speech, "_worker_reply", fake_worker),
            ):
                # 1. Core inspect_pronunciations & apply_pronunciations parity + polyphone context disambiguation
                hardworking = pronunciation.inspect_pronunciations("勤奋好学")
                easy_learn = pronunciation.inspect_pronunciations("简单好学")
                assert hardworking["original"] == "勤奋好学"
                assert hardworking["spoken"] == "勤奋HAO4学"
                assert hardworking["changed"] is True
                assert hardworking["spoken"] == pronunciation.apply_pronunciations("勤奋好学", model="omnivoice")
                assert any(m["source"] == "context" and m["term"] == "勤奋好学" and m["start"] == 0 and m["end"] == 4 for m in hardworking["matches"])

                assert easy_learn["original"] == "简单好学"
                assert easy_learn["spoken"] == "简单HAO3学"
                assert easy_learn["changed"] is True
                assert easy_learn["spoken"] == pronunciation.apply_pronunciations("简单好学", model="omnivoice")
                assert any(m["source"] == "context" and m["term"] == "简单好学" and m["start"] == 0 and m["end"] == 4 for m in easy_learn["matches"])

                # Combined user + context + dictionary sources in a single sentence
                mixed_text = "MOSS 勤奋好学，会计认真核算银行行长账目。"
                mixed = pronunciation.inspect_pronunciations(mixed_text)
                assert mixed["spoken"] == pronunciation.apply_pronunciations(mixed_text, model="omnivoice")
                sources = {m["source"] for m in mixed["matches"]}
                assert {"user", "context", "dictionary"} <= sources, f"Expected all 3 sources, got {sources}: {mixed['matches']}"
                for match in mixed["matches"]:
                    assert mixed_text[match["start"]:match["end"]] == match["term"], match
                assert mixed["stats"]["user_count"] == 2
                assert mixed["stats"]["context_count"] > 100
                assert mixed["stats"]["dict_words"] > 100_000
                assert mixed["stats"]["dict_idioms"] > 20_000

                # Non-omnivoice model parity
                assert pronunciation.inspect_pronunciations("550W", model="index")["spoken"] == pronunciation.apply_pronunciations("550W", model="index")

                async with TestServer(app) as server:
                    async with TestClient(server) as client:
                        # 2. C-level RBAC checks (200 GET/preview, 403 write via route secondary guard)
                        role_box["role"] = "C"
                        resp = await client.get("/api/voice/pronunciations")
                        assert resp.status == 200
                        get_c = await resp.json()
                        assert get_c["can_edit"] is False
                        assert len(get_c["entries"]) == 2
                        assert get_c["stats"]["dict_words"] > 100_000

                        resp = await client.post(
                            "/api/voice/pronunciations/preview",
                            json={"text": "勤奋好学与简单好学，电量 80%。", "category": "reply"},
                        )
                        assert resp.status == 200
                        prev_c = await resp.json()
                        assert prev_c["changed"] is True
                        assert "勤奋HAO4学" in prev_c["spoken"]
                        assert "简单HAO3学" in prev_c["spoken"]
                        assert "百分之八十" in prev_c["tts_text"]
                        assert prev_c["tts_text"] == speech._spoken("勤奋好学与简单好学，电量 80%。", "reply")

                        # Pre-warm memory cache to confirm blocked C-write does not clear it
                        speech._remember(("reply", "dummy", 100), _make_fixture_wav(marker=99))
                        assert len(speech.lines) == 1

                        # C-level write blocked even without serve.py ADMIN_WRITE_PATHS middleware
                        resp = await client.post(
                            "/api/voice/pronunciations",
                            json={"action": "upsert", "term": "领航员", "spoken": "领航员一号"},
                        )
                        assert resp.status == 403
                        err_c = await resp.json()
                        assert err_c["required_role"] == "CS"
                        assert len(speech.lines) == 1

                        # Also test fallback to app["moss_auth_check"] when moss_identity is absent
                        role_box["inject_identity"] = False
                        resp = await client.post(
                            "/api/voice/pronunciations",
                            json={"action": "delete", "term": "550W"},
                        )
                        assert resp.status == 403
                        role_box["inject_identity"] = True

                        # 3. CS-level CRUD + preview validation
                        role_box["role"] = "CS"
                        resp = await client.get("/api/voice/pronunciations")
                        assert resp.status == 200
                        get_cs = await resp.json()
                        assert get_cs["can_edit"] is True

                        # Preview input bounds validation
                        resp = await client.post("/api/voice/pronunciations/preview", json={"text": "   "})
                        assert resp.status == 400
                        resp = await client.post("/api/voice/pronunciations/preview", json={"text": "测" * 221})
                        assert resp.status == 400
                        resp = await client.post("/api/voice/pronunciations/preview", json={"text": "测试", "category": "invalid_cat"})
                        assert resp.status == 400

                        # 4. Desktop /api/speak & Mobile /api/speak-batch cache + hot-reload consistency
                        probe = "星环任务启动，勤奋好学。"
                        resp = await client.post("/api/speak", json={"text": probe, "category": "reply"})
                        assert resp.status == 200
                        wav_before = await resp.read()
                        assert wav_before[:4] == b"RIFF"
                        assert len(worker_calls) == 1
                        assert worker_calls[-1] == [speech._spoken(probe, "reply")]
                        assert len(speech.lines) >= 1

                        # Repeat /api/speak hits memory cache (no new worker call)
                        resp = await client.post("/api/speak", json={"text": probe, "category": "reply"})
                        assert resp.status == 200
                        assert await resp.read() == wav_before
                        assert len(worker_calls) == 1

                        # Set fake status fingerprint to confirm invalidation clears both lines & fingerprint
                        speech._status_fingerprint = (("fake", 1, 1), "old-fp")

                        # Hot upsert user override via CS API
                        resp = await client.post(
                            "/api/voice/pronunciations",
                            json={"action": "upsert", "term": "星环", "spoken": "星寰测试", "model": "omnivoice"},
                        )
                        assert resp.status == 200
                        upserted = await resp.json()
                        assert upserted["can_edit"] is True
                        assert upserted["stats"]["user_count"] == 3
                        assert len(speech.lines) == 0, "Memory cache must be cleared immediately on upsert"
                        assert speech._status_fingerprint is None, "Voice fingerprint must be cleared immediately on upsert"

                        # Preview reflects hot upsert immediately
                        resp = await client.post("/api/voice/pronunciations/preview", json={"text": probe})
                        assert resp.status == 200
                        prev_after = await resp.json()
                        assert prev_after["spoken"].startswith("星寰测试")
                        assert any(m["source"] == "user" and m["term"] == "星环" and m["spoken"] == "星寰测试" for m in prev_after["matches"])

                        # Desktop /api/speak immediately synthesizes new text
                        resp = await client.post("/api/speak", json={"text": probe, "category": "reply"})
                        assert resp.status == 200
                        wav_after = await resp.read()
                        assert wav_after != wav_before
                        assert len(worker_calls) == 2
                        assert worker_calls[-1] == [prev_after["tts_text"]]

                        # Update existing entry in-place (modify spoken) -> invalidates cache immediately
                        resp = await client.post(
                            "/api/voice/pronunciations",
                            json={"action": "upsert", "term": "星环", "spoken": "星寰二号", "model": "omnivoice"},
                        )
                        assert resp.status == 200
                        modified = await resp.json()
                        assert modified["stats"]["user_count"] == 3
                        assert len(speech.lines) == 0

                        # Mobile /api/speak-batch uses exact same hot lexicon pipeline as Desktop /api/speak
                        batch_texts = [probe, "简单好学，550W 就绪。"]
                        prev_batch = [
                            speech.preview_pronunciation(t, "reply")["tts_text"] for t in batch_texts
                        ]
                        resp = await client.post(
                            "/api/speak-batch",
                            json={"texts": batch_texts, "category": "reply"},
                        )
                        assert resp.status == 200
                        reader = MultipartReader.from_response(resp)
                        batch_wavs = []
                        while True:
                            part = await reader.next()
                            if part is None:
                                break
                            batch_wavs.append(await part.read())
                        assert len(batch_wavs) == 2
                        assert all(w[:4] == b"RIFF" for w in batch_wavs)
                        assert len(worker_calls) == 3
                        assert worker_calls[-1] == prev_batch
                        assert worker_calls[-1][0].startswith("星寰二号")
                        assert "简单HAO3学" in worker_calls[-1][1]
                        assert "五五零 W" in worker_calls[-1][1]

                        # Desktop /api/speak for same text now hits the cache populated by Mobile /api/speak-batch!
                        resp = await client.post("/api/speak", json={"text": probe, "category": "reply"})
                        assert resp.status == 200
                        assert await resp.read() == batch_wavs[0]
                        assert len(worker_calls) == 3, "Desktop /api/speak and Mobile /api/speak-batch must share the same cache & lexicon pipeline"

                        # Hot delete removes entry and invalidates cache
                        resp = await client.post(
                            "/api/voice/pronunciations",
                            json={"action": "delete", "term": "星环", "model": "omnivoice"},
                        )
                        assert resp.status == 200
                        deleted = await resp.json()
                        assert deleted["stats"]["user_count"] == 2
                        assert len(speech.lines) == 0

                        # Delete non-existent returns 404
                        resp = await client.post(
                            "/api/voice/pronunciations",
                            json={"action": "delete", "term": "星环", "model": "omnivoice"},
                        )
                        assert resp.status == 404

                        # After delete, desktop /api/speak regenerates with restored original reading
                        resp = await client.post("/api/speak", json={"text": probe, "category": "reply"})
                        assert resp.status == 200
                        assert len(worker_calls) == 4
                        assert worker_calls[-1][0] == worker_calls[0][0]
                        assert "星寰" not in worker_calls[-1][0]
                        assert "勤奋HAO4学" in worker_calls[-1][0]
        finally:
            await speech.close()

    real_after_sha = hashlib.sha256(real_lexicon.read_bytes()).hexdigest()
    assert real_before_sha == real_after_sha, "Real voice/pronunciations.json must never be mutated by tests!"
    return {
        "passed": True,
        "worker_calls": len(worker_calls),
        "dict_words": mixed["stats"]["dict_words"],
        "dict_idioms": mixed["stats"]["dict_idioms"],
        "context_count": mixed["stats"]["context_count"],
        "real_lexicon_untouched": True,
    }


if __name__ == "__main__":
    result = asyncio.run(verify())
    print(json.dumps(result, ensure_ascii=False))
