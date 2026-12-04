"""Verify run retention, the CPU-only ONNX probe, and its live HTTP authorization."""

from __future__ import annotations

import ast
import asyncio
import json
import os
import stat
import sys
from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import Mock, patch

from aiohttp import DummyCookieJar
from aiohttp.test_utils import TestClient, TestServer

from cognitive_utils import redact_secrets
from cpu_tts_benchmark import benchmark_cpu_onnx_tts
from gate_static_audit import FILE_LINE_LIMITS, LEAF_NO_BRAIN_MODULES, MAX_ACTIVE_VERIFIERS, ROOT
from runs_retention import prune_runs_dir


PROVIDER = "CPUExecutionProvider"
ROUTE = "/api/voice/vram-routing"
SECRET = "sk-v117-5Be01s4JM9cY3GP"


def verify_retention(root: Path) -> None:
    runs = root / SECRET / "runs"
    runs.mkdir(parents=True)
    sizes = {"pin-baseline": 11, "oldest": 23, "stale": 5, "latest": 41}
    for index, (name, size) in enumerate(sizes.items()):
        run = runs / name
        (run / "logs").mkdir(parents=True)
        (run / "logs" / "output.txt").write_bytes(b"x" * size)
        timestamp = 1_700_000_000 + 10 * index
        os.utime(run, (timestamp, timestamp))

    standalone = runs / "readme.txt"
    standalone.write_bytes(b"standalone")
    target = root / "outside-runs"
    target.mkdir()
    (target / "output.txt").write_bytes(b"external")
    link = runs / "linked-run"
    link_scope = nullcontext()
    try:
        link.symlink_to(target, target_is_directory=True)
    except OSError as exc:
        if getattr(exc, "winerror", None) != 1314 and not isinstance(exc, PermissionError):
            raise
        link.mkdir()
        original_lstat = Path.lstat

        def lstat(path: Path) -> os.stat_result:
            metadata = original_lstat(path)
            if path == link:
                return os.stat_result((stat.S_IFLNK, *metadata[1:]))
            return metadata

        link_scope = patch.object(Path, "lstat", lstat)
        print("  [INFO] Symlink creation denied by the host, exercising exclusion with a simulated link")

    with link_scope:
        dry = prune_runs_dir(runs, keep=1, dry_run=True, protected_prefixes=("pin-",))
        assert all((runs / name).is_dir() for name in sizes), dry
        actual = prune_runs_dir(runs, keep=1, protected_prefixes=("pin-",))
        names = {path.name for path in runs.iterdir()}
        assert names == {"latest", "pin-baseline", standalone.name, link.name}, names
        assert standalone.read_bytes() == b"standalone"
        assert link.is_symlink() and (target / "output.txt").read_bytes() == b"external"

    for dry_run, result in ((True, dry), (False, actual)):
        assert result["ok"] is True and result["dry_run"] is dry_run, result
        assert result["runs_dir"] == redact_secrets(str(runs)), result
        assert SECRET not in result["runs_dir"], result
        assert result["keep"] == 1 and result["kept"] == 2 and result["deleted"] == 2, result
        assert set(result["deleted_names"]) == {"oldest", "stale"}, result
        assert result["freed_bytes"] == sizes["oldest"] + sizes["stale"], result
        assert result["remaining_bytes"] == sizes["latest"] + sizes["pin-baseline"], result

    try:
        prune_runs_dir(runs, keep=-1)
    except ValueError:
        pass
    else:
        raise AssertionError("Negative run retention was accepted")
    print("  [OK] Dry-run and real retention, protected runs, file and link exclusion, byte counts")


def cpu_fixture(root: Path) -> tuple[Path, Mock]:
    model_dir = root / SECRET / "zipvoice-onnx"
    model_dir.mkdir(parents=True)
    names = ("encoder.int8.onnx", "decoder.int8.onnx", "vocos_24khz.onnx", "tokens.txt", "lexicon.txt")
    for name in names:
        (model_dir / name).write_bytes(b"x")
    (model_dir / names[-1]).write_bytes(b"x" * (1024**2 - len(names) + 1))

    def load(path: str, *, providers: list[str]):
        assert providers == [PROVIDER], providers
        assert Path(path).parent == model_dir and Path(path).is_file(), path
        return SimpleNamespace(
            get_providers=lambda: providers,
            get_inputs=lambda: [SimpleNamespace(name="text")],
            get_outputs=lambda: [SimpleNamespace(name="audio")],
        )

    return model_dir, Mock(side_effect=load)


def verify_benchmark(root: Path, model_dir: Path, load: Mock) -> None:
    empty_dir = root / "empty"
    empty_dir.mkdir()
    with patch.dict(sys.modules, {"onnxruntime": None}):
        empty = benchmark_cpu_onnx_tts(search_roots=[empty_dir])
    assert empty["ok"] is True and empty["onnxruntime_available"] is False, empty
    assert empty["provider_policy"] == PROVIDER and empty["gpu_vram_mib"] == 0, empty
    assert empty["ready_count"] == 0 and empty["candidates"] == [], empty

    with patch.dict(sys.modules, {"onnxruntime": SimpleNamespace(InferenceSession=load)}):
        metadata = benchmark_cpu_onnx_tts(search_roots=[model_dir], load_sessions=False)
        load.assert_not_called()
        result = benchmark_cpu_onnx_tts(search_roots=[model_dir], max_graphs_per_candidate=1)

    assert metadata["candidates"][0]["total_mb"] == 1.0, metadata
    assert result["ok"] is True and result["onnxruntime_available"] is True, result
    assert result["provider_policy"] == PROVIDER and result["gpu_vram_mib"] == 0, result
    assert result["ready_count"] == 1, result
    load.assert_called_once()
    candidate, = result["candidates"]
    assert candidate["backend"] == "zipvoice" and candidate["ready"], candidate
    assert candidate["total_mb"] == 1.0, candidate
    assert candidate["model_dir"] == redact_secrets(str(model_dir)), candidate
    graph, = candidate["graphs"]
    assert graph["ok"] and graph["load_ms"] >= 0 and graph["providers"] == [PROVIDER], graph
    assert graph["inputs"] == ["text"] and graph["outputs"] == ["audio"], graph
    assert graph["path"] == redact_secrets(str(load.call_args.args[0])), graph
    assert SECRET not in json.dumps(result), result
    load.reset_mock()
    print("  [OK] Empty discovery, graph cap, CPU-only session, tensor names, size, path redaction")


async def verify_http(root: Path, load: Mock) -> None:
    from core import Moss
    from serve import application

    data_dir = root / "runtime"
    with patch("core.profiles", return_value={}):
        moss = Moss(data_dir, "http://127.0.0.1:0/v1", "v117-model-fixture", prefer_cloud=False)
    try:
        app = application(moss, lambda: "standby", data_dir, 0, "verify-v117", asyncio.Event())
        async with TestClient(TestServer(app), cookie_jar=DummyCookieJar()) as client:
            headers = {"Host": "127.0.0.1:0", "Origin": "http://127.0.0.1:0"}

            async def login(code: str, role: str) -> str:
                async with client.post("/api/auth/verify", headers=headers, json={"code": code}) as response:
                    payload = await response.json()
                    assert response.status == 200 and payload["role"] == role, payload
                    return response.cookies["moss_auth"].value

            async def request(path: str, cookie: str, status: int) -> dict:
                async with client.get(path, headers={**headers, "Cookie": f"moss_auth={cookie}"}) as response:
                    payload = await response.json()
                    assert response.status == status, (response.status, payload)
                    assert response.headers.get("Cache-Control") == "no-store"
                    return payload

            owner = await login(moss.DEFAULT_OWNER, "CS")
            guest = await login("OP19", "C")
            baseline = await request(ROUTE, owner, 200)
            assert baseline["ok"] and "cpu_onnx_probe" not in baseline, baseline
            denied = await request(f"{ROUTE}?probe=1", guest, 403)
            assert denied["required_role"] == "CS" and "cpu_onnx_probe" not in denied, denied
            load.assert_not_called()
            allowed = await request(f"{ROUTE}?probe=1", owner, 200)
            probe = allowed["cpu_onnx_probe"]
            assert allowed["ok"] and probe["ok"] and probe["gpu_vram_mib"] == 0, allowed
            assert probe["ready_count"] == 1 and load.call_count == 2, probe
    finally:
        await moss.close()
    print("  [OK] Live HTTP returns owner probe 200 and visitor probe 403")


def verify_architecture() -> None:
    for module, implementation_limit, audit_limit in (
        ("runs_retention.py", 160, 180),
        ("cpu_tts_benchmark.py", 180, 200),
    ):
        assert module in LEAF_NO_BRAIN_MODULES, module
        assert 0 < FILE_LINE_LIMITS[module] <= audit_limit, module
        source = (ROOT / module).read_text(encoding="utf-8")
        assert len(source.splitlines()) <= implementation_limit, module
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, ast.Import):
                assert all(alias.name.partition(".")[0] != "brain" for alias in node.names), module
            elif isinstance(node, ast.ImportFrom):
                assert (node.module or "").partition(".")[0] != "brain", module

    assert len(list(ROOT.glob("verify_*.py"))) <= MAX_ACTIVE_VERIFIERS
    gate = ast.parse((ROOT / "release_gate.py").read_text(encoding="utf-8"))
    stage, = (node for node in gate.body if isinstance(node, ast.FunctionDef) and node.name == "run_stage_unit")
    suite = Path(__file__).stem.removeprefix("verify_")
    assert any(isinstance(node, ast.Constant) and node.value in (suite, Path(__file__).name) for node in ast.walk(stage))
    print("  [OK] Leaf registrations, line limits, import boundaries, verification count, Stage 2 wiring")


def main() -> None:
    verify_architecture()
    with TemporaryDirectory(prefix="moss-v117-") as work:
        root = Path(work).resolve()
        verify_retention(root)
        model_dir, load = cpu_fixture(root)
        verify_benchmark(root, model_dir, load)
        with (
            patch.dict(os.environ, {
                "MOSS_CONFIG_DIR": str(root / "config"), "MOSS_DATA_DIR": str(root / "runtime"),
                "MOSS_CPU_TTS_DIR": str(model_dir), "MOSS_SAG_NEURAL_EMBED": "0", "MOSS_SAG_RERANKER_DIR": "",
                "MOSS_SPEECH_PREPARE": "0", "MOSS_WINDOWS_REMINDERS": "0",
            }),
            patch("cpu_tts_router.DEFAULT_ROOTS", ()),
            patch.dict(sys.modules, {"onnxruntime": SimpleNamespace(InferenceSession=load)}),
        ):
            asyncio.run(verify_http(root, load))
    print("V117_LIVE_EVAL_AND_RETENTION_OK")


if __name__ == "__main__":
    main()
