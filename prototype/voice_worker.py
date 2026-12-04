"""Windows process lifecycle and request protocol for the local OmniVoice worker."""

import asyncio
from contextlib import suppress
import inspect
import json
import os
import subprocess
import sys
from uuid import uuid4

import win32job


class OmniVoiceWorkerMixin:
    async def _start(self):
        if self.closing:
            raise ConnectionAbortedError()
        if self.worker and self.worker.returncode is None:
            return
        self._batch_capable = False
        models = self.studio / "models/models--k2-fsa--OmniVoice"
        self._status_worker_stamp, snapshot = await asyncio.to_thread(
            lambda: (
                self._status_voice_stamp(),
                (models / "refs/main").read_text(encoding="utf-8").strip(),
            )
        )
        if self.worker_group:
            self.worker_group.Close()
        name = "MossSpeech-" + uuid4().hex
        self.worker_group = win32job.CreateJobObject(None, name)
        limits = win32job.QueryInformationJobObject(self.worker_group, win32job.JobObjectExtendedLimitInformation)
        limits["BasicLimitInformation"]["LimitFlags"] |= win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        win32job.SetInformationJobObject(self.worker_group, win32job.JobObjectExtendedLimitInformation, limits)
        self.worker = await asyncio.create_subprocess_exec(
            str(self.studio / "project/.venv/Scripts/python.exe"), "-B", "-u", str(self.root / "managed_worker.py"),
            "--worker", "--model", str(models / "snapshots" / snapshot), "--reference", str(self.root / "reference.wav"),
            "--transcript", "感谢您十七年来的辛苦付出，恭喜您，明天可以离港回家了。",
            "--prompt-cache", str(self.cache), cwd=self.root, stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=subprocess.DEVNULL if sys.stderr is None else None,
            limit=32 * 1024 * 1024,
            creationflags=subprocess.CREATE_NO_WINDOW,
            env={**os.environ, "MOSS_SPEECH_JOB": name, "HF_HUB_OFFLINE": "1", "PYTHONDONTWRITEBYTECODE": "1", "PYTHONUTF8": "1",
                 "PYTHONUNBUFFERED": "1", "PYTHONIOENCODING": "utf-8"})
        if self.closing:
            await self._stop()
            raise ConnectionAbortedError()

    def _worker_reply_caps(self):
        try:
            sig = inspect.signature(self._worker_reply)
            params = list(sig.parameters.values())
            kw_ok = "cancel_event" in sig.parameters or any(p.kind is inspect.Parameter.VAR_KEYWORD for p in params)
            mem_ok = kw_ok or len(params) >= 5 or any(
                p.kind in (inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD) for p in params
            )
            return kw_ok, mem_ok
        except (TypeError, ValueError):
            return False, False

    async def _worker_reply(self, req, cancel, disconnected, timeout, cancel_event: asyncio.Event | None = None):
        try:
            self.worker.stdin.write(json.dumps(req, ensure_ascii=False).encode("utf-8") + b"\n")
            await self.worker.stdin.drain()
            async with asyncio.timeout(timeout):
                reading = asyncio.create_task(self.worker.stdout.readline())
                cancel_wait = asyncio.create_task(cancel_event.wait()) if cancel_event is not None else None
                try:
                    while not reading.done():
                        wait_set = {reading, cancel_wait} if (cancel_wait is not None and not cancel_wait.done()) else {reading}
                        await asyncio.wait(wait_set, timeout=.2, return_when=asyncio.FIRST_COMPLETED)
                        if reading.done():
                            break
                        if (disconnected() or (cancel_event is not None and cancel_event.is_set())) and not cancel.exists():
                            with suppress(OSError):
                                await asyncio.to_thread(cancel.touch)
                    line = reading.result()
                finally:
                    for pending in (cancel_wait, reading):
                        if pending is not None and not pending.done():
                            pending.cancel()
                            await asyncio.gather(pending, return_exceptions=True)
            if self.closing:
                raise ConnectionAbortedError()
            if not line:
                await self._stop()
                raise RuntimeError("本机 MOSS 语音进程已退出")
            try:
                reply = json.loads(line)
                if reply.get("request_id") != req["request_id"]:
                    raise ValueError("请求编号不一致")
            except (ValueError, AttributeError) as exc:
                await self._stop()
                raise RuntimeError("语音进程返回的请求编号无效") from exc
            return reply
        except (TimeoutError, asyncio.CancelledError, asyncio.LimitOverrunError, ValueError, OSError):
            # 确保进程退出后再释放其输出目录，防止超时后的旧回执被后续请求消费。
            await self._stop()
            raise

    async def _stop(self):
        worker, self.worker = self.worker, None
        self._batch_capable = self._used_worker = self._session_warm_ready = False
        group, self.worker_group = self.worker_group, None
        try:
            if worker and worker.returncode is None:
                with suppress(OSError):
                    worker.stdin.close()
                try:
                    await asyncio.wait_for(worker.wait(), 0.8)
                except TimeoutError:
                    with suppress(OSError):
                        worker.terminate()
                    try:
                        await asyncio.wait_for(worker.wait(), 1.2)
                    except TimeoutError:
                        with suppress(OSError):
                            worker.kill()
                        await worker.wait()
                except asyncio.CancelledError:
                    with suppress(OSError):
                        worker.terminate()
                    raise
                finally:
                    if worker.returncode is None:
                        with suppress(OSError):
                            worker.terminate()
        finally:
            if group:
                group.Close()
