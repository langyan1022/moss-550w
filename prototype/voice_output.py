import asyncio
import base64
from collections import OrderedDict
from contextlib import nullcontext, suppress
import os
from pathlib import Path
import tempfile
import threading
from time import perf_counter
from uuid import uuid4

import aiohttp

from device_status import GIB, memory_sample
from emotion_tags import resolve_voice_prosody, strip_emotion_markup
from m5_prosody_dsp import clamp_speech_speed, resolve_m5_speed
from voice import pronunciation as _pronunciation
from voice.pronunciation import apply_pronunciations, inspect_pronunciations
from voice.spoken_numbers import TOKENS as NUMBER_TOKENS, spoken_numbers
from voice_backends import LOCAL_GPU_BACKENDS, NON_OMNIVOICE_BACKENDS, SpeechBackendRegistry
from voice_cache_utils import (
    ANNOUNCEMENT_CACHE_LIMIT,
    RECORDED_LINES,
    STATUS_REPLY,
    STATUS_REPLY_CACHE_LIMIT,
    STATUS_VOICE_FILES,
    announcement_cache_path,
    atomic_write_and_prune,
    compute_files_stamp,
    is_status_reply_text,
    is_valid_wav_bytes,
    is_valid_wav_header,
    record_worker_timings,
    resolve_status_cache_path,
    status_voice_files,
)
from voice_worker import OmniVoiceWorkerMixin

SPEECH_RATES = {"reply": 1.15, "media": 1.18, "confirm": 1.10, "notice": 1.08,
                "warm": 1.05, "verse": 0.90, "verse-warm": 0.90}
SPEECH_STEPS = 12
SPEECH_STEPS_FAST = 8
_FAST_STEP_CATEGORIES = frozenset({"reply", "media", "confirm", "notice"})
LINE_CACHE_LIMIT = 36
MIC_WARM_SECONDS = 25
MIC_ACTIVITY_MIN_AVAILABLE = 12 * GIB
MIC_CUDA_MIN_FREE_MIB = 3800
SESSION_WARM_SECONDS = 300
SESSION_MIN_AVAILABLE = 12 * GIB
SESSION_CUDA_MIN_FREE_MIB = 3800
SESSION_MEMORY_CHECK_SECONDS = 5
IMPORT_PREPARE_SECONDS = 12
STANDBY_MEMORY_CHECK_SECONDS = 5
STANDBY_MIN_AVAILABLE = 8 * GIB
STANDBY_IMPORT_RESERVE = 3 * GIB

class SpeechInputError(ValueError):
    pass


class MossSpeech(OmniVoiceWorkerMixin):
    def __init__(self, data, *, idle_seconds=150, standby_seconds=0, backend_registry=None, routing_inputs=None):
        self.root = Path(__file__).resolve().parent / "voice"
        self.studio = Path(os.environ.get("VOICESTUDIO_ROOT", r"E:\VoiceStudio"))
        self.cache = data / "voice-prompts"
        self.announcements = data / "voice-announcements"
        self.status_replies = data / "voice-status-replies"
        self._status_fingerprint = None
        self._status_worker_stamp = None
        self.lock = asyncio.Lock()
        self._gpu_route_lock = asyncio.Lock()
        self.worker = None
        self.worker_group = None
        self._batch_capable = False
        self.closing = False
        self.release = None
        self.idle_seconds = idle_seconds
        self.standby_seconds = standby_seconds
        self.lines = OrderedDict()
        self._lines_lock = threading.RLock()
        self._used_worker = False
        self._mic_key = self._mic_timer = self._mic_task = self._mic_cancel = None
        self._closed_mics = OrderedDict()
        self._session_key = self._session_task = self._session_eligible = self._session_cancel = None
        self._session_ttl = SESSION_WARM_SECONDS
        self._session_warm_ready = False
        self._closed_sessions = OrderedDict()
        self._active_cancel_event: asyncio.Event | None = None
        self._bg_tasks: set[asyncio.Task] = set()
        self.backends = backend_registry if backend_registry is not None else SpeechBackendRegistry(
            data, routing_inputs=routing_inputs,
        )
        self.backends.register_release_callback("omnivoice", self.unload_for_backend_switch)
        self.backends.register_cache_clear_callback(self.invalidate_pronunciation_cache)
        self._last_rendered_backend = "omnivoice"

    def _spawn_bg(self, coro) -> asyncio.Task:
        t = asyncio.get_running_loop().create_task(coro)
        self._bg_tasks.add(t)

        def _done(task: asyncio.Task):
            self._bg_tasks.discard(task)
            if not task.cancelled():
                with suppress(Exception):
                    task.exception()

        t.add_done_callback(_done)
        return t

    @property
    def batch_capable(self):
        return bool(self._batch_capable and self.worker and self.worker.returncode is None and not self.closing)

    @property
    def session_warm_ready(self):
        return bool(self._session_warm_ready and self.worker and self.worker.returncode is None and not self.closing)

    def _skip_omnivoice_warmup(self) -> bool:
        return self.backends.active in NON_OMNIVOICE_BACKENDS or (
            self.backends.active == "auto" and self.backends.cpu_onnx_m5_ready()
        )

    async def prepare_imports(self):
        if self.closing or self.lock.locked() or self._skip_omnivoice_warmup():
            return
        async with self.lock:
            if self.worker and self.worker.returncode is None:
                return
            memory = memory_sample()
            if min(memory.available, memory.available_pagefile) < 8 * GIB:
                return
            try:
                # 启动同一个进程并让它等待读取第一行；此处不发送加载权重或生成语音的命令。
                await self._start()
            except (OSError, asyncio.CancelledError):
                await self._stop()
                raise
            if not self.closing:
                self._release_after(IMPORT_PREPARE_SECONDS)

    @staticmethod
    async def _await_shield(task: asyncio.Task) -> bool:
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            if not task.cancelled():
                raise
            return False

    async def prepare_microphone(self, key, *, eligible, prime=True):
        if self._skip_omnivoice_warmup():
            return False
        if self.session_warm_ready and eligible():
            return True
        if self._mic_task and not self._mic_task.done():
            if self._mic_key == key and not self.closing and eligible():
                return await self._await_shield(self._mic_task)
            return False
        if (self.closing or self.lock.locked() or self._used_worker or self._mic_key
                or self._session_key or key in self._closed_mics or not eligible()):
            return False
        memory = memory_sample()
        if min(memory.available, memory.available_pagefile) < (8 * GIB if prime else MIC_ACTIVITY_MIN_AVAILABLE):
            return False
        self._mic_key = key
        loop = asyncio.get_running_loop()
        self._mic_timer = loop.call_later(
            MIC_WARM_SECONDS, lambda: self._spawn_bg(self.release_microphone(key)))
        task = self._mic_task = loop.create_task(self._load_for_microphone(key, eligible, prime))
        return await self._await_shield(task)

    async def _load_for_microphone(self, key, eligible, prime):
        async with self.lock:
            if (self._mic_key != key or self.closing or not eligible() or self._gpu_route_lock.locked()
                    or not self.backends.reserve_omnivoice_warmup()):
                if self._mic_key == key:
                    self._forget_microphone()
                return False
            ready = False
            imports_only = False
            yielded = False
            try:
                self._cancel_release()
                await self._start()
                with tempfile.TemporaryDirectory(prefix="moss-mic-warm-") as folder:
                    cancel = Path(folder) / "cancel"
                    self._mic_cancel = cancel
                    request = {"request_id": uuid4().hex, "device": "cuda", "steps": SPEECH_STEPS,
                               "prepare": True, "prime": prime, "cuda_min_free_mib": MIC_CUDA_MIN_FREE_MIB,
                               "cancel_file": str(cancel)}
                    result = await self._worker_reply(request, cancel, cancel.exists,
                                                      timeout=MIC_WARM_SECONDS)
                ready = result["code"] == 0 and result["info"].get("device") == "cuda"
                imports_only = not prime and result.get("preload_refused") is True
                yielded = not ready and result.get("code") == 130 and not self.closing and bool(eligible())
                if ready:
                    self._batch_capable = result["info"].get("batch_capable") is True
            except (RuntimeError, OSError, TimeoutError):
                pass
            finally:
                try:
                    self._mic_cancel = None
                    if not ready:
                        if self._mic_key == key:
                            self._forget_microphone()
                        if imports_only and not self.closing:
                            self._release_after(IMPORT_PREPARE_SECONDS)
                        elif not yielded:
                            await self._stop()
                finally:
                    self.backends.finish_omnivoice_warmup(ready or yielded)
            return ready

    @staticmethod
    def _mark_closed(store: OrderedDict, key) -> None:
        store[key] = None
        store.move_to_end(key)
        if len(store) > 32:
            store.popitem(last=False)

    def _forget_microphone(self):
        self._mic_key = self._mic_cancel = None
        if self._mic_timer:
            self._mic_timer.cancel()
            self._mic_timer = None

    async def release_microphone(self, key=None):
        key = self._mic_key if key is None else key
        if key is None:
            return
        self._mark_closed(self._closed_mics, key)
        if key != self._mic_key:
            return
        self._forget_microphone()
        task, self._mic_task = self._mic_task, None
        if task and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        async with self.lock:
            if not self._mic_key and not self._used_worker and not self._session_key:
                await self._stop()

    def _forget_session(self):
        self._session_key = self._session_eligible = None
        self._session_warm_ready = False

    async def prepare_session(self, key, *, eligible, ttl_seconds=SESSION_WARM_SECONDS, prime=True):
        if self.closing or key in self._closed_sessions or not eligible() or self._skip_omnivoice_warmup():
            return False
        if (self._session_key == key and self._session_warm_ready
                and self.worker and self.worker.returncode is None):
            self._session_eligible = eligible
            self._session_ttl = ttl_seconds
            if not self.lock.locked():
                self._watch_session(asyncio.get_running_loop().time() + ttl_seconds)
            return True
        if (self._session_key is None and self._mic_key is None and not self.lock.locked()
                and self._used_worker and self._batch_capable
                and self.worker and self.worker.returncode is None):
            self._session_key = key
            self._session_eligible = eligible
            self._session_ttl = ttl_seconds
            self._session_warm_ready = True
            self._watch_session(asyncio.get_running_loop().time() + ttl_seconds)
            return True
        if self._session_task and not self._session_task.done():
            return await self._await_shield(self._session_task) if self._session_key == key else False
        if self.lock.locked() or self._mic_key or (self._session_key is not None and self._session_key != key):
            return False
        memory = memory_sample()
        if min(memory.available, memory.available_pagefile) < SESSION_MIN_AVAILABLE:
            return False
        self._session_key, self._session_eligible, self._session_ttl = key, eligible, ttl_seconds
        self._session_warm_ready = False
        task = self._session_task = asyncio.get_running_loop().create_task(
            self._load_for_session(key, eligible, ttl_seconds, prime))
        return await self._await_shield(task)

    async def _load_for_session(self, key, eligible, ttl_seconds, prime):
        async with self.lock:
            if (self._session_key != key or self.closing or not eligible() or self._gpu_route_lock.locked()
                    or not self.backends.reserve_omnivoice_warmup()):
                if self._session_key == key:
                    self._forget_session()
                return False
            ready = False
            yielded = False
            try:
                self._cancel_release()
                await self._start()
                with tempfile.TemporaryDirectory(prefix="moss-session-warm-") as folder:
                    cancel = Path(folder) / "cancel"
                    self._session_cancel = cancel
                    request = {"request_id": uuid4().hex, "cancel_file": str(cancel),
                               "device": "cuda", "steps": SPEECH_STEPS, "prepare": True,
                               "prime": prime, "cuda_min_free_mib": SESSION_CUDA_MIN_FREE_MIB}
                    result = await self._worker_reply(
                        request, cancel, lambda: self._session_key != key or self.closing, timeout=45)
                ready = (result["code"] == 0 and result["info"].get("device") == "cuda"
                         and self._session_key == key and not self.closing and eligible())
                yielded = (not ready and result.get("code") == 130
                           and self._session_key == key and not self.closing and bool(eligible()))
                if ready:
                    self._batch_capable = result["info"].get("batch_capable") is True
                    self._session_warm_ready = True
                    self._watch_session(asyncio.get_running_loop().time() + ttl_seconds)
            except (RuntimeError, OSError, TimeoutError, ConnectionAbortedError):
                pass
            finally:
                try:
                    self._session_cancel = None
                    if self._session_task is asyncio.current_task():
                        self._session_task = None
                    if not ready and not yielded:
                        if self._session_key == key:
                            self._forget_session()
                        await self._stop()
                finally:
                    self.backends.finish_omnivoice_warmup(ready or yielded)
            return ready

    async def release_session(self, key=None, *, force_stop=False):
        target = self._session_key if key is None else key
        if target is not None:
            self._mark_closed(self._closed_sessions, target)
            if target != self._session_key and not force_stop:
                return
            if target == self._session_key:
                self._forget_session()
        elif not force_stop:
            return
        if self._session_cancel:
            with suppress(OSError):
                await asyncio.to_thread(self._session_cancel.touch)
        task, self._session_task = self._session_task, None
        if task and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        async with self.lock:
            if force_stop or (not self._session_key and not self._mic_key and not self._used_worker):
                self._cancel_release()
                await self._stop()

    def _cancel_release(self):
        if self.release:
            self.release.cancel()
            self.release = None

    def _release_after(self, seconds, *, standby=False, standby_deadline=None, session_deadline=None):
        self._cancel_release()
        loop = asyncio.get_running_loop()
        timer = loop.call_later(seconds, lambda: self._spawn_bg(
            self._release_if_due(timer, standby, standby_deadline, session_deadline)))
        self.release = timer

    @staticmethod
    def _standby_has_memory(minimum=STANDBY_MIN_AVAILABLE):
        try:
            memory = memory_sample()
        except OSError:
            return False
        return min(memory.available, memory.available_pagefile) >= minimum

    def _watch_standby(self, deadline):
        delay = max(0, min(STANDBY_MEMORY_CHECK_SECONDS, deadline - asyncio.get_running_loop().time()))
        self._release_after(delay, standby_deadline=deadline)

    def _watch_session(self, deadline):
        delay = max(0, min(SESSION_MEMORY_CHECK_SECONDS, deadline - asyncio.get_running_loop().time()))
        self._release_after(delay, session_deadline=deadline)

    async def _release_if_due(self, timer, standby, standby_deadline, session_deadline=None):
        async with self.lock:
            if self.release is not timer or self.closing:
                return
            self.release = None
            if session_deadline is not None:
                if (self._session_key and self._session_warm_ready
                        and asyncio.get_running_loop().time() < session_deadline
                        and self.worker and self.worker.returncode is None
                        and self._standby_has_memory()
                        and (self._session_eligible is None or self._session_eligible())):
                    self._watch_session(session_deadline)
                    return
                self._forget_session()
            if (standby_deadline is not None and asyncio.get_running_loop().time() < standby_deadline
                    and self.worker and self.worker.returncode is None and self._standby_has_memory()):
                self._watch_standby(standby_deadline)
                return
            await self._stop()
            if self.closing or not standby or not self.standby_seconds:
                return
            if not self._standby_has_memory(STANDBY_MIN_AVAILABLE + STANDBY_IMPORT_RESERVE):
                return
            try:
                # 先结束用过 CUDA 的进程，再让新进程只导入模块等待读取请求。
                await self._start()
            except OSError:
                await self._stop()
                raise
            if not self.closing:
                self._watch_standby(asyncio.get_running_loop().time() + self.standby_seconds)

    def _announcement_path(self, text, room_amount=100):
        return announcement_cache_path(
            self.announcements,
            ref_file=self.studio / "models/models--k2-fsa--OmniVoice/refs/main",
            root=self.root, lexicon_path=_pronunciation.LEXICON,
            text=text, room_amount=room_amount, steps=SPEECH_STEPS, media_rate=SPEECH_RATES["media"],
        )

    def _status_voice_stamp(self):
        return compute_files_stamp(status_voice_files(
            self.studio, self.root, _pronunciation.LEXICON,
            registration_env=os.environ.get("MOSS_OMNIVOICE_REGISTRATION"),
        ))

    def _status_cache_path(self, key):
        rate = SPEECH_RATES.get(key[0], SPEECH_RATES["reply"]) if key else SPEECH_RATES["reply"]
        path, stamp, fp_cache = resolve_status_cache_path(
            self.status_replies, key,
            get_stamp=self._status_voice_stamp,
            cached_fingerprint=self._status_fingerprint,
            steps=SPEECH_STEPS, rate=rate,
            registered_ref=os.environ.get("MOSS_OMNIVOICE_REGISTERED_REFERENCE", "1"),
        )
        self._status_fingerprint = fp_cache
        return path, stamp

    @staticmethod
    def _valid_status_wave(data):
        return is_valid_wav_bytes(data)

    def _prepare_spoken_input(self, text, category, *, max_chars: int = 220):
        if not isinstance(category, str) or category not in SPEECH_RATES:
            raise SpeechInputError("未知播报语气")
        if not isinstance(text, str) or not text.strip() or len(text) > max_chars:
            raise SpeechInputError(f"每次播报需要 1 至 {max_chars} 个字符")
        cleaned = text.strip()
        if (category, cleaned) in RECORDED_LINES or (
                category == "reply" and cleaned.startswith(("电量", "系统音量"))
                and is_status_reply_text(spoken_numbers(cleaned))):
            protected = [(0, len(cleaned))]
        else:
            protected = [m.span() for m in NUMBER_TOKENS.finditer(cleaned)] if category != "media" else ()
        return cleaned, protected

    def _spoken(self, text, category):
        cleaned, protected = self._prepare_spoken_input(text, category)
        spoken = apply_pronunciations(cleaned, model="omnivoice", dictionary_exclusions=protected)
        return spoken if category == "media" else spoken_numbers(spoken)

    def preview_pronunciation(self, text, category="reply"):
        """Read-only preview of pronunciation substitution and final OmniVoice text."""
        cleaned, protected = self._prepare_spoken_input(text, category)
        report = inspect_pronunciations(cleaned, model="omnivoice", dictionary_exclusions=protected)
        tts_text = report["spoken"] if category == "media" else spoken_numbers(report["spoken"])
        return {
            "original": report["original"],
            "spoken": report["spoken"],
            "tts_text": tts_text,
            "changed": bool(report["changed"] or tts_text != cleaned),
            "matches": report["matches"],
            "stats": report["stats"],
        }

    def invalidate_pronunciation_cache(self):
        """Clear in-memory spoken WAV cache and refresh voice fingerprint for immediate hot-reload."""
        with self._lines_lock:
            cleared = len(self.lines)
            self.lines.clear()
        self._status_fingerprint = None
        self._status_worker_stamp = self._status_voice_stamp()
        return {"cleared_lines": cleared}

    def _cached(self, key):
        status_path, _ = self._status_cache_path(key)
        cache_key = status_path if status_path else key
        with self._lines_lock:
            if cache_key in self.lines:
                self.lines.move_to_end(cache_key)
                return self.lines[cache_key]
        category, text, room_amount = key[:3]
        if len(key) > 3 and key[3]:
            return None
        if name := RECORDED_LINES.get((category, text)):
            try:
                return (self.root / "lines" / name).read_bytes()
            except FileNotFoundError:
                pass
        if category == "media":
            path = self._announcement_path(text, room_amount)
            if path.is_file():
                return path.read_bytes()
        if status_path:
            with suppress(OSError):
                data = status_path.read_bytes()
                if self._valid_status_wave(data):
                    self._remember(cache_key, data)
                    return data
        return None

    def _store(self, key, data, *, persist_status=True):
        category, text, room_amount = key[:3]
        status_path, voice_stamp = self._status_cache_path(key)
        if category == "media" and not (len(key) > 3 and key[3]):
            atomic_write_and_prune(
                self.announcements, self._announcement_path(text, room_amount),
                data, max_files=ANNOUNCEMENT_CACHE_LIMIT,
            )
        if status_path:
            # A running engine with an older voice snapshot cannot create entries for a newer one.
            if (self.worker is not None and self._status_worker_stamp != voice_stamp) or not is_valid_wav_bytes(data):
                return
            if persist_status:
                with suppress(OSError):
                    atomic_write_and_prune(
                        self.status_replies, status_path, data,
                        max_files=STATUS_REPLY_CACHE_LIMIT, unique_staging=True,
                    )
        self._remember(status_path if status_path else key, data)

    def _remember(self, key, data):
        with self._lines_lock:
            self.lines[key] = data
            self.lines.move_to_end(key)
            while len(self.lines) > LINE_CACHE_LIMIT:
                self.lines.popitem(last=False)

    async def _render_backend_segments(self, target_backend, segments, category, prosody, room_amount,
                                       disconnected, permit_zipvoice, *, require_two_step_matcha=False,
                                       user_speed: float | None = None):
        if type(room_amount) is not int or not 0 <= room_amount <= 150:
            raise SpeechInputError("空间感需要为 0 到 150 之间的整数百分比")
        if self.closing or disconnected():
            raise ConnectionAbortedError()
        if target_backend != "cpu_onnx":
            await self.backends.ensure_gpu_exclusive(target_backend)
        style = prosody["streaming_style"] or None
        emo_kw = {"emotion": prosody["emotion_id"], "style": style} if prosody["emotion_id"] else {}
        cpu_kw = {"require_two_step_matcha": True} if require_two_step_matcha else {}
        if user_speed is not None:
            cpu_kw["user_speed"] = user_speed
        if prosody["emotion_id"]:
            cpu_kw["emotion"] = prosody["emotion_id"]
        waves = []
        for segment in segments:
            if self.closing or disconnected():
                raise ConnectionAbortedError()
            if target_backend == "cpu_onnx":
                wav_bytes = await self.backends.synthesize_cpu_onnx(
                    segment, category=category, speed=prosody["speed"], permit_zipvoice=permit_zipvoice,
                    disconnected=lambda: self.closing or disconnected(), **cpu_kw,
                )
                if room_amount > 0 and not require_two_step_matcha and self.backends.cpu_onnx_m5_ready():
                    from m5_prosody_dsp import resolve_m5_emotion_profile
                    from voice.omni_room import apply_room_wav_bytes
                    r_scale = float(resolve_m5_emotion_profile(prosody["emotion_id"], category)["room_scale"])
                    eff_room = min(1.80, (room_amount / 100.0) * r_scale)
                    wav_bytes = await asyncio.to_thread(apply_room_wav_bytes, wav_bytes, eff_room)
            elif target_backend == "streaming_local":
                wav_bytes = await self.backends.synthesize_streaming_local(
                    segment, category=category, speed=prosody["speed"], **emo_kw,
                )
            else:
                wav_bytes = await self.backends.synthesize_cloud_tts(segment, category=category, **emo_kw)
            if self.closing or disconnected():
                raise ConnectionAbortedError()
            waves.append(wav_bytes)
        self._last_rendered_backend = target_backend
        return waves

    async def _render_routed_segments(self, texts, segments, category, disconnected,
                                     cached_only, timings, room_amount, prosody, *, user_speed: float | None = None):
        full_text = "".join(segments)
        target = self.backends.resolve_backend_for(full_text, category)
        active = self.backends.active
        permit_zipvoice = self.backends.permits_zipvoice(full_text, category)
        excluded = set()
        while target != "unavailable":
            try:
                async with self._gpu_route_lock if target in LOCAL_GPU_BACKENDS else nullcontext():
                    if self.closing or disconnected() or self.backends.active != active:
                        raise ConnectionAbortedError()
                    if target in NON_OMNIVOICE_BACKENDS:
                        if cached_only:
                            self._last_rendered_backend = target
                            return [None], "cached"
                        waves = await self._render_backend_segments(
                            target, segments, category, prosody, room_amount, disconnected, permit_zipvoice,
                            user_speed=user_speed,
                        )
                        return waves, target
                    device = "cpu" if target == "omnivoice_cpu" else "auto"
                    if target == "omnivoice" and not cached_only:
                        await self.backends.ensure_gpu_exclusive("omnivoice")
                        if active == "auto":
                            alternate = self.backends.resolve_backend_for(full_text, category, excluded=excluded | {target})
                            if alternate in NON_OMNIVOICE_BACKENDS:
                                device = "cuda"
                    options = {"synthesis_device": device} if device != "auto" else {}
                    result = await self._render_many(
                        [self._spoken(text, category) for text in texts], category, disconnected, cached_only, timings,
                        room_amount=room_amount, emotion=prosody["emotion_id"], **options,
                    )
                    self._last_rendered_backend = "omnivoice"
                    return result
            except ConnectionAbortedError:
                raise
            except (RuntimeError, OSError, aiohttp.ClientError):
                if cached_only or self.backends.active != active:
                    raise
                if active == "omnivoice" and target == "cpu_onnx":
                    # A guarded OmniVoice request can still render on CPU if ONNX fails.
                    target = "omnivoice_cpu"
                    continue
                if active != "auto" or (target == "cpu_onnx" and self.backends.cpu_onnx_m5_ready()):
                    raise
                excluded.add(target)
                target = self.backends.resolve_backend_for(full_text, category, excluded=excluded)
                if target == "unavailable" or target in excluded:
                    raise
        raise RuntimeError("当前没有可用的语音引擎。")

    async def render(self, text, disconnected, category="reply", cached_only=False, *, timings=None, room_amount=100,
                     emotion: str | None = None, require_two_step_matcha=False, speed: float | None = None):
        started = perf_counter()
        if isinstance(text, str):
            stripped_text, inline_tag = strip_emotion_markup(text)
            if inline_tag is not None:
                text = stripped_text
                if emotion is None:
                    emotion = inline_tag
        cleaned, _ = self._prepare_spoken_input(text, category)
        prosody = resolve_voice_prosody(category, emotion, SPEECH_RATES[category])
        if type(room_amount) is not int or not 0 <= room_amount <= 150:
            raise SpeechInputError("空间感需要为 0 到 150 之间的整数百分比")
        try:
            user_speed = None if speed is None else clamp_speech_speed(speed)
        except ValueError as exc:
            raise SpeechInputError(str(exc)) from exc
        if require_two_step_matcha:
            mode = "cpu_onnx"
            data = await self._render_backend_segments(
                mode, (cleaned,), category, prosody, room_amount, disconnected, False,
                require_two_step_matcha=True, user_speed=user_speed,
            )
        else:
            data, mode = await self._render_routed_segments(
                (text,), (cleaned,), category, disconnected, cached_only, timings, room_amount, prosody,
                user_speed=user_speed,
            )
        if timings is not None:
            elapsed = (perf_counter() - started) * 1000
            timings["tts"] = elapsed
            if mode == "cached":
                timings["cache"] = elapsed
        return data[0]

    async def render_stream(self, text, disconnected, category="reply", *, room_amount=100,
                            emotion: str | None = None, speed: float | None = None):
        """Stream 24 kHz mono PCM16 chunks when routed to a streaming-capable M5 engine."""
        if isinstance(text, str):
            stripped_text, inline_tag = strip_emotion_markup(text)
            if inline_tag is not None:
                text = stripped_text
                if emotion is None:
                    emotion = inline_tag
        cleaned, _ = self._prepare_spoken_input(text, category, max_chars=800)
        if type(room_amount) is not int or not 0 <= room_amount <= 150:
            raise SpeechInputError("空间感需要为 0 到 150 之间的整数百分比")
        try:
            user_speed = None if speed is None else clamp_speech_speed(speed)
        except ValueError as exc:
            raise SpeechInputError(str(exc)) from exc
        target = self.backends.resolve_backend_for(cleaned, category)
        if target != "cpu_onnx" or not self.backends.cpu_onnx_m5_ready():
            raise LookupError("stream_unavailable")
        self._last_rendered_backend = "cpu_onnx"
        self._last_stream_speed = resolve_m5_speed(category, user_speed, emotion=emotion)
        room = None
        if room_amount > 0:
            from m5_prosody_dsp import resolve_m5_emotion_profile
            from voice.omni_room import StreamingRoomConvolver
            r_scale = float(resolve_m5_emotion_profile(emotion, category)["room_scale"])
            room = StreamingRoomConvolver(24000, amount=min(1.80, (room_amount / 100.0) * r_scale))
        async with self._gpu_route_lock:
            async for chunk in self.backends.stream_cpu_onnx(
                cleaned, category=category, user_speed=user_speed, emotion=emotion,
                disconnected=lambda: self.closing or disconnected(),
            ):
                out = room.push_pcm16(chunk) if room is not None else chunk
                if out:
                    yield out
            if room is not None:
                tail = room.finish_pcm16()
                if tail:
                    yield tail

    async def render_batch(self, texts, disconnected, category="reply", *, room_amount=100,
                           emotion: str | None = None, speed: float | None = None):
        if category not in ("reply", "warm", "verse", "verse-warm"):
            raise SpeechInputError("成组播报支持 reply、warm、verse 和 verse-warm")
        try:
            user_speed = None if speed is None else clamp_speech_speed(speed)
        except ValueError as exc:
            raise SpeechInputError(str(exc)) from exc
        cleaned_texts = []
        if isinstance(texts, list):
            for item in texts:
                if isinstance(item, str):
                    clean_item, inline_tag = strip_emotion_markup(item)
                    if inline_tag is not None:
                        item = clean_item
                        if emotion is None:
                            emotion = inline_tag
                cleaned_texts.append(item)
        else:
            cleaned_texts = texts
        if (not isinstance(cleaned_texts, list) or len(cleaned_texts) != 2
                or any(not isinstance(t, str) or not t.strip() or len(t) > 160 for t in cleaned_texts)
                or sum(map(len, cleaned_texts)) > 240):
            raise SpeechInputError("需要两个非空文本段，每段最多 160 个字符，合计最多 240 个字符")
        prosody = resolve_voice_prosody(category, emotion, SPEECH_RATES[category])
        return await self._render_routed_segments(
            cleaned_texts, [text.strip() for text in cleaned_texts], category, disconnected, False, None, room_amount,
            prosody, user_speed=user_speed,
        )

    async def _render_many(self, texts, category, disconnected, cached_only, timings=None, *, room_amount=100,
                           emotion: str | None = None, synthesis_device="auto"):
        if type(room_amount) is not int or not 0 <= room_amount <= 150:
            raise SpeechInputError("空间感需要为 0 到 150 之间的整数百分比")
        if self.closing or disconnected():
            raise ConnectionAbortedError()
        prosody = resolve_voice_prosody(category, emotion, SPEECH_RATES[category])
        emo_id = prosody["emotion_id"]
        keys = [(category, text, room_amount, emo_id) if emo_id else (category, text, room_amount) for text in texts]
        ready = {key: await asyncio.to_thread(self._cached, key) for key in dict.fromkeys(keys)}
        if cached_only or all(data is not None for data in ready.values()):
            return [ready[key] for key in keys], "cached"
        if self._mic_key:
            # Yield immediately when real synthesis arrives so mic warmup exits cleanly instead of holding lock
            if self._mic_cancel:
                with suppress(OSError):
                    await asyncio.to_thread(self._mic_cancel.touch)
            self._forget_microphone()
            self._release_after(MIC_WARM_SECONDS)
        if self._session_cancel:
            # Yield background kernel priming immediately so the real reply takes the warm CUDA weights.
            with suppress(OSError):
                await asyncio.to_thread(self._session_cancel.touch)
        queued = perf_counter()
        async with self.lock:
            if timings is not None:
                timings["queue"] = (perf_counter() - queued) * 1000
            if self.closing or disconnected():
                raise ConnectionAbortedError()
            for key, data in ready.items():
                if data is None:
                    ready[key] = await asyncio.to_thread(self._cached, key)
            missing = [key for key, data in ready.items() if data is None]
            if not missing:
                return [ready[key] for key in keys], "cached"
            self._cancel_release()
            generated = False
            try:
                spawning = not self.worker or self.worker.returncode is not None
                started = perf_counter()
                await self._start()
                if timings is not None and spawning:
                    timings["spawn"] = (perf_counter() - started) * 1000
                supports_cancel_kw, accepts_5_or_kwargs = self._worker_reply_caps()
                use_memory = (type(self) is MossSpeech) and accepts_5_or_kwargs
                folder_ctx = nullcontext(None) if use_memory else tempfile.TemporaryDirectory(prefix="moss-agent-speech-")
                cancel = Path(tempfile.gettempdir()) / f"moss-speech-cancel-{uuid4().hex}.flag"
                with folder_ctx as folder:
                    paths = [] if folder is None else [Path(folder) / f"{i}.wav" for i in range(len(missing))]
                    if folder is not None:
                        cancel = Path(folder) / "request.cancel"
                    cancel_event = asyncio.Event()
                    self._active_cancel_event = cancel_event
                    render_steps = SPEECH_STEPS_FAST if category in _FAST_STEP_CATEGORIES else SPEECH_STEPS
                    req = {"request_id": uuid4().hex, "cancel_file": str(cancel),
                           "device": synthesis_device, "steps": render_steps, "room": room_amount > 0, "room_amount": room_amount,
                           "speed": prosody["speed"], "warm_voice": prosody["warm_voice"],
                           "flow_smooth": category not in ("verse", "verse-warm"),
                           **({"emotion": emo_id} if emo_id else {})}
                    if use_memory:
                        req.update(memory_transport=True, lines_text=[key[1] for key in missing])
                    elif len(missing) == 1:
                        req.update(text=missing[0][1], output=str(paths[0]))
                    else:
                        req["lines"] = [[key[1], str(path)] for key, path in zip(missing, paths)]
                    started = perf_counter()
                    try:
                        extra_kw = {"cancel_event": cancel_event} if supports_cancel_kw else {}
                        reply = await self._worker_reply(req, cancel, disconnected, timeout=150 * len(missing), **extra_kw)
                    finally:
                        if self._active_cancel_event is cancel_event:
                            self._active_cancel_event = None
                        if folder is None:
                            cancel.unlink(missing_ok=True)
                    self._batch_capable = reply["code"] == 0 and reply["info"].get("batch_capable") is True
                    if reply["code"] == 130 or disconnected():
                        raise ConnectionAbortedError()
                    if reply["code"] != 0:
                        raise RuntimeError("本机 MOSS 音色合成失败，请重新播放")
                    if reply["info"].get("device") == "cpu" and self.backends.resident_gpu_backend == "omnivoice":
                        self.backends.mark_gpu_resident(None)
                    if timings is not None:
                        record_worker_timings(timings, reply["info"], (perf_counter() - started) * 1000)
                    if isinstance(reply.get("audios_b64"), list):
                        try:
                            output = [base64.b64decode(item, validate=True) for item in reply["audios_b64"]]
                        except (ValueError, TypeError) as exc:
                            raise RuntimeError("MOSS 语音进程返回的内存音频编码无效") from exc
                    else:
                        output = await asyncio.to_thread(lambda: [path.read_bytes() for path in paths])
                    if len(output) != len(missing) or any(not is_valid_wav_header(data) for data in output):
                        raise RuntimeError("MOSS 语音进程没有输出有效音频")
                    persist_ok = reply["info"].get("fallback") is None
                    for key, data in zip(missing, output):
                        ready[key] = data
                        await asyncio.to_thread(self._store, key, data, persist_status=persist_ok)
                    generated = True
                    self._used_worker = True
                    return [ready[key] for key in keys], reply["info"]["mode"]
            finally:
                if not self.closing:
                    if (self._session_key and self.worker and self.worker.returncode is None
                            and self._batch_capable
                            and (self._session_eligible is None or self._session_eligible())):
                        self._session_warm_ready = True
                        self._watch_session(asyncio.get_running_loop().time() + max(self.idle_seconds, self._session_ttl))
                    else:
                        self._release_after(self.idle_seconds, standby=generated)

    async def _cancel_warmups(self, *, include_bg=False):
        if self._active_cancel_event is not None:
            self._active_cancel_event.set()
        self._cancel_release()
        self._forget_microphone()
        self._forget_session()
        if self._session_cancel:
            with suppress(OSError):
                await asyncio.to_thread(self._session_cancel.touch)
        tasks = (self._mic_task, self._session_task, *(list(self._bg_tasks) if include_bg else ()))
        for pending in tasks:
            if pending and not pending.done():
                pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)
        self._mic_task = self._session_task = None

    async def unload_for_backend_switch(self):
        """Release OmniVoice worker & warmups without closing MossSpeech so another GPU TTS backend can run."""
        await self._cancel_warmups(include_bg=False)
        await self.idle()

    async def idle(self):
        async with self.lock:
            await self._stop()

    async def _stop(self):
        try:
            await super()._stop()
        finally:
            if self.backends.resident_gpu_backend == "omnivoice":
                self.backends.mark_gpu_resident(None)

    async def close(self):
        self.closing = True
        await self._cancel_warmups(include_bg=True)
        await asyncio.to_thread(self.backends.release_cpu_engine)
        # 先结束属于本服务的推理作业，正在等待回复的 HTTP 请求才会释放锁。
        if self.worker_group:
            self.worker_group.Close()
            self.worker_group = None
        await self.idle()
