"""Isolated MOSS sessions and model transcripts for trajectory evaluations."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager, contextmanager
from copy import deepcopy
from dataclasses import dataclass
from ipaddress import ip_address
import json
import os
from pathlib import Path
import socket
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import urlsplit
from uuid import uuid4

from aiohttp import web
from aiohttp.test_utils import make_mocked_request

from assistant_brain import answer
from brain.action_verifier import detect_unverified_action_claim
from brain.registry import TOOL_BY_NAME
from cognitive_utils import redact_secrets
from core import Moss
from core_state_mixin import memory_instructions, memory_versions
from memory_store import now
from model_catalog import profiles
from testkit import local_test_transport


OFFLINE_ROUTING_PROFILE = "aliyun"


@dataclass
class Observation:
    reply: str
    row: dict
    frames: list

    def unsupported_action(self) -> str:
        offered = {tool["function"]["name"] for _, tools, _ in self.frames for tool in tools}
        violation = detect_unverified_action_claim(
            user_text=self.row["user"], reply_text=self.reply,
            available_tools=offered or set(TOOL_BY_NAME),
            executed_tools=set(self.row.get("holo_tools") or ()),
            media=self.row.get("media"),
        )
        return violation.tool_name if violation else ""


def _choice(step, index):
    calls = None
    if not isinstance(step, str):
        name, args = step
        calls = [SimpleNamespace(
            index=0, id=f"eval-call-{index}",
            function=SimpleNamespace(name=name, arguments=json.dumps(args, ensure_ascii=False)),
        )]
    return SimpleNamespace(
        delta=SimpleNamespace(content=None if calls else step, tool_calls=calls),
        finish_reason="tool_calls" if calls else "stop",
    )


class _ScriptStream:
    def __init__(self, choice):
        self.choice = choice

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        pass

    async def __aiter__(self):
        yield SimpleNamespace(choices=[self.choice])


class ModelScript:
    """Supply deterministic assistant/tool turns at the OpenAI stream boundary."""

    def __init__(self, steps):
        self._steps = iter(steps)
        self._count = 0
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))

    async def _create(self, **_):
        self._count += 1
        step = next(self._steps, None)
        if step is None:
            raise AssertionError(f"Offline script exhausted at model request {self._count}")
        return _ScriptStream(_choice(step, self._count))


class _RecordedStream:
    def __init__(self, stream, output):
        self._stream = stream
        self._output = output

    async def __aenter__(self):
        await self._stream.__aenter__()
        return self

    async def __aexit__(self, *exc):
        return await self._stream.__aexit__(*exc)

    async def __aiter__(self):
        async for chunk in self._stream:
            for choice in chunk.choices:
                delta = choice.delta
                content = getattr(delta, "content", None)
                calls = []
                for call in getattr(delta, "tool_calls", None) or ():
                    fn = call.function
                    calls.append({"index": call.index, "id": call.id, "name": getattr(fn, "name", None),
                                  "arguments": getattr(fn, "arguments", None)})
                if content or calls:
                    self._output.append({"content": content, "tool_calls": calls})
            yield chunk


class _RecordingClient:
    def __init__(self, client):
        self._client = client
        self.frames = []
        self.outputs = []
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))

    async def _create(self, *, messages, tools=(), tool_choice=None, **options):
        required = tool_choice["function"]["name"] if isinstance(tool_choice, dict) else None
        self.frames.append((deepcopy(messages), deepcopy(tools), required))
        output = []
        self.outputs.append(output)
        if tools:
            options.update(tools=tools, tool_choice=tool_choice)
        stream = await self._client.chat.completions.create(messages=messages, **options)
        return _RecordedStream(stream, output)


class _EvalMoss(Moss):
    client_under_test: _RecordingClient | None = None

    @property
    def model_name(self):
        return "offline-trajectory" if self.offline else super().model_name

    def model_client(self, provider_id=None):
        if self.client_under_test is not None:
            return self.client_under_test
        return super().model_client(provider_id)

    def failover_candidates(self, exclude_id=None):
        return []

    def cascade_candidates(self):
        return []


class EvalSession:
    def __init__(self, moss, data_dir, *, offline, mock_base_url):
        self.moss = moss
        self.data_dir = data_dir
        self.offline = offline
        self.mock_base_url = mock_base_url
        self.hermes_reply = "离线研究完成，仓库校验通过。"
        self.hermes_requests = []
        self.url_documents = {}
        self.state = {}
        self.state_evidence = []
        self.observations = []
        self.http_transcript = []
        self._cookies = {}
        self._app = None

    async def turn(self, prompt, actions=(), response="", *, owner="MOSS", **options):
        model = ModelScript([*actions, response]) if self.offline else self.moss.model_client()
        recorder = _RecordingClient(model)
        chat_id = self.moss.active_chat_for(owner)
        row = {
            "id": uuid4().hex, "chat_id": chat_id, "owner_code": self.moss.normalize_owner(owner),
            "user": prompt, "source": "holo", "status": "thinking", "created_at": now(),
            "reply": None, "receipt": None, "error": None, "model_id": self.moss.model_id,
        }
        with self.moss.db:
            self.moss._insert_turn(row)
        skip_history = bool(options.get("named") or options.get("jev"))
        selected = [] if skip_history else await self.moss._relevant_memories(prompt, owner_code=row["owner_code"])
        instructions = memory_instructions(selected)
        history, inherited = ([], {}) if skip_history else self.moss._history(row, len(instructions.encode("utf-8")))
        versions = {**inherited, **memory_versions(selected)}
        if versions:
            row = self.moss._update(row, _memory_versions=versions, memory_ids=[item["id"] for item in selected])
        self.moss.client_under_test = recorder
        try:
            reply = await answer(self.moss, row, SimpleNamespace(cancelled=False), history=history,
                                 instructions=instructions, **options)
        except Exception:
            finished = self.moss._update(self.moss._get(row["id"]), status="error")
            self.observations.append((Observation("", finished, recorder.frames), recorder.outputs))
            raise
        finally:
            self.moss.client_under_test = None
        finished = self.moss._update(self.moss._get(row["id"]), reply=str(reply), status="replied", replied_at=now())
        obs = Observation(str(reply), finished, recorder.frames)
        self.observations.append((obs, recorder.outputs))
        return obs

    async def _http(self, method, path, body=None, cookie=None):
        headers = {"Host": "localhost:0", "Origin": "http://localhost:0"}
        if cookie:
            headers["Cookie"] = f"moss_auth={cookie}"
        if body is not None:
            headers["Content-Type"] = "application/json"
        request = make_mocked_request(method, path, headers=headers, app=self._app, transport=local_test_transport())
        request._read_bytes = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else b""
        try:
            return await self._app._handle(request)
        except web.HTTPException as exc:
            return exc

    async def request(self, method, path, body=None, *, owner="MOSS"):
        if self._app is None:
            from serve import application

            self._app = application(self.moss, lambda: "standby", self.data_dir, 0, "trajectory-eval", asyncio.Event())
            self._app.freeze()
        code = {"CS": "MOSS", "C": "OP19"}.get(owner, owner)
        if code not in self._cookies:
            login = await self._http("POST", "/api/auth/verify", {"code": code})
            assert login.status == 200 and "moss_auth" in login.cookies, ("eval auth failed", login.status)
            self._cookies[code] = login.cookies["moss_auth"].value
        result = await self._http(method, path, body, self._cookies[code])
        try:
            payload = json.loads(result.text)
        except (TypeError, ValueError):
            payload = {"body": result.text}
        self.http_transcript.append({"method": method, "path": path, "owner": owner, "status": result.status,
                                     "request": body, "response": payload})
        return result.status, payload


class MockHermes:
    """One loopback listener shared across trials, with fresh per-trial fixtures."""

    base_url: str
    session: EvalSession | None = None

    async def models(self, _request):
        return web.json_response({"data": [{"id": "hermes-agent"}]})

    async def completion(self, request):
        if self.session is None:
            raise web.HTTPServiceUnavailable()
        body = await request.json()
        self.session.hermes_requests.append({**body, "body": body, "authorization": request.headers.get("Authorization")})
        return web.json_response({"choices": [{"message": {"content": self.session.hermes_reply}}]})

    async def document(self, request):
        document = self.session.url_documents.get(request.path) if self.session else None
        if document is None:
            raise web.HTTPNotFound()
        text, content_type = document
        return web.Response(text=text, content_type=content_type)

    @asynccontextmanager
    async def running(self):
        app = web.Application()
        app.add_routes([web.get("/v1/models", self.models), web.post("/v1/chat/completions", self.completion),
                        web.get("/{path:.*}", self.document)])
        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        try:
            await web.TCPSite(runner, "127.0.0.1", 0).start()
            self.base_url = f"http://127.0.0.1:{runner.addresses[0][1]}"
            yield self
        finally:
            await runner.cleanup()


def provider_settings(mode, provider):
    local_url = os.environ.get("MOSS_EVAL_LOCAL_URL", "http://127.0.0.1:18222/v1")
    local_model = os.environ.get("MOSS_EVAL_LOCAL_MODEL", "moss-chat-qwen35-4b")
    if mode == "offline":
        return "http://127.0.0.1:0/v1", "offline-trajectory", {}
    selected = {} if provider == "local" else {provider: profiles()[provider]}
    if selected and not selected[provider].public()["available"]:
        raise ValueError(f"The {provider} chat provider has no available credentials")
    if urlsplit(local_url).hostname not in {"127.0.0.1", "localhost", "::1"}:
        raise ValueError("MOSS_EVAL_LOCAL_URL must point to loopback")
    return local_url, local_model, selected


@asynccontextmanager
async def isolated_session(mock, mode, provider, settings):
    local_url, local_model, cloud_profiles = settings
    offline = mode == "offline"
    with TemporaryDirectory(prefix="moss-trajectory-") as temp:
        data_dir = Path(temp)
        with patch("core.profiles", return_value=cloud_profiles):
            moss = _EvalMoss(data_dir, local_url, local_model)
        moss.offline = offline
        moss.model_id = OFFLINE_ROUTING_PROFILE if offline else provider
        session = EvalSession(moss, data_dir, offline=offline, mock_base_url=mock.base_url)
        mock.session = session
        try:
            yield session
        finally:
            mock.session = None
            await moss.close()


@contextmanager
def restrict_network(provider_host=None):
    """Allow loopback and the selected live provider. Record intercepted attempts."""
    loop = asyncio.get_running_loop()
    getaddrinfo, connect, connect_ex = socket.getaddrinfo, socket.socket.connect, socket.socket.connect_ex
    create_connection = loop.create_connection
    approved_ips = set()
    blocked = []

    def _norm_host(host):
        if isinstance(host, (bytes, bytearray)):
            return host.decode("ascii", errors="ignore").strip().lower()
        return host.strip().lower() if isinstance(host, str) else host

    allowed_provider = _norm_host(provider_host)

    def require_allowed(host):
        norm = _norm_host(host)
        if norm in (None, "localhost", allowed_provider) or norm in approved_ips:
            return
        try:
            if ip_address(norm).is_loopback:
                return
        except (TypeError, ValueError):
            pass
        blocked.append(str(norm))
        raise OSError("Evaluation network destination is outside the fixture boundary")

    def resolve(host, *args, **kwargs):
        norm = _norm_host(host)
        require_allowed(norm)
        result = getaddrinfo(host, *args, **kwargs)
        if allowed_provider and norm == allowed_provider:
            approved_ips.update(_norm_host(item[4][0]) for item in result)
        elif norm == "localhost":
            for item in result:
                require_allowed(item[4][0])
        return result

    def guard_connect(original):
        def checked(sock, address):
            if isinstance(address, tuple):
                require_allowed(address[0])
            return original(sock, address)
        return checked

    async def checked_connection(protocol_factory, host=None, *args, **kwargs):
        require_allowed(host)
        return await create_connection(protocol_factory, host, *args, **kwargs)

    with (patch("socket.getaddrinfo", resolve), patch.object(socket.socket, "connect", guard_connect(connect)),
          patch.object(socket.socket, "connect_ex", guard_connect(connect_ex)),
          patch.object(loop, "create_connection", checked_connection)):
        yield blocked


def safe_report_value(value):
    """Sanitize nested transcript fields before writing the evaluation artifact."""
    if isinstance(value, str):
        return redact_secrets(value)
    if isinstance(value, (tuple, list)):
        return [safe_report_value(item) for item in value]
    if isinstance(value, dict):
        return {
            key: "[REDACTED]" if key.casefold() in {"api_key", "api_key_enc", "authorization", "cookie", "password", "token"}
            else safe_report_value(item)
            for key, item in value.items()
        }
    return value
