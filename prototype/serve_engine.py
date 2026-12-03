"""Local Qwen process lifecycle shared by the server and verification suites."""

import asyncio
import os
import re
import secrets
import socket
import subprocess
import sys
from contextlib import AsyncExitStack, asynccontextmanager
from pathlib import Path

import aiohttp
import win32api
import win32con
import win32job

from local_model_discovery import resolve_local_model_spec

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
async def engine_process(port, log_dir, backend, *, vulkan_device=None, model=None):
    url = f"http://127.0.0.1:{port}"
    weights, inferred_model = resolve_local_model_spec(WEIGHTS)
    model = model or inferred_model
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
    cmd = [str(executable), "-m", str(weights), "--alias", model, "--host", "127.0.0.1",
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
async def engine(port, log_dir, *, backend="auto", vulkan_device=None, allow_cpu=False, model=None):
    local_port(port)
    candidates = ("cuda", "vulkan", "cpu") if allow_cpu else ("cuda", "vulkan")
    if backend != "auto":
        candidates = (backend,)
    async with AsyncExitStack() as stack:
        for candidate in candidates:
            try:
                ready = await stack.enter_async_context(engine_process(
                    port, log_dir, candidate, vulkan_device=vulkan_device, model=model))
            except (OSError, RuntimeError, TimeoutError, subprocess.TimeoutExpired) as exc:
                if candidate == candidates[-1]:
                    raise RuntimeError(f"本机 Qwen 未能使用 {candidate} 启动。详见 {log_dir / 'qwen.log'}，或在设置中使用 DeepSeek。") from exc
            else:
                yield ready
                return

