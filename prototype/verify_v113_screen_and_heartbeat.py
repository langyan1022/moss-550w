"""Offline release contracts for owner-only screen context and heartbeat rules."""

from __future__ import annotations

import ast
import asyncio
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

from aiohttp import CookieJar
from aiohttp.test_utils import TestClient, TestServer

from gate_static_audit import LEAF_NO_BRAIN_MODULES, ROOT


SCREEN_PATH = "/api/brain/screen-companion"
HEARTBEAT_PATH = "/api/brain/heartbeat"
SCREEN_HEADING = "[当前活动窗口上下文]"
DYNAMIC_HEADING = "【本轮动态上下文】"
SCREEN_TITLE = "Frostline instrument console"
SECRET = "sk-v113-L8nNhT4yg9WcKa"
KEYFRAME_SECRET = "sk-v113-S5qXmFa7rLtH2z"
RAW_IMAGE = "data:image/png;base64,unbounded-private-capture"
OWNER = "MOSS"
GUEST = "OP19"


def verify_leaf_boundary() -> None:
    for module in ("screen_companion.py", "heartbeat_rules.py", "window_read_results.py"):
        assert module in LEAF_NO_BRAIN_MODULES, module
        imports = []
        for node in ast.walk(ast.parse((ROOT / module).read_text(encoding="utf-8"))):
            if isinstance(node, ast.Import):
                imports.extend(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                imports.append(node.module or "")
        assert all(name.partition(".")[0] != "brain" for name in imports), (module, imports)
    for module, limit in (("brain/engine.py", 780), ("brain_cognition_routes.py", 500),
                          ("serve.py", 850), ("release_gate.py", 999)):
        assert len((ROOT / module).read_text(encoding="utf-8").splitlines()) <= limit, module
    gate = ast.parse((ROOT / "release_gate.py").read_text(encoding="utf-8"))
    stage, = (node for node in gate.body if isinstance(node, ast.FunctionDef) and node.name == "run_stage_unit")
    suite = Path(__file__).stem.removeprefix("verify_")
    assert any(isinstance(node, ast.Constant) and node.value in (suite, Path(__file__).name) for node in ast.walk(stage))


def screen_window(**overrides) -> dict:
    return {
        "ok": True, "hwnd": 417, "process": "prism-editor.exe", "title": f"{SCREEN_TITLE} {SECRET}",
        "elements": [
            {"control_type": "Text", "name": f"Spectrometer calibration completed with warnings. {SECRET}"},
            {"control_type": "Button", "name": f"Open calibration log {SECRET}", "interactive": True},
        ],
        "visible_text": [
            f"Control cabinet latch inspection recorded. {SECRET}",
            "The alignment fixture is ready for the next inspector. " * 3,
        ],
        "error_lines": [f"E731 reference mirror is misaligned. {SECRET}"],
        **overrides,
    }


def verify_screen_capture() -> None:
    from screen_companion import capture_screen_context

    inspect = Mock(return_value=screen_window())
    keyframe = Mock(return_value={
        "width": 1280, "height": 720, "ocr_text": f"Pending instrument check {KEYFRAME_SECRET}",
        "image_data": RAW_IMAGE,
    })
    assert capture_screen_context(enabled=False, include_keyframe=True, uia_fn=inspect, keyframe_fn=keyframe) == {
        "enabled": False, "captured": False, "skipped": "disabled", "context_block": "",
    }
    inspect.assert_not_called()
    keyframe.assert_not_called()

    for window, blocked_apps in (
        (screen_window(process="1Password.exe"), ()),
        (screen_window(title="Microsoft Edge — InPrivate"), ()),
        (screen_window(title="Edit project/.env.local"), ()),
        (screen_window(title="Night-shift roster"), ("NIGHT-SHIFT",)),
    ):
        result = capture_screen_context(enabled=True, include_keyframe=True, uia_fn=lambda: window,
                                        keyframe_fn=keyframe, blocked_apps=blocked_apps)
        assert result == {"enabled": True, "captured": False, "skipped": "sensitive_window",
                          "context_block": ""}, result
    keyframe.assert_not_called()
    desktop_root = capture_screen_context(enabled=True, include_keyframe=True, keyframe_fn=keyframe,
                                          uia_fn=lambda: screen_window(fallback_root=True))
    assert not desktop_root["captured"] and not desktop_root["context_block"]
    keyframe.assert_not_called()

    result = capture_screen_context(enabled=True, include_keyframe=True, uia_fn=inspect, keyframe_fn=keyframe)
    context = result["context_block"]
    assert result["captured"] and context.startswith(SCREEN_HEADING) and len(context) <= 680
    assert all(item in context for item in ("prism-editor.exe", SCREEN_TITLE, "E731", "Open calibration log"))
    assert SECRET not in json.dumps(result) and "REDACTED" in context
    keyframe.assert_not_called()
    short = capture_screen_context(enabled=True, max_chars=200, uia_fn=inspect)["context_block"]
    assert 0 < len(short) <= 200 and SECRET not in short

    sparse = Mock(return_value=screen_window(visible_text=[], error_lines=[], elements=[]))
    capture_screen_context(enabled=True, uia_fn=sparse, keyframe_fn=keyframe)
    keyframe.assert_not_called()
    fallback = capture_screen_context(enabled=True, include_keyframe=True, uia_fn=sparse, keyframe_fn=keyframe)
    keyframe.assert_called_once()
    metadata = fallback["keyframe"]
    assert metadata["width"] == 1280 and "Pending instrument check" in metadata["ocr_text"]
    assert KEYFRAME_SECRET not in json.dumps(fallback) and RAW_IMAGE not in json.dumps(fallback)
    keyframe.reset_mock()
    recommended = Mock(return_value=screen_window(visual_fallback_recommended=True))
    capture_screen_context(enabled=True, include_keyframe=True, uia_fn=recommended, keyframe_fn=keyframe)
    keyframe.assert_called_once()
    print("  [OK] zero disabled capture calls, sensitive-window guard, bounded redaction and conditional keyframes")


def verify_screen_config_migration() -> None:
    from contextlib import closing
    import sqlite3
    import threading

    from screen_companion import get_screen_companion_config

    with closing(sqlite3.connect(":memory:")) as db:
        db.execute("""CREATE TABLE screen_companion_config (
            id INTEGER PRIMARY KEY, enabled INTEGER, include_keyframe INTEGER, max_chars INTEGER, blocked_apps TEXT
        )""")
        db.execute("INSERT INTO screen_companion_config VALUES (1, 1, 0, 450, ?)", ('["Payroll workbook"]',))
        db.commit()
        lock = threading.RLock()
        for _ in range(2):
            assert get_screen_companion_config(db, lock) == {
                "enabled": True, "include_keyframe": False, "max_chars": 450,
                "blocked_apps": ["Payroll workbook"], "allow_remote_capture": False,
            }
    print("  [OK] older enabled screen configuration migrates with remote capture disabled")


async def provider_messages(
    moss, text: str, *, owner: str = OWNER, trusted_loopback=True, failover=False,
) -> list[dict]:
    from openai import APITimeoutError
    from brain.engine import answer
    from memory_store import now
    from testkit.live_trajectory_runtime import ModelScript

    row = {"id": uuid4().hex, "chat_id": await moss.new_chat(owner_code=owner), "owner_code": owner,
           "user": text, "source": "holo", "status": "thinking", "created_at": now(),
           "reply": None, "receipt": None, "error": None, "model_id": moss.model_id}
    row["_screen_trusted_loopback"] = trusted_loopback
    with moss._db_lock, moss.db:
        moss._insert_turn(row)
    model = ModelScript(["盐晶在溶液蒸发后逐渐析出。"])
    model.chat.completions.create = AsyncMock(wraps=model.chat.completions.create)
    primary, cascade = model, []
    sent_before_failover = []
    if failover:
        async def unavailable(**kwargs):
            sent_before_failover.append(kwargs["messages"][0]["content"])
            raise APITimeoutError(request=None)

        primary = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=unavailable)))
        cascade = [("aliyun", "secondary-test-provider", model)]
    with (patch.object(moss, "model_client", return_value=primary),
          patch.object(moss, "failover_candidates", return_value=[]),
          patch.object(moss, "cascade_candidates", return_value=cascade)):
        reply = await answer(moss, row, SimpleNamespace(cancelled=False), history=[], instructions="", allowed_tools=set())
    moss._update(moss._get(row["id"]), reply=str(reply), status="replied", replied_at=now())
    if failover:
        assert sent_before_failover and all(SCREEN_HEADING in body for body in sent_before_failover)
    create = model.chat.completions.create
    create.assert_awaited_once()
    return create.await_args.kwargs["messages"]


async def verify_brain_prompt(moss) -> None:
    from brain.prompts import build_system_prompt
    from memory_store import ignore_personal_memory
    from screen_companion import get_screen_companion_config, update_screen_companion_config

    topic = "解释盐晶为什么随着蒸发析出。"
    private_topic = "无需参考之前的记忆，解释盐晶为什么随着蒸发析出。"
    assert ignore_personal_memory(private_topic)
    db, lock = moss.db, moss._db_lock
    assert get_screen_companion_config(db, lock)["enabled"] is False

    with patch("desktop_uia.inspect_foreground_window", return_value=screen_window()) as inspect:
        disabled = (await provider_messages(moss, topic))[0]["content"]
        inspect.assert_not_called()
        update_screen_companion_config(db, lock, {"enabled": True})
        remote = (await provider_messages(moss, topic, trusted_loopback=False))[0]["content"]
        assert SCREEN_HEADING not in remote
        inspect.assert_not_called()
        enabled = (await provider_messages(moss, topic))[0]["content"]
        inspect.assert_called_once()
        assert enabled.startswith(build_system_prompt(model_id=moss.model_id, static_prefix_only=True))
        before = disabled.partition(DYNAMIC_HEADING)
        after = enabled.partition(DYNAMIC_HEADING)
        assert before[1] == after[1] == DYNAMIC_HEADING
        assert before[0].encode("utf-8") == after[0].encode("utf-8")
        assert SCREEN_HEADING not in disabled and SCREEN_HEADING in after[2]
        assert SCREEN_TITLE in after[2] and SECRET not in enabled

        for text, owner in ((topic, GUEST), (private_topic, OWNER)):
            messages = await provider_messages(moss, text, owner=owner)
            serialized = json.dumps(messages, ensure_ascii=False)
            assert all(item not in serialized for item in (SCREEN_HEADING, SCREEN_TITLE, SECRET)), owner
        inspect.assert_called_once()
        update_screen_companion_config(db, lock, {"allow_remote_capture": True})
        allowed_remote = (await provider_messages(moss, topic, trusted_loopback=False))[0]["content"]
        assert SCREEN_HEADING in allowed_remote and inspect.call_count == 2
        backup_prompt = (await provider_messages(moss, topic, failover=True))[0]["content"]
        assert SCREEN_HEADING not in backup_prompt and SCREEN_TITLE not in backup_prompt and inspect.call_count == 3
    update_screen_companion_config(db, lock, {"enabled": False, "allow_remote_capture": False})
    print("  [OK] owner-only screen context, loopback restriction, explicit remote opt-in and static prefix parity")


def verify_heartbeat_migration() -> None:
    from contextlib import closing
    import sqlite3

    from heartbeat_rules import init_schema

    with closing(sqlite3.connect(":memory:")) as db:
        db.execute("CREATE TABLE heartbeat_rules (last_run_at TEXT, last_checked_at TEXT)")
        db.execute("INSERT INTO heartbeat_rules VALUES ('delivery', 'checked')")
        db.execute("INSERT INTO heartbeat_rules VALUES ('prior', NULL)")
        db.commit()
        for _ in range(2):
            init_schema(db)
            assert db.execute("SELECT last_evaluated_at, last_delivered_at FROM heartbeat_rules").fetchall() == [
                ("checked", "delivery"), ("prior", "prior"),
            ]
    print("  [OK] old heartbeat timestamps migrate once and retain their history")


def verify_heartbeat(moss, root: Path, data_dir: Path) -> None:
    from heartbeat_rules import (
        delete_heartbeat_rule, deliver_scheduled_heartbeat, evaluate_heartbeat_rule, list_heartbeat_rules, run_heartbeat_rule,
        save_heartbeat_rule, sync_heartbeat_mirror,
    )
    from sag_sources import add_knowledge_folder

    db = moss.db
    lock = moss._db_lock
    managed = {"db_lock": lock, "data_dir": data_dir}
    at = datetime.now().astimezone().replace(hour=12, minute=0, second=0, microsecond=0)
    start = int((at + timedelta(minutes=10)).timestamp())
    events = ("Basalt handoff", "Rinse optics", "Glacier log")
    foreign = ("Guest alarm", "Guest worksheet")
    guest_chat = moss.active_chat_for(GUEST)
    with lock, db:
        db.execute("INSERT INTO calendar_events VALUES (?,?,?,?,?)",
                   ("v113-calendar", f"{events[0]} {SECRET}", start, start + 1200, "day shift"))
        db.executemany("INSERT INTO assistant_timers (label,due_at,chat_id) VALUES (?,?,?)",
                       [(events[1], start, moss.chat_id), (foreign[0], start, guest_chat)])
    sag_samples = [
        moss.sag.upsert_event(title=events[2], content="Bamboo marker replaced at marker station."),
        moss.sag.upsert_event(title=foreign[1], content="Tally personal parcels.", owner_code=GUEST),
    ]
    recent = (at - timedelta(minutes=20)).astimezone(timezone.utc).isoformat()
    with lock, db:
        db.executemany("UPDATE sag_events SET created_at=?, updated_at=?, valid_from=? WHERE id=?",
                       [(recent, recent, recent, sample["id"]) for sample in sag_samples])
    patch_rule = {
        "slug": "field-dawn", "name": f"Field station briefing {SECRET}", "enabled": True,
        "kind": "morning_briefing", "schedule_expr": "daily:08:30", "cooldown_minutes": 2,
        "payload": {"topic": f"Calibration note {SECRET}"},
    }
    briefing = save_heartbeat_rule(db, OWNER, patch_rule, **managed)
    rule_id = briefing["id"]
    assert briefing["cooldown_minutes"] == 5 and briefing["quiet_respect"] is True
    assert not list_heartbeat_rules(db, GUEST, db_lock=lock)
    assert not delete_heartbeat_rule(db, GUEST, rule_id, **managed)

    mirror = data_dir / "hermes_interop" / "moss" / "HEARTBEAT.md"
    original = mirror.read_bytes()
    markdown = original.decode("utf-8")
    assert any(line.startswith("- [") and "Field station briefing" in line and "daily:08:30" in line
               for line in markdown.splitlines()), markdown
    assert SECRET not in markdown and "REDACTED" in markdown and "Calibration note" in markdown
    mtime = mirror.stat().st_mtime_ns
    unchanged = sync_heartbeat_mirror(db, data_dir, OWNER, db_lock=lock)
    assert unchanged["updated_count"] == 0 and mirror.stat().st_mtime_ns == mtime
    assert unchanged["files"][0]["sha256"] == sha256(original).hexdigest()
    mirror_files = set(mirror.parent.iterdir())
    with patch("hermes_interop.os.replace", side_effect=OSError("simulated atomic replace failure")) as replace:
        try:
            save_heartbeat_rule(db, OWNER, {"id": rule_id, "name": "Interrupted revision"}, **managed)
        except OSError:
            pass
        else:
            raise AssertionError("Heartbeat update reported success after atomic replace failed")
        replace.assert_called_once()
    assert mirror.read_bytes() == original and set(mirror.parent.iterdir()) == mirror_files
    assert list_heartbeat_rules(db, OWNER, db_lock=lock)[0]["name"] == briefing["name"]
    edited = save_heartbeat_rule(db, OWNER, {"id": rule_id, "name": "Station handoff briefing"}, **managed)
    assert edited["id"] == rule_id and b"Station handoff briefing" in mirror.read_bytes()

    overnight = {"auto_quiet_night": True, "quiet_hours_start": 22, "quiet_hours_end": 7}
    quiet_at = at.replace(hour=2, minute=0)
    for expected, rule, config, when in (
        ("dnd", briefing, {"dnd": True}, at),
        ("muted", briefing, {"muted_kinds": ["heartbeat_morning_briefing"]}, at),
        ("quiet_hours", briefing, overnight, quiet_at),
        ("cooldown", {**briefing, "last_run_at": (at - timedelta(minutes=2)).isoformat()}, {}, at),
    ):
        skipped = evaluate_heartbeat_rule(rule, db=db, pulse_config=config, now_dt=when)
        assert skipped["ok"] and not skipped["triggered"] and skipped["skipped"] == expected, skipped

    ran = run_heartbeat_rule(db, OWNER, rule_id, db_lock=lock, sag=moss.sag, now_dt=at, force=True,
                             pulse_config={"dnd": True}, readiness={"status": "nominal", "ready_count": 7, "total_count": 7})
    assert ran["ok"] and ran["triggered"], ran
    spoken = ran["payload"]["text"]
    serialized = json.dumps(ran["payload"], ensure_ascii=False)
    assert 0 < len(spoken) <= 185 and all(item in spoken for item in events), ran
    assert all(item not in serialized for item in (*foreign, SECRET)), ran
    assert ran["payload"]["readiness"] == {"status": "nominal", "ready_count": 7, "total_count": 7}, ran
    updated = list_heartbeat_rules(db, OWNER, db_lock=lock)[0]
    assert updated["last_run_at"] and updated["last_status"], updated
    assert updated["last_evaluated_at"] == updated["last_delivered_at"] == updated["last_run_at"], updated
    cooled = run_heartbeat_rule(db, OWNER, rule_id, db_lock=lock, now_dt=at + timedelta(minutes=1))
    assert cooled["ok"] and not cooled["triggered"] and cooled["skipped"] == "cooldown", cooled

    guard = evaluate_heartbeat_rule({**briefing, "kind": "calendar_guard"}, db=db, now_dt=at)
    assert guard["triggered"] and events[0] in guard["payload"]["events"][0]["title"]
    assert SECRET not in json.dumps(guard)
    hardware = evaluate_heartbeat_rule({**briefing, "kind": "hardware_guard"}, db=db, now_dt=at,
                                       hardware={"gpu": {"temperature_c": 95}})
    assert hardware["triggered"] and hardware["payload"]["alerts"][0]["metric"] == "gpu_temperature", hardware
    skill = evaluate_heartbeat_rule({**briefing, "kind": "custom_skill", "payload": {"skill_id": 24}},
                                    db=db, now_dt=at)
    assert skill["triggered"] and skill["payload"]["skill_id"] == 24, skill

    folder = root / "observatory"
    folder.mkdir()
    add_knowledge_folder(db, str(folder), label="Glacier field records", owner_code=OWNER, db_lock=lock)
    watcher = moss.sag_folder_watcher
    watcher.scan_once()
    digest = save_heartbeat_rule(db, OWNER, {
        "slug": "field-digest", "name": "Field log changes", "enabled": True, "kind": "folder_digest",
        "schedule_expr": "interval:60m", "quiet_respect": False,
    }, **managed)
    digest_args = {"db_lock": lock, "watcher": watcher, "sag": moss.sag,
                   "now_dt": datetime.now().astimezone() + timedelta(minutes=1)}
    empty = run_heartbeat_rule(db, OWNER, digest["id"], **digest_args)
    assert empty["ok"] and not empty["triggered"] and empty["skipped"] == "no_changes", empty
    log = folder / "ice-gauge.txt"
    log.write_text("The ice gauge reference line moved by 14 millimeters.", encoding="utf-8")
    assert watcher.scan_once()["added_files"] == 1
    digest_args["now_dt"] += timedelta(minutes=61)
    pending = run_heartbeat_rule(db, OWNER, digest["id"], due_only=True, **digest_args)
    assert pending["triggered"] and not pending["rule"]["last_delivered_at"], pending
    deliver_scheduled_heartbeat(db, pending, db_lock=lock, now_dt=digest_args["now_dt"], emit=lambda *_: None)
    changed = run_heartbeat_rule(db, OWNER, digest["id"], **digest_args)
    assert changed["ok"] and changed["triggered"] and changed.get("payload"), changed
    again = run_heartbeat_rule(db, OWNER, digest["id"], **digest_args)
    assert again["ok"] and not again["triggered"] and again["skipped"] == "no_changes", again
    log.unlink()
    assert watcher.scan_once()["removed_files"] == 1
    removed = run_heartbeat_rule(db, OWNER, digest["id"], **digest_args)
    assert removed["ok"] and removed["triggered"], removed
    for rule in (edited, digest):
        assert delete_heartbeat_rule(db, OWNER, rule["id"], **managed)
    assert not list_heartbeat_rules(db, OWNER, db_lock=lock)
    assert "Field log changes" not in mirror.read_text(encoding="utf-8")
    print("  [OK] owner-scoped CRUD, atomic redacted mirror, DND/quiet/cooldown and zero-change silence")


async def verify_heartbeat_scheduler(moss, data_dir: Path) -> None:
    from heartbeat_rules import delete_heartbeat_rule, heartbeat_rule_due, list_heartbeat_rules, save_heartbeat_rule
    from heartbeat_runtime import tick_heartbeat_rules

    managed = {"db_lock": moss._db_lock, "data_dir": data_dir}
    rule = {"slug": "scheduled-handoff", "name": "Scheduled field handoff", "enabled": True,
            "kind": "morning_briefing", "schedule_expr": "interval:5m"}
    owner_rule = save_heartbeat_rule(moss.db, OWNER, rule, **managed)
    guest_rule = save_heartbeat_rule(moss.db, GUEST, rule, **managed)
    urgent_rule = save_heartbeat_rule(moss.db, OWNER, {
        **rule, "slug": "urgent-handoff", "name": "Urgent field handoff", "quiet_respect": False,
    }, **managed)
    due = datetime.now().astimezone() + timedelta(minutes=6)
    moss.pulse.update_config({"dnd": True, "auto_quiet_night": False})
    await tick_heartbeat_rules(moss, now_dt=due)
    urgent_alert, = moss.pulse.alerts_for(owner_code=OWNER)
    assert urgent_alert["title"] == urgent_rule["name"], urgent_alert
    moss.pulse.update_config({"dnd": False, "muted_kinds": ["heartbeat_morning_briefing"]})
    await tick_heartbeat_rules(moss, now_dt=due)
    muted, urgent = list_heartbeat_rules(moss.db, OWNER, db_lock=moss._db_lock)
    assert muted["last_status"] == "muted" and muted["last_evaluated_at"] and not muted["last_delivered_at"], muted
    assert urgent["last_delivered_at"] and heartbeat_rule_due(muted, due), (muted, urgent)
    moss.pulse.update_config({"muted_kinds": []})
    with patch.object(moss.pulse, "_emit_alert", return_value=None) as emit:
        await tick_heartbeat_rules(moss, now_dt=due)
        emit.assert_called_once()
    unsent = list_heartbeat_rules(moss.db, OWNER, db_lock=moss._db_lock)[0]
    assert unsent["last_status"] == "not_delivered" and unsent["last_evaluated_at"] and not unsent["last_delivered_at"]
    assert heartbeat_rule_due(unsent, due)
    await asyncio.gather(*(tick_heartbeat_rules(moss, now_dt=due) for _ in range(2)))
    await tick_heartbeat_rules(moss, now_dt=due)
    delivered = list_heartbeat_rules(moss.db, OWNER, db_lock=moss._db_lock)[0]
    assert delivered["last_evaluated_at"] == delivered["last_delivered_at"] and not heartbeat_rule_due(delivered, due)
    urgent_alert, ordinary_alert = moss.pulse.alerts_for(owner_code=OWNER)
    assert ordinary_alert["title"] == owner_rule["name"], ordinary_alert
    assert all(alert["kind"] == "heartbeat_morning_briefing" and alert["owner_code"] == OWNER
               for alert in (urgent_alert, ordinary_alert))
    assert not moss.pulse.alerts_for(owner_code=GUEST)
    for saved in (owner_rule, urgent_rule, guest_rule):
        assert delete_heartbeat_rule(moss.db, saved["owner_code"], saved["id"], **managed)
    print("  [OK] scheduled rules respect DND settings and deliver one owner-scoped alert each")


async def verify_http(moss, data_dir: Path) -> None:
    from serve import application

    app = application(moss, lambda: "standby", data_dir, 0, "verify-v113", asyncio.Event())
    async with TestClient(TestServer(app), cookie_jar=CookieJar()) as client:
        async def request(method, path, *, expected=200, cookie=None, body=None):
            headers = {"Host": "127.0.0.1:0", "Origin": "http://127.0.0.1:0"}
            if cookie:
                headers["Cookie"] = f"moss_auth={cookie}"
            async with client.request(method, path, headers=headers, json=body) as response:
                payload = await response.json()
                assert response.status == expected, (method, path, response.status, payload)
                return payload, response.cookies

        async def login(code):
            _, cookies = await request("POST", "/api/auth/verify", body={"code": code})
            return cookies["moss_auth"].value

        owner, guest = await login(OWNER), await login(GUEST)

        async def check(method, path, body=None):
            await request(method, path, expected=403, cookie=guest, body=body)
            payload, _ = await request(method, path, cookie=owner, body=body)
            assert payload["ok"], payload
            return payload

        initial = await check("GET", SCREEN_PATH)
        assert initial["enabled"] is initial["include_keyframe"] is initial["allow_remote_capture"] is False
        assert initial["max_chars"] == 680 and initial["blocked_apps"] == []
        assert initial["target"]["kind"] == "local" and initial["target"]["model"] == moss.model_name
        settings = await check("POST", SCREEN_PATH + "/config", {
            "enabled": True, "include_keyframe": True, "max_chars": 5000, "blocked_apps": ["Private roster"],
            "allow_remote_capture": True,
        })
        assert settings["enabled"] and settings["include_keyframe"] and settings["max_chars"] == 1200
        assert settings["allow_remote_capture"] is True
        assert (await check("GET", SCREEN_PATH))["blocked_apps"] == ["Private roster"]
        assert not (await check("GET", HEARTBEAT_PATH))["rules"]

        rule = (await check("POST", HEARTBEAT_PATH + "/rules", {
            "name": "API briefing", "slug": "api-briefing", "enabled": True,
            "kind": "morning_briefing", "schedule_expr": "interval:1440m", "cooldown_minutes": 65,
        }))["rule"]
        assert rule["owner_code"] == OWNER
        path = HEARTBEAT_PATH + f"/rules/{rule['id']}"
        moss.pulse.update_config({"muted_kinds": ["heartbeat_morning_briefing"]})
        preview = await check("POST", path + "/run", {"dry_run": True})
        assert preview["skipped"] == "muted" and preview["triggered"] is False
        assert not preview["rule"]["last_evaluated_at"] and not preview["rule"]["last_delivered_at"]
        assert (await check("GET", HEARTBEAT_PATH))["rules"][0] == rule
        moss.pulse.update_config({"muted_kinds": []})
        result = await check("POST", path + "/run", {"force": True})
        assert result["triggered"] and result["payload"], result
        cooled = await check("POST", path + "/run")
        assert not cooled["triggered"] and cooled["skipped"] == "cooldown", cooled
        assert (await check("GET", HEARTBEAT_PATH))["rules"][0]["last_run_at"]
        await check("DELETE", path)
        assert not (await check("GET", HEARTBEAT_PATH))["rules"]

        # Authorized window-read HTTP endpoint (loopback CS owner active chat only, Cache-Control: no-store)
        chat_id = moss.active_chat_for(OWNER)
        tid_ok = uuid4().hex
        real_tid = uuid4().hex
        moss._insert_turn({
            "id": real_tid, "chat_id": chat_id, "user": "看一下我选的窗口",
            "source": "context", "model_id": "local", "status": "replied",
            "reply": "读完了。", "window_read_status": "executed",
            "created_at": datetime.now(timezone.utc).isoformat(),
            "replied_at": datetime.now(timezone.utc).isoformat(),
        })
        moss._window_read_results.put(OWNER, chat_id, real_tid, "机密备忘正文 123")
        async with client.get(
            f"/api/desktop/window-read/{real_tid}",
            headers={"Host": "127.0.0.1:0", "Origin": "http://127.0.0.1:0", "Cookie": f"moss_auth={owner}"},
        ) as wr_resp:
            wr_body = await wr_resp.json()
            assert wr_resp.status == 200 and wr_body == {"text": "机密备忘正文 123"}, (wr_resp.status, wr_body)
            assert wr_resp.headers.get("Cache-Control") == "no-store"
        await request("GET", f"/api/desktop/window-read/{real_tid}", expected=403, cookie=guest)
        async with client.get(
            f"/api/desktop/window-read/{real_tid}",
            headers={
                "Host": "127.0.0.1:0", "Origin": "http://127.0.0.1:0",
                "Cookie": f"moss_auth={owner}", "X-Forwarded-For": "203.0.113.9",
            },
        ) as remote_resp:
            assert remote_resp.status in {401, 403}, remote_resp.status
            assert "机密备忘正文 123" not in await remote_resp.text()
        await request("GET", f"/api/desktop/window-read/{tid_ok}", expected=404, cookie=owner)
        # Body must never leak into serialized turn or SQLite storage
        raw_doc = json.dumps(moss._get(real_tid), ensure_ascii=False)
        pub = moss._public_turn(raw_doc, None, owner_code=OWNER)
        assert "机密备忘正文 123" not in json.dumps(pub, ensure_ascii=False)
        assert all("机密备忘正文 123" not in row[0] for row in moss.db.execute("SELECT doc FROM turns").fetchall())
        # Switching chats immediately hides the previous chat's window text
        await moss.new_chat(owner_code=OWNER)
        await request("GET", f"/api/desktop/window-read/{real_tid}", expected=404, cookie=owner)
    print("  [OK] real HTTP returns CS 200 and C 403 on all six endpoints + window-read loopback/RBAC")


def verify_authorized_window_read() -> None:
    from contextlib import asynccontextmanager
    from brain.handler_iot_media import _h_inspect_desktop_ui
    from brain.trace_builder import collect_screen_context
    import mcp_configured
    from semantic_intent import SemanticSimilarity, authorized_window_read_intent
    from window_read_results import WINDOW_READ_LIMIT, WindowReadResults

    # 1. Held-out blind neural utterances for authorized_window_read_intent (zero literal overlap with prototypes)
    probe_sem = SemanticSimilarity("探针")
    if probe_sem.neural:
        read_held_out = (
            "帮我看看我指定的那个程序窗口里显示了啥",
            "瞧一眼刚才点中的那个软件界面上有什么字",
        )
        decline_held_out = (
            "算了别看那个窗口了，取消掉吧",
        )
        other_held_out = (
            "明早八点提醒我去机场接人",
            "帮我给当前画面拍张截图存起来",
            "查一下桌面上那份周报文件里写了什么",
        )
        for sample in read_held_out:
            assert authorized_window_read_intent(sample) == "read", (sample, authorized_window_read_intent(sample))
        for sample in decline_held_out:
            assert authorized_window_read_intent(sample) == "declined", (sample, authorized_window_read_intent(sample))
        for sample in other_held_out:
            assert authorized_window_read_intent(sample) is None, (sample, authorized_window_read_intent(sample))

    async def _async_checks():
        # 2. WindowReadResults LRU cap, isolation & clear
        store = WindowReadResults()
        for i in range(WINDOW_READ_LIMIT + 2):
            store.put("MOSS", "chat-a", f"{i:032x}", f"body-{i}")
        assert store.get("MOSS", "chat-a", f"{0:032x}") is None
        assert store.get("MOSS", "chat-a", f"{WINDOW_READ_LIMIT + 1:032x}") == f"body-{WINDOW_READ_LIMIT + 1}"
        assert store.get("MOSS", "chat-b", f"{WINDOW_READ_LIMIT + 1:032x}") is None
        assert store.get("OP19", "chat-a", f"{WINDOW_READ_LIMIT + 1:032x}") is None
        store.clear()
        assert store.get("MOSS", "chat-a", f"{WINDOW_READ_LIMIT + 1:032x}") is None

        # 3. run_authorized_window_read structured results & isolation
        res_dec = await mcp_configured.run_authorized_window_read("declined", local=True)
        assert res_dec.status == "noop" and not res_dec.ok
        res_rem = await mcp_configured.run_authorized_window_read("read", local=False)
        assert res_rem.status == "denied"

        with TemporaryDirectory(prefix="moss-winread-") as td:
            tok = mcp_configured.MCP_DATA.set(Path(td))
            try:
                assert not mcp_configured.authorized_window_read_configured()
                res_missing = await mcp_configured.run_authorized_window_read("read", local=True)
                assert res_missing.status == "soft_error"

                cfg = {
                    "servers": {
                        mcp_configured.AUTHORIZED_WINDOW_SERVER: {
                            "transport": "stdio",
                            "command": "project-python",
                            "args": ["-c", "pass"],
                            "tools": {mcp_configured.AUTHORIZED_WINDOW_TOOL: "授权读窗"},
                        }
                    }
                }
                (Path(td) / "mcp-servers.json").write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")
                assert mcp_configured.authorized_window_read_configured()

                # Suppresses foreground inspect_desktop_ui and passive collect_screen_context
                fake_ctx = SimpleNamespace(is_host_owner=True)
                denied_uia = await _h_inspect_desktop_ui(fake_ctx, {})
                assert denied_uia.status == "denied"
                assert await collect_screen_context(SimpleNamespace(), is_host_owner=True, ignore_memory=False, trusted_loopback=True) == ""

                # Mock stdio MCP session returning structured window body
                payloads = [
                    SimpleNamespace(isError=False, structuredContent={"ok": True, "status": "executed", "target": "selected_window", "document_text": "窗口机密段落"}),
                    SimpleNamespace(isError=False, structuredContent={"ok": True, "status": "executed", "target": "selected_window", "document_text": "   "}),
                    SimpleNamespace(isError=False, structuredContent={"ok": True, "status": "executed", "target": "selected_window", "document_text": "x" * 1025}),
                    SimpleNamespace(isError=True, structuredContent={"ok": False, "reason": "selection_cancelled", "target": "selected_window"}),
                    SimpleNamespace(isError=True, structuredContent={"ok": False, "reason": "desktop_unavailable", "target": "selected_window"}),
                ]
                idx = {"n": 0}

                class _FakeSess:
                    async def call_tool(self, name, args):
                        assert name == mcp_configured.AUTHORIZED_WINDOW_TOOL and args == {}
                        out = payloads[idx["n"]]
                        idx["n"] += 1
                        return out

                @asynccontextmanager
                async def _fake_open(_name, _settings):
                    assert _settings.elicitation_mode == "deny"
                    yield _FakeSess()

                with patch.object(mcp_configured, "open_server_session", _fake_open), \
                     patch.object(mcp_configured, "readonly_tools", AsyncMock(return_value={mcp_configured.AUTHORIZED_WINDOW_TOOL})):
                    captured = []
                    r1 = await mcp_configured.run_authorized_window_read("read", local=True, on_text=captured.append)
                    assert r1.ok and r1.status == "executed" and str(r1) == "读完了。" and "窗口机密段落" not in str(r1)
                    assert captured == ["窗口机密段落"]

                    captured.clear()
                    r2 = await mcp_configured.run_authorized_window_read("read", local=True, on_text=captured.append)
                    assert r2.ok and r2.status == "executed" and "没有读到可见正文" in str(r2) and captured == [""]

                    r3 = await mcp_configured.run_authorized_window_read("read", local=True)
                    assert r3.status == "failed"
                    r4 = await mcp_configured.run_authorized_window_read("read", local=True)
                    assert r4.status == "noop"
                    r5 = await mcp_configured.run_authorized_window_read("read", local=True)
                    assert r5.status == "denied"
            finally:
                mcp_configured.MCP_DATA.reset(tok)

    asyncio.run(_async_checks())

    # 4. Frontend dialogue-window-read.js contract check in Node
    node = shutil.which("node")
    assert node is not None
    js_probe = r"""
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const root = process.env.MOSS_V113_ROOT;
const { createDialogueWindowRead } = await import(pathToFileURL(join(root, 'fui/public/js/dialogue-window-read.js')).href);

function makeNode() {
  return {
    hidden: true, className: 'moss-pre', textContent: '', isConnected: true, tabIndex: -1,
    attrs: {},
    replaceChildren() { this.textContent = ''; },
    removeAttribute(k) { delete this.attrs[k]; },
    replaceWith() {},
  };
}
const listeners = {};
let fetchCount = 0;
let fetchStatus = 200;
let fetchText = '记事本可见内容';
const timers = new Map();
let nextTimer = 1;
const view = {
  location: { hostname: '127.0.0.1', protocol: 'http:', origin: 'http://127.0.0.1:18221' },
  fetch: async (url, opts) => {
    fetchCount++;
    if (opts.cache !== 'no-store' || opts.credentials !== 'same-origin') throw new Error('Bad fetch opts');
    return fetchStatus === 200
      ? { ok: true, json: async () => ({ text: fetchText }) }
      : { ok: false, status: fetchStatus };
  },
  setTimeout(fn) { const id = nextTimer++; timers.set(id, fn); return id; },
  clearTimeout(id) { timers.delete(id); },
  addEventListener(ev, fn) { listeners[ev] = fn; },
};
const doc = { defaultView: view };
let scrolled = 0;
const ctrl = createDialogueWindowRead({ doc, atBottom: () => true, scrollLogToBottom: () => { scrolled++; } });
const slot = makeNode();
const tid = '0123456789abcdef0123456789abcdef';
const rendered = new Map([[tid, { aiLi: { querySelector: () => slot } }]]);
const turns = [{ id: tid, chat_id: 'c1', window_read_status: 'executed', replied_at: new Date().toISOString() }];
ctrl.sync('c1', 'MOSS', turns, rendered);
await new Promise((r) => setTimeout(r, 20));
if (fetchCount !== 1 || slot.hidden !== false || slot.textContent !== '记事本可见内容' || scrolled !== 1) {
  throw new Error(`Expected loaded text, got ${JSON.stringify({ fetchCount, slot, scrolled })}`);
}
// Chat switch clears text & hides slot
ctrl.sync('c2', 'MOSS', [], new Map());
if (slot.hidden !== true || slot.textContent !== '') throw new Error('Chat switch did not clear slot');

// 404 shows unavailable fallback message
fetchStatus = 404;
const slot2 = makeNode();
const rendered2 = new Map([[tid, { aiLi: { querySelector: () => slot2 } }]]);
ctrl.sync('c1', 'MOSS', turns, rendered2);
await new Promise((r) => setTimeout(r, 20));
if (slot2.hidden !== false || !slot2.textContent) throw new Error('404 fallback did not display');

// Auth switch clears active slot
listeners['moss-auth-switched']();
if (slot2.hidden !== true || slot2.textContent !== '') throw new Error('Auth switch did not clear slot');

// Non-loopback host never fetches
view.location.hostname = '192.168.1.10';
const beforeFetch = fetchCount;
ctrl.sync('c3', 'MOSS', [{ ...turns[0], chat_id: 'c3' }], new Map([[tid, { aiLi: { querySelector: () => makeNode() } }]]));
if (fetchCount !== beforeFetch) throw new Error('Non-loopback host attempted fetch');
console.log('NODE_WINDOW_READ_OK');
"""
    proc = subprocess.run(
        [node, "--input-type=module", "-"],
        input=js_probe, text=True, encoding="utf-8", capture_output=True, timeout=30,
        env={**os.environ, "MOSS_V113_ROOT": str(ROOT)},
    )
    assert proc.returncode == 0 and "NODE_WINDOW_READ_OK" in proc.stdout, (proc.stdout, proc.stderr)
    print("  [OK] authorized window-read leaf, held-out neural intent, structured MCP receipt & JS TTL/isolation")


async def main(root: Path) -> None:
    from core import Moss

    data_dir = root / "runtime"
    with patch("core.profiles", return_value={}):
        moss = Moss(data_dir, "http://127.0.0.1:0/v1", "v113-model-fixture", prefer_cloud=False)
    try:
        await verify_brain_prompt(moss)
        verify_heartbeat(moss, root, data_dir)
        await verify_heartbeat_scheduler(moss, data_dir)
        await verify_http(moss, data_dir)
    finally:
        await moss.close()


if __name__ == "__main__":
    verify_leaf_boundary()
    verify_screen_capture()
    verify_screen_config_migration()
    verify_heartbeat_migration()
    verify_authorized_window_read()
    with TemporaryDirectory(prefix="moss-v113-") as work:
        root = Path(work)
        with patch.dict(os.environ, {
            "MOSS_CONFIG_DIR": str(root / "config"), "MOSS_DATA_DIR": str(root / "runtime"),
            "MOSS_SAG_NEURAL_EMBED": "0", "MOSS_SAG_RERANKER_DIR": "",
            "MOSS_SPEECH_PREPARE": "0", "MOSS_WINDOWS_REMINDERS": "0",
        }):
            asyncio.run(main(root))
    print("V113_SCREEN_AND_HEARTBEAT_OK")
