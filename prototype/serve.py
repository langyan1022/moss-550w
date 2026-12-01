import argparse
import asyncio
from collections import OrderedDict
import gzip
import hmac
import json
import mimetypes
import os
import re
import secrets
import socket
import subprocess
import sys
from contextlib import AsyncExitStack, asynccontextmanager
from pathlib import Path
from time import perf_counter
from urllib.parse import urlsplit

import aiohttp
from aiohttp import web
import msvcrt
import win32api
import win32con
import win32job

from core import Moss, WINDOW_IMAGE_PROVIDER
from context_tools import recognize_capture
from desktop_weather_jobs import WeatherJobLimit
from device_status import DEFAULT_DEVICE_CACHE
from jev_handoff import DRAFT_HANDOFF_ENABLED
from mcp_configured import MCP_DATA
from runtime_log import BackendLogHub, RuntimeLog
from voice_input import LocalVoice
from voice_output import MossSpeech
from wake_handoff import BrowserWake
from weather_current import CurrentWeatherCache
from weather_location import browser_position
from window_image import IMAGE_MAX_JSON, prepare_window_image
from brain_iot_routes import install_brain_iot_routes
from chat_attachment_routes import install_chat_attachment_routes
from console_routes import configured_position, install_console_routes
from online_music_routes import install_online_music_routes
from runtime_loops import install_runtime_loops
from voice_routes import install_voice_routes


ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT.parent))
from run_lab import ENGINE, WEIGHTS

CUDA_ENGINE = ENGINE.parent.parent / "llama.cpp-win-x86_64-nvidia-cuda12-avx2-2.69.0" / ENGINE.name
VULKAN_ENGINE = ENGINE.parent.parent / "llama.cpp-win-x86_64-vulkan-avx2-2.69.0" / ENGINE.name
QWEN_ENGINES = {"cuda": CUDA_ENGINE, "vulkan": VULKAN_ENGINE, "cpu": ENGINE}


def local_port(port):
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind(("127.0.0.1", port))


@asynccontextmanager
async def engine_process(port, log_dir, backend, *, vulkan_device=None):
    url = f"http://127.0.0.1:{port}"
    model = "moss-chat-qwen35-4b"
    slots = log_dir / "slots"
    slots.mkdir(exist_ok=True)
    ctx_size = max(4096, int(os.environ.get("MOSS_LOCAL_CTX_SIZE", "16384") or 16384))
    cache_ram = max(0, int(os.environ.get("MOSS_LOCAL_CACHE_RAM", "1024") or 1024))
    cache_reuse = max(0, int(os.environ.get("MOSS_LOCAL_CACHE_REUSE", "512") or 512))
    kv_type = os.environ.get("MOSS_LOCAL_KV_TYPE", "q8_0").strip() or "q8_0"
    spec_type = os.environ.get("MOSS_LOCAL_SPEC_TYPE", "ngram-cache").strip() or "none"
    draft_model = os.environ.get("MOSS_LOCAL_DRAFT_MODEL", "").strip()
    slot_file = "moss_slot0.bin"
    if type(backend) is bool:
        backend = "cuda" if backend else "cpu"
    executable = QWEN_ENGINES[backend]
    if not executable.is_file():
        raise FileNotFoundError(f"找不到本机 Qwen 的 {backend} 后端。")
    cmd = [str(executable), "-m", str(WEIGHTS), "--alias", model, "--host", "127.0.0.1",
           "--port", str(port), "--parallel", "1", "--ctx-size", str(ctx_size),
           "--threads", "8", "--threads-batch", "8", "--reasoning", "off", "--jinja",
           "--cache-prompt", "--cache-ram", str(cache_ram), "--slot-save-path", str(slots)]
    if cache_reuse > 0:
        cmd.extend(["--cache-reuse", str(cache_reuse)])
    if spec_type and spec_type.lower() != "none":
        cmd.extend(["--spec-type", spec_type])
    if draft_model and Path(draft_model).is_file():
        cmd.extend(["-md", draft_model])
    device = None
    if backend != "cpu":
        device = "CUDA0" if backend == "cuda" else vulkan_device or "Vulkan0"
        cmd.extend([
            "--device", device,
            "-fa", "on", "-ctk", kv_type, "-ctv", kv_type,
            "--fit", "on", "--fit-target", "1024",
            "--sleep-idle-seconds", "90", "--verbosity", "4",
        ])
    else:
        cmd.extend(["--n-gpu-layers", "0"])
    # 主进程被强制退出时，Windows 同时释放专用推理进程。
    group = win32job.CreateJobObject(None, "MossQwen-" + secrets.token_hex(16))
    policy = win32job.QueryInformationJobObject(group, win32job.JobObjectExtendedLimitInformation)
    policy["BasicLimitInformation"]["LimitFlags"] |= win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    win32job.SetInformationJobObject(group, win32job.JobObjectExtendedLimitInformation, policy)
    log_path = log_dir / "qwen.log"
    with log_path.open("ab") as log:
        log.write(f"\nMOSS Qwen backend={backend}, requested_device={device or 'none'}\n".encode("utf-8"))
        log.flush()
        log_start = log.tell()
        proc = None
        try:
            proc = subprocess.Popen(cmd, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT,
                                    creationflags=subprocess.CREATE_NO_WINDOW)
            handle = win32api.OpenProcess(win32con.PROCESS_SET_QUOTA | win32con.PROCESS_TERMINATE, False, proc.pid)
            try:
                win32job.AssignProcessToJobObject(group, handle)
            finally:
                handle.Close()
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=3)) as client:
                async with asyncio.timeout(100):
                    while True:
                        if proc.poll() is not None:
                            raise RuntimeError(f"Qwen 退出，详见 {log_dir / 'qwen.log'}")
                        try:
                            async with client.get(url + "/health") as response:
                                if response.status == 200 and (await response.json()).get("status") == "ok":
                                    break
                        except (aiohttp.ClientConnectionError, TimeoutError):
                            pass
                        await asyncio.sleep(.35)
            if device:
                with log_path.open("rb") as output:
                    output.seek(log_start)
                    startup_log = output.read()
                layers = re.search(rb"offloaded\s+(\d+)/(\d+)\s+layers to GPU", startup_log)
                device_log = re.search(rb"\busing device\s+" + re.escape(device.encode("ascii")) + rb"(?=\s|\()", startup_log)
                if not device_log or not layers or int(layers[1]) < 1:
                    raise RuntimeError(f"Qwen 日志未确认 {device} 已加载模型层，详见 {log_path}。")
            if (slots / slot_file).is_file():
                try:
                    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=2)) as sc:
                        async with sc.post(url + "/slots/0?action=restore", json={"filename": slot_file}) as resp:
                            await resp.read()
                except Exception:
                    pass
            yield url + "/v1", model, backend
        finally:
            try:
                if proc is not None and proc.poll() is None:
                    try:
                        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=1.2)) as sc:
                            async with sc.post(url + "/slots/0?action=save", json={"filename": slot_file}) as resp:
                                await resp.read()
                    except Exception:
                        pass
                if proc is not None:
                    if proc.poll() is None:
                        proc.terminate()
                    await asyncio.to_thread(proc.wait, 15)
            finally:
                group.Close()


@asynccontextmanager
async def engine(port, log_dir, *, backend="auto", vulkan_device=None, allow_cpu=False):
    local_port(port)
    candidates = ("cuda", "vulkan", "cpu") if allow_cpu else ("cuda", "vulkan")
    if backend != "auto":
        candidates = (backend,)
    async with AsyncExitStack() as stack:
        for candidate in candidates:
            try:
                ready = await stack.enter_async_context(engine_process(port, log_dir, candidate, vulkan_device=vulkan_device))
            except (OSError, RuntimeError, TimeoutError, subprocess.TimeoutExpired) as exc:
                if candidate == candidates[-1]:
                    raise RuntimeError(f"本机 Qwen 未能使用 {candidate} 启动。详见 {log_dir / 'qwen.log'}，或在设置中使用 DeepSeek。") from exc
            else:
                yield ready
                return


class _StatePayload:
    def __init__(self, moss, speech_prepare, speech_mic_warm=False, speech_mic_warm_on_activity=False,
                 speech_session_warm=False):
        self.moss = moss
        self.speech_prepare = speech_prepare
        self.speech_mic_warm = speech_mic_warm
        self.speech_mic_warm_on_activity = speech_mic_warm_on_activity
        self.speech_session_warm = speech_session_warm
        self._caches = OrderedDict()

    @staticmethod
    def encode(value):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

    def _entry(self, owner):
        entry = self._caches.get(owner)
        if entry is None:
            entry = {"stamp": None, "rows": {}, "turns": b"", "metadata": None, "body": b""}
            self._caches[owner] = entry
            while len(self._caches) > 32:
                self._caches.popitem(last=False)
        else:
            self._caches.move_to_end(owner)
        return entry

    def _refresh_turns(self, entry, chat, owner):
        db = self.moss.db
        # total_changes sees this connection; data_version sees commits by other connections.
        stamp = (owner, chat, db.total_changes, db.execute("PRAGMA data_version").fetchone()[0])
        if stamp == entry["stamp"]:
            return
        previous = entry["rows"] if entry["stamp"] and entry["stamp"][:2] == (owner, chat) else {}
        rows = {}
        for key, doc, counts in self.moss._turn_rows(chat):
            cached = previous.get(key)
            if cached is None or cached[:2] != (doc, counts):
                turn = self.moss._public_turn(doc, counts, chat_id=chat)
                cached = (doc, counts, self.encode(turn), bool(turn.get("transport")))
            rows[key] = cached
        entry["rows"] = rows
        entry["turns"] = b",".join(row[2] for row in rows.values())
        entry["metadata"] = None
        entry["stamp"] = stamp

    def read(self, transport_owner=None, owner_code=None):
        owner = self.moss.normalize_owner(owner_code)
        entry = self._entry(owner)
        # Expiration can change the visible memories without advancing the revision.
        snapshot = self.moss._state_metadata(owner_code=owner)
        snapshot["speech_prepare"] = self.speech_prepare
        snapshot["speech_mic_warm"] = self.speech_mic_warm
        snapshot["speech_mic_warm_on_activity"] = self.speech_mic_warm_on_activity
        snapshot["speech_session_warm"] = self.speech_session_warm
        snapshot["jev_handoff"] = DRAFT_HANDOFF_ENABLED
        chat_id = snapshot["chat_id"]
        self._refresh_turns(entry, chat_id, owner)
        rows = entry["rows"]
        owned = rows.get(transport_owner)
        if owned and owned[3]:
            # Encode the owner-only token separately, so public SSE and GET cannot reuse it.
            owned_turn = self.encode(self.moss._public_turn(owned[0], owned[1], transport_owner, chat_id=chat_id))
            turns = b",".join(owned_turn if key == transport_owner else row[2] for key, row in rows.items())
            body = self.encode(snapshot)[:-1] + b',"turns":[' + turns + b"]}"
            return snapshot["revision"], body
        if entry["metadata"] != snapshot:
            entry["metadata"] = snapshot
            entry["body"] = self.encode(snapshot)[:-1] + b',"turns":[' + entry["turns"] + b"]}"
        return snapshot["revision"], entry["body"]


def application(moss, local_engine, data, port, token, stopped, *, qwen_backend="auto", vulkan_device=None, allow_cpu=False,
                speech_idle_seconds=150, speech_standby_seconds=0, default_mic_warm_mode="0",
                default_session_warm="0", fui_public=None, lan_hosts=(), tls_port=0):
    voice = LocalVoice()
    speech = MossSpeech(data, idle_seconds=speech_idle_seconds, standby_seconds=speech_standby_seconds)
    device_status = DEFAULT_DEVICE_CACHE
    current_weather = CurrentWeatherCache()
    handoffs = moss.jev_handoffs
    runtime_subscribers = set()
    subscribers_by_owner: dict[str, set[asyncio.Event]] = {}
    backend_log = BackendLogHub(data)
    moss.rsi.on_event = backend_log.emit
    moss.sag.on_event = backend_log.emit
    moss.pulse.on_log = backend_log.emit
    moss.consolidator.on_log = backend_log.emit
    moss.jobs.on_log = backend_log.emit
    moss.iot.on_log = backend_log.emit
    runtime = RuntimeLog(moss.db, on_emit=backend_log.emit, has_observers=lambda: bool(backend_log.subscribers))
    lan_host_list = [h.strip() for h in (lan_hosts or ()) if h and h.strip() not in {"127.0.0.1", "localhost", "0.0.0.0"}]
    listen_summary = ", ".join(["127.0.0.1", *lan_host_list])
    backend_log.emit(f"MOSS 550W backend listening {listen_summary}:{port} model={moss.model_id}", source="SYS", level="ok")
    wake = BrowserWake(token)
    last_auto_dream = [0.0]
    boot_monotonic = perf_counter()
    accepted_hosts = {f"127.0.0.1:{port}", f"localhost:{port}", *(f"{h}:{port}" for h in lan_host_list)}
    if tls_port:
        accepted_hosts.update({f"127.0.0.1:{tls_port}", f"localhost:{tls_port}", *(f"{h}:{tls_port}" for h in lan_host_list)})
    speech_prepare = os.environ.get("MOSS_SPEECH_PREPARE", "1") == "1"
    mic_warm_mode = os.environ.get("MOSS_SPEECH_MIC_WARM", default_mic_warm_mode)
    speech_mic_warm = speech_prepare and mic_warm_mode in {"1", "activity"}
    speech_mic_warm_on_activity = speech_mic_warm and mic_warm_mode == "activity"
    speech_session_warm = speech_prepare and os.environ.get("MOSS_SPEECH_SESSION_WARM", default_session_warm) == "1"
    payloads = _StatePayload(moss, speech_prepare, speech_mic_warm, speech_mic_warm_on_activity, speech_session_warm)

    def can_warm_microphone():
        return moss.model_id != "local" and local_engine() == "standby"

    def changed_owner(owner_code=None):
        runtime.capture()
        for signal in tuple(runtime_subscribers):
            signal.set()
        if owner_code:
            for signal in tuple(subscribers_by_owner.get(owner_code, ())):
                signal.set()
        else:
            for group in list(subscribers_by_owner.values()):
                for signal in tuple(group):
                    signal.set()

    def changed():
        changed_owner(None)

    moss.on_change = changed
    moss.on_owner_change = changed_owner

    def _req_owner(request):
        ident = request.get("moss_identity")
        if isinstance(ident, dict) and ident.get("code"):
            return moss.normalize_owner(ident["code"])
        auth_check = request.app.get("moss_auth_check")
        if auth_check:
            ok, resolved = auth_check(request)
            if ok and isinstance(resolved, dict) and resolved.get("code"):
                return moss.normalize_owner(resolved["code"])
        return moss.DEFAULT_OWNER

    def state_response(*, transport_owner=None, owner_code=None, headers=None):
        _, body = payloads.read(transport_owner, owner_code=owner_code)
        return web.Response(body=body, content_type="application/json", charset="utf-8", headers=headers)

    _gzip_static_cache = OrderedDict()
    _GZIP_CACHE_LIMIT = 32
    _GZIP_EXTS = (".js", ".mjs", ".css", ".svg", ".json", ".html")
    _GZIP_MIME = {"application/json", "text/plain", "text/markdown", "text/html",
                  "application/javascript", "text/javascript", "text/css", "image/svg+xml"}

    def _build_gzip_entry(file_path: Path, mtime_ns: int, size: int):
        gz = gzip.compress(file_path.read_bytes(), compresslevel=6)
        etag = f'"{mtime_ns:x}-{size:x}-gz"'
        ctype = mimetypes.guess_type(file_path.name)[0] or "application/octet-stream"
        return (gz, etag, ctype)

    async def _cached_gzip_file(file_path: Path):
        st = file_path.stat()
        if st.st_size < 4096:
            return None
        key = (str(file_path), st.st_mtime_ns, st.st_size)
        hit = _gzip_static_cache.get(key)
        if hit is not None:
            _gzip_static_cache.move_to_end(key)
            return hit
        entry = await asyncio.to_thread(_build_gzip_entry, file_path, st.st_mtime_ns, st.st_size)
        _gzip_static_cache[key] = entry
        while len(_gzip_static_cache) > _GZIP_CACHE_LIMIT:
            _gzip_static_cache.popitem(last=False)
        return entry

    ADMIN_GET_PATHS = frozenset({
        "/api/online-music/config", "/api/console-settings/providers",
        "/api/console-settings/library", "/api/iot/config",
        "/api/notes", "/api/sag", "/api/soul", "/api/soul/export",
        "/api/rsi", "/api/jobs", "/api/watchers", "/api/routines",
        "/api/ha/entities", "/api/music/prefs", "/api/skills",
        "/api/hardware/moss/stream", "/api/runtime-log/source",
        "/api/online-music/browse", "/api/mcp/servers", "/api/mcp/elicitations", "/api/mcp/progress",
        "/api/desktop/uia", "/api/desktop/som",
    })
    ADMIN_WRITE_PATHS = frozenset({
        "/api/select-model", "/api/console-settings/providers", "/api/console-settings/library",
        "/api/online-music/config", "/api/online-music/ping", "/api/online-music/scrobble",
        "/api/music/prefs",
        "/api/iot/config", "/api/iot/ha-mcp-discover", "/api/ha/service",
        "/api/hardware/moss/command", "/api/hardware/moss/telemetry", "/api/hardware/moss/audio", "/api/hardware/moss/token",
        "/api/proactive/config", "/api/proactive/briefing",
        "/api/watchers", "/api/skills", "/api/sag/ingest", "/api/sag/query", "/api/sag/invalidate",
        "/api/jobs", "/api/rsi/iterate", "/api/rsi/eval",
        "/api/brain/consolidate", "/api/soul/profile", "/api/soul/beliefs",
        "/api/soul/distill", "/api/routines", "/api/auth/config", "/api/auth/users",
        "/api/shutdown", "/api/approve", "/api/timer-dismiss", "/api/notes",
        "/api/context/ocr", "/api/context/jev-handoff", "/api/context/vision-to-sag", "/api/prepare-speech",
        "/api/mcp/servers", "/api/mcp/test", "/api/desktop/uia/action",
    })
    ADMIN_WRITE_PREFIXES = (
        "/api/watchers/", "/api/rsi/lessons/", "/api/skills/", "/api/auth/users/",
        "/api/soul/profile/", "/api/soul/beliefs/", "/api/routines/", "/api/proactive/alerts/",
        "/api/notes/", "/api/mcp/servers/", "/api/mcp/elicitations/",
    )

    @web.middleware
    async def local_requests(request, handler):
        origin = request.headers.get("Origin")
        if request.host not in accepted_hosts or (origin and origin != f"{request.scheme}://{request.host}"):
            raise web.HTTPForbidden()
        auth_check = request.app.get("moss_auth_check")
        is_internal_callback = (
            request.remote in {"127.0.0.1", "::1"}
            and request.path in {"/api/timer-notification", "/api/shutdown", "/api/wake/activate", "/api/wake/status"}
        )
        needs_auth = (
            (request.path.startswith(("/api/", "/media/", "/drafts/", "/ws/"))
             or request.path in {"/conversation/runtime-log", "/fui/local-weather"})
            and request.path not in {"/api/health", "/api/auth/status", "/api/auth/verify", "/api/auth/logout", "/api/push/feedback"}
            and not is_internal_callback
        )
        is_hw_device = False
        if (
            request.path in {"/api/hardware/moss/stream", "/api/hardware/moss/telemetry", "/api/hardware/moss/audio"}
            and hasattr(moss, "iot")
        ):
            hw_body = b""
            if request.headers.get("X-MOSS-HW-Sig") and request.method in {"POST", "PUT", "PATCH"}:
                clen = request.content_length
                if clen is not None and clen > 2_097_152:
                    return web.json_response({"error": "硬件请求体过大"}, status=413)
                hw_body = await request.read()
                if len(hw_body) > 2_097_152:
                    return web.json_response({"error": "硬件请求体过大"}, status=413)
            is_hw_device = moss.iot.verify_hw_request(
                request.headers,
                method=request.method,
                path=request.rel_url.path_qs,
                body=hw_body,
            )
        if is_hw_device:
            request["moss_identity"] = {"code": moss.DEFAULT_OWNER, "role": "HW", "device": True}
        elif auth_check and needs_auth:
            authed, ident = auth_check(request)
            if not authed:
                return web.json_response({"error": "需要输入 4 位 550W 授权码验证身份", "auth_required": True},
                                         status=401, headers={"Cache-Control": "no-store"})
            request["moss_identity"] = ident
            # CS-only system administration guard: C operators may only personalize badge/location/spectrum/tone
            is_cs = ident.get("role") == "CS"
            if not is_cs:
                p = request.path
                admin_get_blocked = request.method == "GET" and p in ADMIN_GET_PATHS
                admin_write_blocked = request.method in {"POST", "DELETE", "PUT"} and (
                    p in ADMIN_WRITE_PATHS or p.startswith(ADMIN_WRITE_PREFIXES)
                )
                if admin_get_blocked or admin_write_blocked:
                    return web.json_response(
                        {"error": "当前为 C 级普通权限，仅可设置工牌、定位、频谱及陪伴语气；该系统配置需 CS 管理员授权。",
                         "required_role": "CS", "role": ident.get("role", "C")},
                        status=403, headers={"Cache-Control": "no-store"},
                    )
        expected_type = {
            "/api/transcribe": "audio/wav",
            "/api/transcribe/stream/chunk": "application/octet-stream",
            "/api/transcribe/turn-check": "application/octet-stream",
            "/api/hardware/moss/audio": "application/octet-stream",
            "/api/context/ocr": "image/png",
        }.get(request.path, "application/json")
        if request.method == "POST" and request.content_type != expected_type:
            raise web.HTTPUnsupportedMediaType()
        started = perf_counter()
        path = request.path
        should_log = (path.startswith(("/api/", "/media/")) and path not in {
            "/api/events", "/api/runtime-log/stream", "/api/device-status", "/api/health",
        })
        try:
            response = await handler(request)
        except web.HTTPException as exc:
            if should_log:
                ms = (perf_counter() - started) * 1000
                backend_log.emit(f"{request.method} {path} -> {exc.status} ({ms:.0f}ms)",
                                 source="HTTP", level="warn" if exc.status < 500 else "crit", error=exc.status >= 400)
            raise
        if (request.method in {"GET", "HEAD"} and getattr(response, "status", 0) == 200
                and "Cache-Control" not in response.headers
                and path.startswith("/conversation-assets/")
                and (path == "/conversation-assets/moss-render.js"
                     or path.endswith((".glb", ".bin", ".wasm", ".task", ".json", ".png", ".jpg", ".webp", ".woff2")))):
            response.headers["Cache-Control"] = "public, max-age=86400"
        # Lightweight Gzip compression for large JS/CSS/SVG/JSON responses when client supports gzip
        accepts_gzip = "gzip" in request.headers.get("Accept-Encoding", "").lower()
        if (accepts_gzip and request.method == "GET" and getattr(response, "status", 0) == 200
                and "Range" not in request.headers and "Content-Encoding" not in response.headers):
            if isinstance(response, web.FileResponse) and path.endswith(_GZIP_EXTS):
                fpath = getattr(response, "_path", None)
                if isinstance(fpath, Path) and fpath.is_file():
                    cached = await _cached_gzip_file(fpath)
                    if cached is not None:
                        gz_bytes, etag, ctype = cached
                        out_headers = {"Content-Encoding": "gzip", "Vary": "Accept-Encoding", "ETag": etag}
                        if "Cache-Control" in response.headers:
                            out_headers["Cache-Control"] = response.headers["Cache-Control"]
                        if request.headers.get("If-None-Match") == etag:
                            response = web.Response(status=304, headers=out_headers)
                        else:
                            response = web.Response(body=gz_bytes, content_type=ctype, headers=out_headers)
            elif (type(response) is web.Response and response.body and len(response.body) >= 2048
                  and response.content_type in _GZIP_MIME):
                response.enable_compression(web.ContentCoding.gzip)
                response.headers["Vary"] = "Accept-Encoding"
        if should_log:
            ms = (perf_counter() - started) * 1000
            status = getattr(response, "status", 200)
            extra = ""
            if path in {"/api/speak", "/api/speak-batch"}:
                st = response.headers.get("Server-Timing", "")
                extra = f" [{st}]" if st else ""
            backend_log.emit(f"{request.method} {path} {status} ({ms:.0f}ms){extra}",
                             source="TTS" if "speak" in path else "ASR" if "transcribe" in path else "MEDIA" if path.startswith("/media/") else "HTTP",
                             level="ok" if status < 300 else "warn" if status < 500 else "crit",
                             error=status >= 400)
        return response

    async def jev_handoff(request):
        if request.headers.get("Origin") != f"{request.scheme}://{request.host}":
            raise web.HTTPForbidden()
        if not DRAFT_HANDOFF_ENABLED:
            return web.json_response({"status":"refused", "error":"本机草稿窗不可用。"}, status=503)
        try:
            result = await handoffs.submit(await request.json())
        except ValueError as error:
            return web.json_response({"status":"refused", "error":str(error)}, status=400)
        code = {"filled":200, "refused":409, "uncertain":503}[result["status"]]
        return web.json_response(result, status=code, headers={"Cache-Control":"no-store"})

    async def close_handoffs(app):
        await handoffs.close()

    async def personality_endpoint(request):
        from personality import personality_list
        owner = _req_owner(request)
        if request.method == "GET":
            return web.json_response({"selected": moss.owner_personality(owner), "personalities": personality_list()},
                                     headers={"Cache-Control": "no-store"})
        try:
            body = await request.json()
            preset_id = body.get("id") if isinstance(body, dict) else None
            await moss.select_personality(preset_id, owner_code=owner)
        except (ValueError, KeyError) as exc:
            return web.json_response({"error": str(exc)}, status=400)
        return state_response(owner_code=owner)

    async def image_question(request):
        owner = _req_owner(request)
        try:
            body = await request.clone(client_max_size=IMAGE_MAX_JSON).json()
            if not isinstance(body, dict) or body.get("model_id") != WINDOW_IMAGE_PROVIDER:
                raise ValueError("请核对窗口画面的百炼提交目标。")
            chat_id, source_id, text = (body.get(key) for key in ("chat_id", "turn_id", "text"))
            if not all(isinstance(value, str) and value.strip() for value in (chat_id, source_id, text)):
                raise ValueError("请提供窗口画面来源和问题。")
            if len(text) > 1200 or len(text.encode("utf-8")) > 2700:
                raise ValueError("请输入一条不超过 1200 个字符、2700 字节的问题。")
            moss.require_chat_owner(chat_id, owner)
            if chat_id != moss.active_chat_for(owner) or not moss.model_available(WINDOW_IMAGE_PROVIDER):
                raise ValueError("请打开当前对话并核对百炼模型是否可用。")
            image, size = await asyncio.to_thread(prepare_window_image, body.get("image"))
            if not await moss.message(text, chat_id, image_context=(source_id, image, size), owner_code=owner):
                raise ValueError("请输入针对画面的问题。")
            return state_response(owner_code=owner, headers={"Cache-Control": "no-store"})
        except web.HTTPRequestEntityTooLarge:
            return web.json_response({"error": "截图超出 8 MiB，请选择较小的窗口。"}, status=413)
        except PermissionError as error:
            return web.json_response({"error": str(error)}, status=403)
        except (ValueError, KeyError) as error:
            return web.json_response({"error": str(error)}, status=409)

    async def timer_dismiss(request):
        try:
            body = await request.json()
            with moss.db:
                moss.timers.dismiss(body.get("id") if isinstance(body, dict) else None)
                moss.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
            moss._notify()
            await moss.sync_reminders()
            return web.json_response({"ok": True})
        except ValueError as error:
            return web.json_response({"error": str(error)}, status=400)

    async def _read_json_dict(request):
        try:
            body = await request.json()
        except (ValueError, UnicodeDecodeError) as exc:
            raise ValueError("请求体必须是合法 JSON。") from exc
        if not isinstance(body, dict):
            raise ValueError("请求体必须是 JSON 对象。")
        return body

    async def timer_notification(request):
        try:
            body = await _read_json_dict(request)
        except ValueError:
            raise web.HTTPBadRequest()
        supplied = body.get("token")
        if not isinstance(supplied, str) or not supplied.isascii() or not hmac.compare_digest(supplied, token):
            raise web.HTTPForbidden()
        key, delivered = body.get("id"), body.get("delivered", False)
        generation = body.get("generation", 0)
        if (type(key) is not int or not 0 < key < 2**63 or type(delivered) is not bool
                or type(generation) is not int or not 0 <= generation < 2**63):
            raise web.HTTPBadRequest()
        with moss.db:
            item = moss.timers.notification(key, delivered=delivered, generation=generation)
        return web.json_response({"timer": item})

    async def action(request):
        transport_owner = None
        owner = _req_owner(request)
        try:
            body = await request.json()
            verb = request.match_info["verb"]
            if not isinstance(body, dict):
                raise ValueError("需要 JSON 对象")
            if verb == "new-chat":
                await moss.new_chat(owner_code=owner)
            elif verb == "cancel-weather":
                chat_id, turn_id = body.get("chat_id"), body.get("turn_id")
                if (not isinstance(chat_id, str) or not chat_id or not isinstance(turn_id, str)
                        or not re.fullmatch("[0-9a-f]{32}", turn_id)):
                    return web.json_response({"error": "请指定天气查询所属的对话和轮次。"}, status=400)
                try:
                    await moss.cancel_weather(turn_id, chat_id=chat_id, owner_code=owner)
                except KeyError:
                    return web.json_response({"error": "这段对话中找不到该天气查询。"}, status=404)
            elif verb == "transport-result":
                moss.finish_transport(body, owner_code=owner)
            elif verb in {"media-select", "media-event"}:
                chat, turn, media = (body.get(k) for k in ("chat_id", "turn_id", "media_id"))
                if not all(isinstance(k, str) and k for k in (chat, turn, media)):
                    raise ValueError("缺少对话、轮次或媒体标识")
                moss.require_chat_owner(chat, owner)
                if verb == "media-select":
                    await moss.select_media(chat, turn, media, body.get("index"), owner_code=owner)
                else:
                    event, play_id = body.get("event"), body.get("play_id")
                    recover = body.get("recover") is True and event == "failed"
                    if recover and "position_s" in body:
                        def connected():
                            transport = request.transport
                            return transport is not None and not transport.is_closing()
                        if chat == moss.active_chat_for(owner) and await moss.resume_failed_track(chat, turn, media, play_id, body["position_s"], connected):
                            return state_response(owner_code=owner)
                        return web.json_response({"ok": True})
                    moss.record_playback(chat, turn, media, event, play_id, body.get("started_at_us"), owner_code=owner)
                    if recover:
                        if await moss.recover_failed_track(chat, turn, media):
                            return state_response(owner_code=owner)
                    return web.json_response({"ok": True})
            else:
                fields = {"message": "text", "approve": "turn_id", "cancel": "turn_id", "select-model": "id",
                          "remember": "text", "forget": "id", "switch-chat": "id", "select-personality": "id"}
                arg = body.get(fields[verb])
                if not isinstance(arg, str) or not arg.strip():
                    raise ValueError("缺少文字或操作标识")
                weather_args = {}
                if verb == "message" and ("background_weather" in body or "weather_request_id" in body):
                    enabled = body.get("background_weather", False)
                    if type(enabled) is not bool or ("weather_request_id" in body and not enabled):
                        return web.json_response({"error": "天气委派选项无效。"}, status=400)
                    if enabled:
                        chat_id, request_id = body.get("chat_id"), body.get("weather_request_id")
                        if (not isinstance(chat_id, str) or not chat_id or not isinstance(request_id, str)
                                or not re.fullmatch("[0-9a-f]{32}", request_id)):
                            return web.json_response({"error": "后台天气查询需要对话和有效的请求编号。"}, status=400)
                        weather_args = {"background_weather": True, "weather_request_id": request_id}
                if verb == "message" and not body.get("chat_id"):
                    if any(field in body for field in ("reply_context_turn", "reply_context_goal", "reply_context_request_id")):
                        raise ValueError("请指定拟回复所属的对话。")
                    if "window_context" in body:
                        raise ValueError("请指定窗口文字所属的对话。")
                if verb == "message" and "window_context" in body and not isinstance(body["window_context"], dict):
                    raise ValueError("请提供有效的窗口文字来源。")
                position = (browser_position(body["browser_location"])
                            if verb == "message" and "browser_location" in body else None)
                configured = (configured_position(body["preferred_city_id"])
                              if verb == "message" and "preferred_city_id" in body else None)
                if verb == "message" and body.get("chat_id"):
                    transport_owner = await moss.message(arg, chat_id=body["chat_id"], player=body.get("player"),
                                                         transport_request_id=body.get("transport_request_id"),
                                                         queued_player=body.get("queued_player"),
                                                         reply_context_turn=body.get("reply_context_turn"),
                                                         reply_context_goal=body.get("reply_context_goal"),
                                                         reply_context_request_id=body.get("reply_context_request_id"),
                                                         window_context=body.get("window_context"), browser_location=position,
                                                         configured_location=configured, owner_code=owner, **weather_args)
                elif verb == "message":
                    await moss.message(arg, browser_location=position, configured_location=configured, owner_code=owner)
                elif verb in {"approve", "cancel"}:
                    draft_only = body.get("pending_draft_only") is True
                    calendar_only = body.get("pending_calendar_only") is True
                    if draft_only and calendar_only:
                        raise ValueError("语音决定只能对应一项待确认操作。")
                    if "conversation_only" in body:
                        chat_id = body.get("chat_id")
                        if (verb != "cancel" or set(body) != {"turn_id", "chat_id", "conversation_only"}
                                or body["conversation_only"] is not True or not isinstance(chat_id, str) or not chat_id):
                            raise ValueError("请指定当前对话及要结束的回复轮次。")
                        await moss.cancel(arg, conversation_only=True, chat_id=chat_id, owner_code=owner)
                    else:
                        await getattr(moss, verb)(arg, pending_draft_only=draft_only, pending_calendar_only=calendar_only, owner_code=owner)
                elif verb in {"remember", "forget", "switch-chat", "select-personality"}:
                    await getattr(moss, verb.replace("-", "_"))(arg, owner_code=owner)
                else:
                    if verb == "select-model" and arg == "local":
                        await speech.release_microphone()
                        if hasattr(speech, "release_session"):
                            await speech.release_session(force_stop=True)
                        if hasattr(speech, "idle"):
                            await speech.idle()
                    await getattr(moss, verb.replace("-", "_"))(arg)
        except PermissionError as exc:
            return web.json_response({"error": str(exc)}, status=403)
        except WeatherJobLimit as exc:
            return web.json_response({"error": str(exc)}, status=429)
        except (ValueError, KeyError) as exc:
            return web.json_response({"error": str(exc)}, status=409)
        return state_response(transport_owner=transport_owner, owner_code=owner)

    async def mobile_page(request):
        if fui_public is not None:
            mfile = fui_public / "mobile.html"
            if mfile.is_file():
                return web.FileResponse(mfile, headers={"Cache-Control": "no-cache"})
        raise web.HTTPNotFound()

    async def shutdown(request):
        if request.remote not in {"127.0.0.1", "::1"}:
            raise web.HTTPForbidden()
        try:
            body = await _read_json_dict(request)
        except ValueError:
            raise web.HTTPBadRequest()
        if not hmac.compare_digest(str(body.get("token", "")), token):
            raise web.HTTPForbidden()
        asyncio.get_running_loop().call_soon(stopped.set)
        return web.json_response({"stopping": True})

    async def index(request):
        if fui_public is not None and request.path == "/":
            return web.FileResponse(fui_public / "index.html", headers={"Cache-Control": "no-cache"})
        return web.FileResponse(ROOT / "static/conversation.html", headers={"Cache-Control": "no-cache"})

    async def status_page(request):
        if fui_public is not None:
            return web.FileResponse(fui_public / "status.html", headers={"Cache-Control": "no-cache"})
        return web.FileResponse(ROOT / "static/device-status.html", headers={"Cache-Control": "no-cache"})

    async def model_view(request):
        return web.FileResponse(ROOT / "static/conversation-assets/moss-view.js",
                                headers={"Cache-Control": "no-cache"})

    app = web.Application(middlewares=[local_requests], client_max_size=16 * 1024 * 1024)
    app["moss_voice_service"] = voice
    app["moss_speech_service"] = speech
    install_runtime_loops(
        app,
        moss,
        stopped,
        device_status=device_status,
        current_weather=current_weather,
        backend_log=backend_log,
        runtime=runtime,
        subscribers_by_owner=subscribers_by_owner,
        runtime_subscribers=runtime_subscribers,
        boot_monotonic=boot_monotonic,
        last_auto_dream=last_auto_dream,
    )
    app.on_shutdown.append(close_handoffs)
    app.add_routes([
        web.get("/", index),
        web.get("/status", status_page),
        web.get("/status.html", status_page),
        web.get("/mobile", mobile_page),
        web.get("/mobile.html", mobile_page),
        web.post("/api/context/image-question", image_question),
        web.post("/api/context/jev-handoff", jev_handoff),
        web.post("/api/timer-dismiss", timer_dismiss),
        web.post("/api/timer-notification", timer_notification),
        web.post("/api/shutdown", shutdown),
        web.post(r"/api/wake/{wake_action:activate|status|claim|shown}", wake.handle),
        web.get("/api/personality", personality_endpoint),
        web.post("/api/personality", personality_endpoint),
        web.post("/api/{verb:message|approve|cancel|cancel-weather|remember|forget|new-chat|switch-chat|select-model|select-personality|media-select|media-event|transport-result}", action),
        web.get("/media/{media_id}", moss.media.stream),
        web.get("/conversation", index),
        web.get("/conversation-assets/moss-view.js", model_view),
        web.static("/conversation-assets", ROOT / "static/conversation-assets"),
        web.static("/static", ROOT / "static"),
    ])
    install_voice_routes(
        app,
        voice=voice,
        speech=speech,
        read_json_dict=_read_json_dict,
        speech_prepare=speech_prepare,
        speech_mic_warm=speech_mic_warm,
        speech_mic_warm_on_activity=speech_mic_warm_on_activity,
        speech_session_warm=speech_session_warm,
        can_warm_microphone=can_warm_microphone,
        root_dir=ROOT,
    )
    install_console_routes(
        app,
        moss,
        stopped,
        local_engine=local_engine,
        qwen_backend=qwen_backend,
        vulkan_device=vulkan_device,
        allow_cpu=allow_cpu,
        speech_standby_seconds=speech_standby_seconds,
        speech_session_warm=speech_session_warm,
        speech=speech,
        device_status=device_status,
        current_weather=current_weather,
        backend_log=backend_log,
        runtime=runtime,
        runtime_subscribers=runtime_subscribers,
        subscribers_by_owner=subscribers_by_owner,
        wake=wake,
        payloads=payloads,
        req_owner=_req_owner,
        state_response=state_response,
        fui_public=fui_public,
    )
    install_chat_attachment_routes(
        app,
        moss,
        req_owner=_req_owner,
        state_response=state_response,
        prepare_window_image=prepare_window_image,
        recognize_capture=recognize_capture,
        window_image_provider=WINDOW_IMAGE_PROVIDER,
    )
    install_brain_iot_routes(
        app,
        moss,
        stopped,
        device_status=device_status,
        prepare_window_image=prepare_window_image,
        recognize_capture=recognize_capture,
        image_max_json=IMAGE_MAX_JSON,
        window_image_provider=WINDOW_IMAGE_PROVIDER,
        read_json_dict=_read_json_dict,
        lan_host_list=lan_host_list,
        port=port,
        tls_port=tls_port,
    )
    install_online_music_routes(app, moss)
    from console_settings import install_console_settings
    install_console_settings(app, moss)
    if fui_public is not None:
        from fui_routes import install_fui
        install_fui(app, fui_public)
    return app


def _ensure_lan_tls_cert(data: Path, lan_hosts: list[str]) -> tuple[Path, Path]:
    """Generate or reuse a 365-day self-signed X.509 v3 SAN cert for localhost + LAN IPv4s."""
    import ipaddress
    from datetime import datetime, timedelta, timezone
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

    tls_dir = data / "tls"
    tls_dir.mkdir(parents=True, exist_ok=True)
    cert_path = tls_dir / "moss-lan.crt"
    key_path = tls_dir / "moss-lan.key"
    san_meta = tls_dir / "moss-lan.san.json"
    desired_ips = sorted({"127.0.0.1", *(h for h in lan_hosts if h and h != "0.0.0.0")})

    if cert_path.is_file() and key_path.is_file() and san_meta.is_file():
        try:
            meta = json.loads(san_meta.read_text(encoding="utf-8"))
            cert_obj = x509.load_pem_x509_certificate(cert_path.read_bytes())
            exp = getattr(cert_obj, "not_valid_after_utc", None) or cert_obj.not_valid_after.replace(tzinfo=timezone.utc)
            if meta.get("ips") == desired_ips and exp > datetime.now(timezone.utc) + timedelta(days=30):
                return cert_path, key_path
        except Exception:
            pass

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    cn = lan_hosts[0] if lan_hosts else "127.0.0.1"
    subject = issuer = x509.Name([
        x509.NameAttribute(NameOID.ORGANIZATION_NAME, "MOSS 550W Local Console"),
        x509.NameAttribute(NameOID.COMMON_NAME, cn),
    ])
    san_entries = [x509.DNSName("localhost")]
    for ip_str in desired_ips:
        try:
            san_entries.append(x509.IPAddress(ipaddress.ip_address(ip_str)))
        except ValueError:
            san_entries.append(x509.DNSName(ip_str))

    now_utc = datetime.now(timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now_utc - timedelta(minutes=5))
        .not_valid_after(now_utc + timedelta(days=365))
        .add_extension(x509.SubjectAlternativeName(san_entries), critical=False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .sign(key, hashes.SHA256())
    )
    key_path.write_bytes(
        key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.TraditionalOpenSSL,
            encryption_algorithm=serialization.NoEncryption(),
        )
    )
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    san_meta.write_text(json.dumps({"ips": desired_ips, "created_at": now_utc.isoformat()}, indent=2), encoding="utf-8")
    return cert_path, key_path


async def run(args):
    data = args.data.resolve()
    data.mkdir(exist_ok=True, parents=True)
    lan_hosts = [h.strip() for h in (args.lan_host or "").split(",") if h.strip() and h.strip() not in {"127.0.0.1", "localhost"}]
    os.environ["NO_PROXY"] = ",".join(filter(None, [os.environ.get("NO_PROXY"), "127.0.0.1", "localhost", *lan_hosts]))
    local_port(args.port)
    stopped = asyncio.Event()
    async with AsyncExitStack() as stack:
        stack.callback(MCP_DATA.reset, MCP_DATA.set(data))
        lock = stack.enter_context((data / "owner.lock").open("a+b"))
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        local_engine = "external" if args.model_url else "standby"
        local_lock = asyncio.Lock()
        current_engine_stack = [None]
        local_health_url = [""]
        moss = None

        async def _close_engine_stack():
            if current_engine_stack[0] is not None:
                try:
                    await current_engine_stack[0].aclose()
                except Exception:
                    pass
                current_engine_stack[0] = None

        stack.push_async_callback(_close_engine_stack)

        def _pick_free_local_port():
            for _ in range(24):
                with socket.socket() as s:
                    s.bind(("127.0.0.1", 0))
                    cand = int(s.getsockname()[1])
                if not (18222 <= cand <= 18321):
                    return cand
            with socket.socket() as s:
                s.bind(("127.0.0.1", 0))
                return int(s.getsockname()[1])

        async def _local_healthy(health_url: str) -> bool:
            if not health_url:
                return False
            try:
                async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=0.6)) as hc:
                    async with hc.get(health_url) as resp:
                        return resp.status == 200
            except Exception:
                return False

        async def start_local():
            nonlocal local_engine
            async with local_lock:
                if local_engine in {"cuda", "vulkan", "cpu"} and current_engine_stack[0] is not None:
                    if await _local_healthy(local_health_url[0]):
                        return
                    await _close_engine_stack()
                    local_engine = "standby"
                if local_engine == "standby":
                    ep = args.engine_port
                    try:
                        local_port(ep)
                    except OSError:
                        ep = _pick_free_local_port()
                    eng_stack = AsyncExitStack()
                    try:
                        _, _, local_engine = await eng_stack.enter_async_context(engine(
                            ep, data, backend=args.qwen_backend, vulkan_device=args.vulkan_device,
                            allow_cpu=args.allow_cpu))
                    except Exception:
                        await eng_stack.aclose()
                        raise
                    current_engine_stack[0] = eng_stack
                    local_health_url[0] = f"http://127.0.0.1:{ep}/health"
                    if moss is not None:
                        new_base = f"http://127.0.0.1:{ep}/v1"
                        if moss.local_base != new_base:
                            moss.local_base = new_base
                            old_cli = moss.clients.pop("local", None)
                            if old_cli is not None:
                                try:
                                    await old_cli.close()
                                except Exception:
                                    pass

        if args.model_url:
            if urlsplit(args.model_url).hostname not in {"127.0.0.1", "localhost"}:
                raise ValueError("测试模型必须在本机")
            base, model = args.model_url.rstrip("/"), args.model
        else:
            base, model = f"http://127.0.0.1:{args.engine_port}/v1", "moss-chat-qwen35-4b"
        moss = Moss(data, base, model, write_delay=args.write_delay, memory_url=args.memory_url,
                    prefer_cloud=not args.model_url, start_local=start_local,
                    draft_model_reply=args.draft_model_reply)
        stack.push_async_callback(moss.close)
        token = secrets.token_urlsafe(32)
        public = ROOT / "fui/public"
        isolated_fui = os.environ.get("MOSS_ISOLATED_FUI") == "1"
        new_frontend = public if (data == ROOT / "data" or isolated_fui) and (public / "index.html").is_file() else None
        tls_port = int(args.tls_port or 0)
        if tls_port:
            local_port(tls_port)
        app = application(moss, lambda: local_engine, data, args.port, token, stopped,
                          qwen_backend=args.qwen_backend, vulkan_device=args.vulkan_device, allow_cpu=args.allow_cpu,
                          default_mic_warm_mode="activity", default_session_warm="0" if isolated_fui else "1",
                          fui_public=new_frontend,
                          speech_standby_seconds=0 if isolated_fui else (90 if os.environ.get("MOSS_SPEECH_STANDBY", "1") == "1" else 0),
                          lan_hosts=lan_hosts, tls_port=tls_port)
        runner = web.AppRunner(app, access_log=None, shutdown_timeout=1)
        await runner.setup()
        stack.push_async_callback(runner.cleanup)
        await web.TCPSite(runner, "127.0.0.1", args.port).start()
        bound_lan = []
        bound_tls = []
        ssl_ctx = None
        if tls_port:
            import ssl
            cert_path, key_path = _ensure_lan_tls_cert(data, lan_hosts)
            ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ssl_ctx.load_cert_chain(str(cert_path), str(key_path))
            await web.TCPSite(runner, "127.0.0.1", tls_port, ssl_context=ssl_ctx).start()
        for h in lan_hosts:
            if h == "0.0.0.0":
                continue
            try:
                await web.TCPSite(runner, h, args.port).start()
                bound_lan.append(h)
            except OSError as exc:
                print(f"WARN: LAN HTTP bind failed on {h}:{args.port}: {exc}", flush=True)
            if ssl_ctx is not None:
                try:
                    await web.TCPSite(runner, h, tls_port, ssl_context=ssl_ctx).start()
                    bound_tls.append(h)
                except OSError as exc:
                    print(f"WARN: LAN HTTPS bind failed on {h}:{tls_port}: {exc}", flush=True)
        if not isolated_fui:
            moss.timers.enable_windows(data, args.port, startup=args)
            if moss.timers.windows:
                moss.timers.windows.save_startup()
        owner = data / "instance.json"
        temp = data / "instance.tmp"
        temp.write_text(json.dumps({
            "port": args.port, "tls_port": tls_port, "pid": os.getpid(),
            "token": token, "lan_hosts": bound_lan, "tls_hosts": bound_tls,
        }), encoding="utf-8")
        temp.replace(owner)
        stack.callback(owner.unlink, missing_ok=True)
        await moss.sync_reminders()
        lan_note = ("  LAN: " + ", ".join(f"http://{h}:{args.port}/" for h in bound_lan)) if bound_lan else ""
        tls_note = ("  HTTPS: " + ", ".join(f"https://{h}:{tls_port}/" for h in bound_tls)) if bound_tls else ""
        if bound_lan:
            try:
                ag_row = moss.db.execute("SELECT value FROM console_prefs WHERE key='_auth_gate'").fetchone()
                ag_cfg = json.loads(ag_row[0]) if ag_row else {}
                if not ag_cfg.get("lan_cs_local_only") and not ag_cfg.get("admin_pass_hash") and not os.environ.get("MOSS_ADMIN_PASS") and os.environ.get("MOSS_LAN_CS_LOCAL_ONLY") != "1":
                    print("WARN: LAN 模式使用默认 CS 授权码 MOSS；如需加固，请在 /api/auth/config 开启 lan_cs_local_only 或设置 MOSS_ADMIN_PASS。", flush=True)
            except Exception:
                pass
        print(f"MOSS http://127.0.0.1:{args.port}/{lan_note}{tls_note}", flush=True)
        await stopped.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=18221)
    parser.add_argument("--lan-host", default=os.environ.get("MOSS_LAN_HOST", ""),
                        help="逗号分隔的局域网监听 IPv4（例如 192.168.1.100），与 127.0.0.1 并行监听")
    parser.add_argument("--tls-port", type=int, default=int(os.environ.get("MOSS_TLS_PORT", "0") or 0),
                        help="可选局域网 HTTPS 端口（例如 18443），自动签发本地 SAN 证书以解锁麦克风/摄像头")
    parser.add_argument("--engine-port", type=int, default=18222)
    parser.add_argument("--qwen-backend", choices=("auto", "cuda", "vulkan", "cpu"), default="auto")
    parser.add_argument("--vulkan-device", help="以 llama-server --list-devices 输出的 Vulkan<N> 指定显卡")
    parser.add_argument("--allow-cpu", action="store_true", help="允许自动模式在显卡均不可用时使用 CPU")
    parser.add_argument("--model-url")
    parser.add_argument("--memory-url")
    parser.add_argument("--model", default="moss-chat-qwen35-4b")
    parser.add_argument("--data", type=Path, default=ROOT / "data")
    parser.add_argument("--write-delay", type=float, default=0)
    parser.add_argument("--draft-model-reply", action="store_true",
                        help="草稿保存后调用模型生成答复，用于对比回执耗时")
    args = parser.parse_args()
    if args.vulkan_device and (args.qwen_backend not in {"auto", "vulkan"}
                              or not re.fullmatch(r"Vulkan[0-9]+", args.vulkan_device)):
        parser.error("--vulkan-device 需要使用 Vulkan<N>，并配合 auto 或 vulkan 后端。")
    if args.allow_cpu and args.qwen_backend != "auto":
        parser.error("--allow-cpu 仅用于自动选择后端。")
    asyncio.run(run(args))
