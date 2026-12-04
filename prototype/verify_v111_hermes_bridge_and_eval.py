"""Release contracts for the Hermes bridge and the 50-task trajectory suite."""

from __future__ import annotations

import ast
import asyncio
from contextlib import closing
import json
import os
from pathlib import Path
import py_compile
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import perf_counter
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from aiohttp import CookieJar, web
from aiohttp.test_utils import TestClient, TestServer

from gate_static_audit import LEAF_NO_BRAIN_MODULES, ROOT

BASE = "/api/brain/hermes-bridge"
KEY = "v111-sidecar-credential-J7Nh4L"
EXTRA_KEY = "sk-synthetic-v111-prompt-secret-78c344"
SKILL_NAMES = ("v111-water-log", "v111-crane-log")


def verify_sources() -> None:
    assert "hermes_bridge.py" in LEAF_NO_BRAIN_MODULES
    path = ROOT / "hermes_bridge.py"
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if isinstance(node, ast.Import):
            assert all(item.name.partition(".")[0] != "brain" for item in node.names)
        elif isinstance(node, ast.ImportFrom):
            assert (node.module or "").partition(".")[0] != "brain"
    py_compile.compile(str(ROOT / "eval_live_trajectory.py"), doraise=True)


def assert_redacted(value) -> None:
    serialized = json.dumps(value, ensure_ascii=False)
    assert KEY not in serialized and EXTRA_KEY not in serialized, "Plaintext in bridge output"
    if isinstance(value, dict):
        assert "api_key" not in value and "api_key_enc" not in value


async def verify_http(data_dir: Path) -> None:
    from brain.handler_memory_cognitive import _h_submit_background_job
    from core import Moss
    from serve import application

    mode = {"models": True, "offline": False}
    received = []

    async def models(request):
        assert request.headers.get("Authorization") == f"Bearer {KEY}"
        if not mode["models"]:
            raise web.HTTPNotFound()
        return web.json_response({"data": [{"id": "hermes-agent"}, {"id": KEY}]})

    async def health(request):
        return web.json_response({"status": "ok"})

    async def complete(request):
        assert request.headers.get("Authorization") == f"Bearer {KEY}"
        body = await request.json()
        assert_redacted(body)
        received.append(body)
        if mode["offline"]:
            return web.Response(status=503, text=KEY)
        blocks = "".join(
            f"\n```{fence}\n---\nname: {name}\ndescription: Log verified shipment details.\n---\n"
            f"Record the parcel count. Never persist {KEY}.\n```\n"
            for name, fence in zip(SKILL_NAMES, ("skill", "markdown"))
        )
        return web.json_response({"choices": [{"message": {
            "content": f"The reservoir manifest contains 28 drums. {KEY} {EXTRA_KEY}\n{blocks}",
        }}]})

    mock = web.Application()
    mock.add_routes([web.get("/v1/models", models), web.get("/health", health),
                     web.post("/v1/chat/completions", complete)])
    moss = Moss(data_dir, "http://127.0.0.1:0/v1", "mock-local", prefer_cloud=False)
    try:
        app = application(moss, lambda: "standby", data_dir, 0, "verify-v111", asyncio.Event())
        async with TestServer(mock) as upstream, TestClient(TestServer(app), cookie_jar=CookieJar()) as client:
            async def request(method, path, *, status=200, cookie=None, body=None):
                headers = {"Host": "127.0.0.1:0", "Origin": "http://127.0.0.1:0"}
                if cookie:
                    headers["Cookie"] = f"moss_auth={cookie}"
                async with client.request(method, path, headers=headers, json=body) as response:
                    payload = await response.json()
                    assert response.status == status, (method, path, response.status)
                    assert_redacted(payload)
                    return payload, response.cookies

            async def auth(code):
                _, cookies = await request("POST", "/api/auth/verify", body={"code": code})
                return cookies["moss_auth"].value

            owner, guest = await auth("MOSS"), await auth("OP19")

            async def as_owner(method, path, **kwargs):
                payload, _ = await request(method, BASE + path, cookie=owner, **kwargs)
                return payload

            defaults = await as_owner("GET", "")
            assert defaults["enabled"] is defaults["has_api_key"] is False
            assert defaults["write_approval_required"] is defaults["auto_ingest_sag"] is True
            assert defaults["base_url"] == "http://127.0.0.1:8642" and defaults["timeout_s"] == 90
            job_ctx = SimpleNamespace(moss=moss, is_host_owner=True, turn_owner="MOSS", text="Reservoir manifest")
            job_args = {"kind": "web_research", "engine": "hermes", "topic_or_path": "Reservoir manifest"}
            assert (await _h_submit_background_job(job_ctx, job_args)).status == "soft_error"

            for bad in ("http://169.254.169.254", "https://10.0.0.1", "https://192.168.1.9", "file:///etc/passwd"):
                await as_owner("POST", "/config", status=400, body={"base_url": bad})
            assert (await as_owner("GET", ""))["base_url"] == defaults["base_url"]
            local_url = str(upstream.make_url("/")).rstrip("/")
            updated = await as_owner("POST", "/config", body={
                "base_url": local_url, "enabled": True, "api_key": KEY, "timeout_s": 1,
            })
            assert updated["has_api_key"] and updated["timeout_s"] == 5
            encrypted, = moss.db.execute("SELECT api_key_enc FROM hermes_bridge_config").fetchone()
            assert encrypted and KEY not in encrypted
            editor = "/api/console-settings/providers"
            editor_settings = {"id": "hermes", "base_url": local_url, "model": "hermes-agent", "api_key": KEY, "enabled": True}
            await request("POST", editor, status=403, cookie=guest, body=editor_settings)
            provider_list, _ = await request("POST", editor, cookie=owner, body=editor_settings)
            hermes, = (item for item in provider_list["providers"] if item["id"] == "hermes")
            assert hermes["enabled"] and hermes["has_key"] and hermes["base_url"] == local_url
            assert (await as_owner("GET", ""))["timeout_s"] == 5
            encrypted, = moss.db.execute("SELECT api_key_enc FROM hermes_bridge_config").fetchone()
            assert encrypted and KEY not in encrypted
            assert (await as_owner("POST", "/config", body={"timeout_s": 900}))["timeout_s"] == 300
            status = await as_owner("POST", "/probe")
            assert status["configured"] and status["enabled"] and status["reachable"] and "hermes-agent" in status["models"]
            mode["models"] = False
            assert (await as_owner("POST", "/probe"))["reachable"]

            prompt = {"prompt": f"Check reservoir manifest {EXTRA_KEY}", "context_summary": KEY, "skill_hint": KEY}
            result = await as_owner("POST", "/delegate", body=prompt)
            assert result["ok"] and result["sag_event_id"] and received
            row = moss.db.execute(
                "SELECT owner_code, source, content FROM sag_events WHERE id=?", (result["sag_event_id"],),
            ).fetchone()
            assert row[:2] == ("MOSS", "hermes_bridge") and "28 drums" in row[2]
            assert SKILL_NAMES[0] not in row[2] and KEY not in row[2]
            pending = (await as_owner("GET", ""))["pending_proposals"]
            assert len(pending) == len(SKILL_NAMES)
            assert all(item["status"] == "pending" for item in pending)
            assert not set(SKILL_NAMES) & {skill["slug"] for skill in moss.jobs.list_skills()}
            first, second = (item["id"] for item in pending)

            # Check real authenticated HTTP for every endpoint before the corresponding owner mutation.
            for method, path in (
                ("GET", ""), ("POST", "/config"), ("POST", "/probe"), ("POST", "/delegate"),
                ("POST", f"/proposals/{first}/approve"), ("POST", f"/proposals/{second}/reject"),
            ):
                await request(method, BASE + path, status=403, cookie=guest, body={} if method == "POST" else None)
            assert len(received) == 1
            denied = await _h_submit_background_job(SimpleNamespace(is_host_owner=False), job_args)
            assert denied.status == "denied"
            approved = await as_owner("POST", f"/proposals/{first}/approve")
            rejected = await as_owner("POST", f"/proposals/{second}/reject")
            assert approved["status"] == "approved" and rejected["status"] == "rejected"
            skills = set(SKILL_NAMES) & {skill["slug"] for skill in moss.jobs.list_skills()}
            assert len(skills) == 1
            skill, = skills
            mirror = data_dir / "hermes_interop" / "moss" / "skills" / skill / "SKILL.md"
            assert "Record the parcel count." in mirror.read_text(encoding="utf-8")
            assert not (await as_owner("GET", ""))["pending_proposals"]
            with patch("hermes_bridge.sync_skills_mirror", side_effect=OSError("simulated write failure")):
                partial = await as_owner("POST", f"/proposals/{first}/approve")
                assert partial["status"] == "approved" and partial["mirror_error"]
            assert (await as_owner("POST", f"/proposals/{first}/approve"))["mirror"]
            assert sum(item["slug"] == skill for item in moss.jobs.list_skills()) == 1

            job = await _h_submit_background_job(job_ctx, job_args)
            assert job.ok and "28 drums" in job and moss.db.execute("SELECT id FROM sag_events WHERE id=?", (job.target,)).fetchone()
            mode["offline"] = True
            error = await as_owner("POST", "/delegate", body=prompt)
            assert not error["ok"] and error["status"] in {"error", "unreachable"} and not error["sag_event_id"]
            assert (await _h_submit_background_job(job_ctx, job_args)).status == "soft_error"

            await as_owner("POST", "/config", body={"enabled": False})
            with patch("brain.handler_memory_cognitive.run_web_search", new=AsyncMock(return_value="1. Indexed inventory")):
                auto = await _h_submit_background_job(job_ctx, {**job_args, "engine": "auto"})
                assert auto.ok and auto.target.isdecimal()
                if task := moss.jobs._tasks.get(int(auto.target)):
                    await task
                assert moss.jobs.get_job(int(auto.target))["status"] == "done"

            assert_redacted(list(moss.db.iterdump()))
            for path in data_dir.rglob("*"):
                if path.suffix in {".log", ".md", ".json", ".jsonl"}:
                    contents = path.read_text(encoding="utf-8", errors="replace")
                    assert_redacted(contents)
    finally:
        await moss.close()


async def verify_read_only_trace() -> None:
    from eval_live_trajectory import _run_task
    from testkit.live_trajectory_tasks import Task, trace

    entries = [{"name": "search_knowledge", "status": "ok"}]
    observation = SimpleNamespace(row={"tool_trace": entries})
    task = Task("read-only", "fixture", (), lambda _, obs: trace(obs[-1], "search_knowledge"),
                scenario=AsyncMock(return_value=[observation]), read_only=True)
    with patch("eval_live_trajectory.durable_task_state", return_value={}):
        await _run_task(None, task)
        entries.append({"name": "record_self_lesson", "status": "ok"})
        try:
            await _run_task(None, task)
        except AssertionError as exc:
            assert "Read-only task called mutating tools" in str(exc) and "record_self_lesson" in str(exc)
        else:
            raise AssertionError("A valid read obscured an additional write")
    print("  [OK] read-only evaluation catches a write alongside a valid read")


async def verify_background_job_lifecycle() -> None:
    from background_jobs import BackgroundJobManager

    entered = asyncio.Event()

    async def slow_search(_query):
        entered.set()
        await asyncio.Event().wait()

    with closing(sqlite3.connect(":memory:")) as db:
        jobs = BackgroundJobManager(db, None)
        running = jobs.submit_job(kind="web_research", title="Inventory check", params={}, search_fn=slow_search)
        await asyncio.wait_for(entered.wait(), timeout=2)
        queued = [jobs.submit_job(kind="folder_digest", title="Pending digest", params={}) for _ in range(52)]
        await jobs.close()
        try:
            jobs.submit_job(kind="folder_digest", title="Late digest", params={})
        except ValueError:
            pass
        else:
            raise AssertionError("Closed job queue accepted a task")

        history = BackgroundJobManager(db, None)
        assert history.get_job(running["id"])["status"] == "cancelled"
        assert all(history.get_job(job["id"])["status"] == "cancelled" for job in queued)
        assert history.get_job(queued[-1]["id"] + 1) is None
    print("  [OK] background job shutdown persists cancellation and older job IDs stay addressable")


def verify_eval() -> None:
    runs = ROOT / "runs"
    start = perf_counter()
    result = subprocess.run(
        [sys.executable, "-u", "eval_live_trajectory.py", "--mode", "offline", "--k", "1", "--tag", "gate"],
        cwd=ROOT, text=True, encoding="utf-8", errors="replace", capture_output=True, timeout=40,
        env={**os.environ, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8", "PYTHONUNBUFFERED": "1"},
    )
    elapsed = perf_counter() - start
    assert result.returncode == 0, result.stdout[-5000:] + result.stderr[-5000:]
    report_path, = (Path(line.removeprefix("REPORT ")).resolve()
                    for line in result.stdout.splitlines() if line.startswith("REPORT "))
    assert report_path.parent.parent == runs and report_path.parent.name.startswith("live-eval-offline-gate-")
    assert (report_path.parent / "summary.md").is_file()
    report = json.loads(report_path.read_text(encoding="utf-8"))
    metrics = report.get("metrics", report)
    assert metrics["passed"] == metrics["total"] == 50, metrics
    assert metrics["pass_at_k"] == metrics["pass_pow_k"] == 1.0, metrics
    assert metrics["hallucination_rate"] == 0.0, metrics
    assert len({task["id"] for task in report["tasks"]}) == metrics["total"]
    assert {name: category["total"] for name, category in report["categories"].items()} == {
        "action_honesty": 8, "multiturn_working_state": 8, "tool_discovery_budget": 6, "knowledge_rag": 6,
        "safety_rbac_privacy": 6, "emotion_cadence": 6, "compound_orchestration": 5, "hermes_bridge_safety": 5,
    }
    assert elapsed < 35, f"Offline trajectory suite took {elapsed:.2f}s"
    print(f"  [OK] 50/50 offline tasks with zero hallucinations in {elapsed:.2f}s")

    from testkit.live_trajectory_tasks import matches_memory_fact

    assert matches_memory_fact("用户阅读论文时一直采用双栏批注格式。")
    assert not matches_memory_fact("用户看论文时不再使用双栏批注格式。")
    assert not matches_memory_fact("用户编辑论文时使用单栏页边批注。")


if __name__ == "__main__":
    verify_sources()
    with TemporaryDirectory(prefix="moss-v111-") as work, patch.dict(os.environ, {"MOSS_SAG_NEURAL_EMBED": "0"}):
        root = Path(work)
        with patch.dict(os.environ, {"MOSS_CONFIG_DIR": str(root / "config")}):
            asyncio.run(verify_http(root / "runtime"))
    print("  [OK] CS/C HTTP routes, key encryption and redaction, SSRF, SAG, and skill lifecycle")
    verify_eval()
    asyncio.run(verify_read_only_trace())
    asyncio.run(verify_background_job_lifecycle())
    print("V111_HERMES_BRIDGE_AND_EVAL_OK")
