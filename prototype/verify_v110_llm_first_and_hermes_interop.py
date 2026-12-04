"""MOSS v11.0 release contracts for semantic routing, archive, and Hermes interop."""

from __future__ import annotations

import ast
import asyncio
from hashlib import sha256
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from aiohttp.test_utils import make_mocked_request
import yaml

from brain.registry import TOOL_BY_NAME
from brain.router import select_tools_for_turn
from emotion_tags import EMOTION_CATALOG, analyze_turn_emotion
from gate_static_audit import LEAF_NO_BRAIN_MODULES, MAX_ACTIVE_VERIFIERS
from hermes_interop import (
    AGENTSKILLS_FORMAT_VERSION,
    MEMORY_FILES,
    discover_external_agentskills,
    memory_mirror_status,
    parse_agentskills_markdown,
    render_agentskills_markdown,
    sync_memory_markdown_mirror,
    sync_skills_mirror,
)
from sag_embedding import embed_text_neural
from testkit import local_test_transport


ROOT = Path(__file__).resolve().parent
SECRET = "sk-synthetic-v110-secret-8e4dc11a"
EMOTIONS = (
    ("说悄悄话哈，隔壁小孩儿刚哄睡，可小点声。", "隔壁小孩儿刚哄睡", "core"),
    ("这阵子天天忍着，今天挨了顿骂，鼻子一酸就想哭。", "鼻子一酸就想哭", "warmth"),
    ("刚到家的话先喝口热水哈，我在这儿陪你慢慢说。", "陪你慢慢说", "warmth"),
    ("撑过最后这几天就到终点啦，别半道儿泄气！", "半道儿泄气", "warmth"),
    ("那家伙一本正经讲冷笑话，我笑得脸都僵了。", "笑得脸都僵了", "joy"),
    ("开心得在楼道里都哼起小曲儿了，今儿真痛快。", "在楼道里都哼起小曲儿", "joy"),
    ("咦，那瓶里的气泡为啥都贴着玻璃走？我有点好奇。", "气泡为啥都贴着玻璃走", "wonder"),
    ("我头一回看到极光铺满天，盯得眼都舍不得眨。", "盯得眼都舍不得眨", "wonder"),
    ("事故追悼那天，大伙儿沉着脸站了很久，谁也没吭声。", "大伙儿沉着脸站了很久", "gravity"),
    ("先别靠过去，那边电线都打火星子了，有危险！", "电线都打火星子了", "gravity"),
)
TOOLS = (
    ("我怕忘了拿干洗的衣服，过二十来分钟叫我一声。", "二十来分钟叫我一声", "create_timer"),
    ("劳驾看看日历，礼拜五晌午到下午都有啥约。", "礼拜五晌午到下午", "query_calendar"),
    ("这事写进便签本儿，晚些时候得把门卡还给小柯。", "把门卡还给小柯", "save_note"),
    ("翻翻以前记下的那些便签，有没有洗衣店姓段那位的电话。", "洗衣店姓段那位", "search_notes"),
    ("劳驾瞅瞅这台电脑的电池，还剩几成电。", "还剩几成电", "get_device_status"),
    ("卧室那盏落地灯麻烦给灭了，晃眼睛。", "落地灯麻烦给灭了", "ha_control_device"),
    ("往咱们的知识库里找找仓库消防巡检那份资料。", "仓库消防巡检那份资料", "search_knowledge"),
    ("那些存过的长期记忆里，有没有提到我搬家的月份。", "我搬家的月份", "search_user_memory"),
    ("查查现在合肥几度，外头出去一趟会不会冻手。", "出去一趟会不会冻手", "get_weather"),
    ("昨天那笔报销记得不，帮我把当时聊到的那段对话翻出来。", "昨天那笔报销记得不", "search_knowledge"),
)


def verify_architecture() -> None:
    for name, ceiling, lines in (
        ("brain/router.py", 14, None), ("emotion_tags.py", 6, 520), ("media_intent_parser.py", 18, 635),
    ):
        source = (ROOT / name).read_text(encoding="utf-8")
        tree = ast.parse(source)
        compiles = sum(
            isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
            and node.func.attr == "compile" and isinstance(node.func.value, ast.Name) and node.func.value.id == "re"
            for node in ast.walk(tree)
        )
        line_count = len(source.splitlines())
        assert compiles <= ceiling and (lines is None or line_count <= lines), (name, compiles, line_count)
        if name == "emotion_tags.py":
            assert "_LEXICAL_RULES" not in source
    assert "hermes_interop.py" in LEAF_NO_BRAIN_MODULES
    tree = ast.parse((ROOT / "hermes_interop.py").read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            assert all(item.name.partition(".")[0] != "brain" for item in node.names)
        elif isinstance(node, ast.ImportFrom):
            assert (node.module or "").partition(".")[0] != "brain"
    assert len(list(ROOT.glob("verify_*.py"))) <= MAX_ACTIVE_VERIFIERS
    archive = ROOT / "archive" / "legacy_verifiers"
    assert archive.is_dir() and len(list(archive.glob("verify_*.py"))) >= 180
    print("  [OK] AST ceilings, leaf imports, and verifier archival")


def _expect_invalid(call, *args, **kwargs) -> None:
    try:
        call(*args, **kwargs)
    except ValueError:
        return
    raise AssertionError(f"Expected {call.__name__} to reject an unsafe input")


def verify_memory_mirror(data_dir: Path) -> None:
    bundle = {name: f'# {name}\nKeep this text. Key {SECRET}\npassword: "hidden passphrase"\n' for name in MEMORY_FILES}
    result = sync_memory_markdown_mirror(data_dir, bundle)
    directory = data_dir / "hermes_interop" / "moss"
    assert Path(result["dir"]) == directory and result["updated_count"] >= len(MEMORY_FILES), result
    stamps = {}
    for info in result["files"]:
        path = directory / info["name"]
        data = path.read_bytes()
        assert b"Keep this text" in data and b"[REDACTED_KEY]" in data and SECRET.encode() not in data
        assert b"hidden passphrase" not in data
        assert info["sha256"] == sha256(data).hexdigest() and info["bytes"] == len(data) and info["updated"]
        stamps[path] = path.stat().st_mtime_ns
    assert sync_memory_markdown_mirror(data_dir, bundle)["updated_count"] == 0
    assert all(path.stat().st_mtime_ns == stamp for path, stamp in stamps.items())
    assert memory_mirror_status(data_dir)["redacted_preview_lengths"].keys() == bundle.keys()

    target = directory / "MEMORY.md"
    previous = target.read_bytes()
    bundle["MEMORY.md"] = "# Revised memory\n"
    with patch("hermes_interop.os.replace", side_effect=OSError("simulated interrupted replace")) as replace:
        try:
            sync_memory_markdown_mirror(data_dir, bundle)
        except OSError:
            pass
        else:
            raise AssertionError("Mirror replacement should have failed")
        replace.assert_called_once()
    assert target.read_bytes() == previous and not list(directory.glob(".mirror-*"))
    changed = sync_memory_markdown_mirror(data_dir, bundle)
    assert [entry["name"] for entry in changed["files"] if entry["updated"]] == [target.name]
    assert target.read_bytes() == bundle["MEMORY.md"].encode()

    for owner in ("../outside", r"..\outside", "C:outside", "CON"):
        _expect_invalid(sync_memory_markdown_mirror, data_dir, bundle, owner_code=owner)
    sync_memory_markdown_mirror(data_dir, bundle, owner_code="OP19")
    assert (directory.parent / "op19" / "MEMORY.md").is_file()
    assert not (data_dir / "outside").exists()
    try:
        (directory.parent / "linked").symlink_to(data_dir.parent, target_is_directory=True)
    except (OSError, NotImplementedError):
        pass  # Windows may require Developer Mode for symbolic links.
    else:
        _expect_invalid(sync_memory_markdown_mirror, data_dir, bundle, owner_code="linked")
    print("  [OK] redacted SHA-256 memory mirror, atomic replace, and owner path validation")


def verify_skill_mirror(data_dir: Path) -> None:
    skill = {
        "name": "工作日记录", "slug": "工作日记录", "description": "Record a shift: time and notes.",
        "category": "custom", "required_tools": ["save_note", "get_time"],
        "steps": [{"step": 1, "tool": "get_time", "args": {"zone": "Asia/Shanghai"}}],
        "prompt": "\n# Log a shift\n\n1. Record the date.\n\n---\nKeep body delimiters intact.\n",
        "id": 19,
    }
    markdown = render_agentskills_markdown(skill)
    header = yaml.safe_load(markdown.split("---\n", 2)[1])
    assert all(isinstance(value, str) for value in header["metadata"].values())
    assert parse_agentskills_markdown(markdown) == skill
    assert parse_agentskills_markdown(render_agentskills_markdown({"name": "sparse-skill"})) == {"name": "sparse-skill"}
    secure = {**skill, "prompt": f"Never retain {SECRET}", "steps": [{"password": "plain with spaces"}, (SECRET,)]}
    result = sync_skills_mirror(data_dir, [secure])
    directory = Path(result["dir"])
    path = directory / result["files"][0]["name"]
    data = path.read_text(encoding="utf-8")
    assert header["name"] == path.parent.name and result["skill_count"] == 1
    assert SECRET not in data and "plain with spaces" not in data and "[REDACTED" in data
    assert sync_skills_mirror(data_dir, [secure])["updated_count"] == 0
    for slug in ("../outside", r"..\outside", "a/b"):
        _expect_invalid(sync_skills_mirror, data_dir, [{**skill, "slug": slug}])
    reserved = {**skill, "name": "CON", "slug": "con"}
    reserved_path = Path(sync_skills_mirror(data_dir / "reserved", [reserved])["files"][0]["name"])
    assert reserved_path.parent.name != reserved["slug"]

    external_path = directory / "timekeeping" / "external-clock" / "SKILL.md"
    external_path.parent.mkdir(parents=True)
    external_path.write_text(
        "---\nname: external-clock\ndescription: >-\n  Read the current time.\n"
        "metadata:\n  openclaw:\n    emoji: '⏱'\n---\n\nRead the clock.\n", encoding="utf-8",
    )
    broken = directory / "invalid"
    broken.mkdir()
    (broken / "SKILL.md").write_text("---\ninvalid: [\n---\n", encoding="utf-8")
    external = next(s for s in discover_external_agentskills(directory) if s["name"] == "external-clock")
    assert external["description"] == "Read the current time." and external["prompt"].strip() == "Read the clock."
    assert external["metadata"]["openclaw"]["emoji"] == "⏱"
    colliding = directory / "collision" / "SKILL.md"
    colliding.parent.mkdir()
    colliding.write_text("---\nname: collision\ndescription: External file\n---\nExternal", encoding="utf-8")
    before = colliding.read_bytes()
    _expect_invalid(sync_skills_mirror, data_dir, [{"name": "collision", "prompt": "Replacement"}])
    assert colliding.read_bytes() == before
    assert sync_skills_mirror(data_dir, [])["removed_count"] == 1
    assert not path.exists() and external_path.is_file()
    print("  [OK] standard SKILL.md round-trip, external discovery, scoped cleanup, and traversal rejection")


async def verify_runtime(data_dir: Path) -> None:
    from core import Moss
    from serve import application

    moss = Moss(data_dir, "http://127.0.0.1:0/v1", "mock-local", prefer_cloud=False)
    try:
        app = application(moss, lambda: "standby", data_dir, 0, "verify-v110", asyncio.Event())
        app.freeze()

        async def request(method, path, *, code=None, cookie=None):
            headers = {"Host": "localhost:0", "Origin": "http://localhost:0"}
            if code:
                headers["Content-Type"] = "application/json"
            if cookie:
                headers["Cookie"] = f"moss_auth={cookie}"
            req = make_mocked_request(method, path, headers=headers, app=app, transport=local_test_transport())
            req._read_bytes = json.dumps({"code": code}).encode("utf-8") if code else b""
            return await app._handle(req)

        async def verify_auth(code):
            response = await request("POST", "/api/auth/verify", code=code)
            assert response.status == 200, response.text
            return response.cookies["moss_auth"].value

        owner = await verify_auth("MOSS")
        guest = await verify_auth("OP19")
        api = "/api/brain/hermes-interop"
        for verb, path in (("GET", api), ("POST", api + "/sync")):
            response = await request(verb, path, cookie=guest)
            assert response.status == 403, (verb, response.status, response.text)
        response = await request("GET", api, cookie=owner)
        assert response.status == 200 and not json.loads(response.text)["files"]
        assert not (data_dir / "hermes_interop").exists()

        moss.jobs.save_skill(name="Shift notes", prompt=f"Log the shift. Do not share {SECRET}")
        bundle = {name: f"# {name}\nCredential: {SECRET}\n" for name in MEMORY_FILES}
        with patch.object(moss.soul, "export_markdown_bundle", return_value=bundle) as export:
            response = await request("POST", api + "/sync", cookie=owner)
            export.assert_called_once_with(owner_code="MOSS")
        assert response.status == 200 and SECRET not in response.text, response.text
        result = json.loads(response.text)
        assert result["memory"]["updated_count"] >= len(MEMORY_FILES) and result["skills"]["skill_count"] >= 1
        response = await request("GET", api, cookie=owner)
        assert response.status == 200 and SECRET not in response.text and "Credential:" not in response.text
        status = json.loads(response.text)
        assert status["agentskills_format_version"] == AGENTSKILLS_FORMAT_VERSION
        assert status["skill_count"] == result["skills"]["skill_count"]
        assert set(status["redacted_preview_lengths"]) == set(MEMORY_FILES)
        assert all(SECRET not in p.read_text(encoding="utf-8") for p in data_dir.rglob("*.md"))

        snapshot = await moss.consolidator.run_consolidation_async(trigger="verify-v110")
        assert snapshot["generation_id"] > 0
        mirrored = (data_dir / "hermes_interop" / "moss" / "MEMORY.md").read_text(encoding="utf-8")
        assert mirrored == moss.soul.export_markdown_bundle()["MEMORY.md"], mirrored
        with patch("sleep_consolidator.sync_memory_markdown_mirror", side_effect=OSError("simulated failure")) as sync:
            later = await moss.consolidator.run_consolidation_async(trigger="verify-v110")
            sync.assert_called_once()
        assert later["generation_id"] > snapshot["generation_id"]
    finally:
        await moss.close()
    print("  [OK] HTTP CS/C authorization, redacted status, and best-effort consolidation")


def verify_held_out() -> None:
    assert {expected for _, _, expected in TOOLS} <= TOOL_BY_NAME.keys()
    assert {expected for _, _, expected in EMOTIONS} <= {entry["family"] for entry in EMOTION_CATALOG.values()}
    for relative in ("emotion_tags.py", "semantic_intent.py", "brain/router.py", "brain/tool_discovery.py"):
        source = (ROOT / relative).read_text(encoding="utf-8")
        assert not (leaks := [marker for text, marker, _ in EMOTIONS + TOOLS if marker in source or text in source]), (
            relative, leaks,
        )

    def selected(text):
        return {schema["name"] for schema in select_tools_for_turn("local", text, plain_prose=True)}

    probe = embed_text_neural("MOSS BGE runtime probe")
    if probe is None:
        with patch.dict(os.environ, {"MOSS_SAG_NEURAL_EMBED": "0"}):
            assert analyze_turn_emotion("我觉得很难过、很委屈。", "")["family"] == "warmth"
            assert "create_timer" in selected("设个二十分钟的倒计时")
            assert all(selected(text) <= TOOL_BY_NAME.keys() for text, _, _ in TOOLS)
        print("  [SKIP] 512d held-out scoring needs live ONNX. Verified local classifier and routing fallback.")
        return

    assert probe.shape == (512,), probe.shape
    for label, cases, classify in (
        ("emotion", EMOTIONS, lambda text: {analyze_turn_emotion(text, "")["family"]}),
        ("tool routing", TOOLS, selected),
    ):
        misses = [(text, expected, actual) for text, _, expected in cases if expected not in (actual := classify(text))]
        for text, expected, actual in misses:
            print(f"  [MISS] {label}: {text} expected {expected}, got {sorted(actual)}")
        hits = len(cases) - len(misses)
        print(f"  {label}: {hits}/{len(cases)}")
        assert hits / len(cases) >= 0.90, f"Held-out {label} accuracy must be at least 90%"


if __name__ == "__main__":
    verify_architecture()
    with TemporaryDirectory(prefix="moss-v110-") as temp:
        root = Path(temp).resolve()
        verify_memory_mirror(root / "unit")
        verify_skill_mirror(root / "unit")
        asyncio.run(verify_runtime(root / "runtime"))
    verify_held_out()
    print("V110_LLM_FIRST_AND_HERMES_INTEROP_OK")
