"""Owner-scoped declarative heartbeat storage and local rule evaluation."""

from __future__ import annotations

from contextlib import contextmanager, nullcontext
from datetime import datetime, time, timedelta, timezone
from hashlib import sha256
import json
from math import isfinite
from pathlib import Path, PureWindowsPath
import re
from threading import RLock

from cognitive_utils import normalize_owner_code, redact_secrets
from hermes_interop import sync_heartbeat_markdown_mirror
from local_calendar import list_events
from proactive_pulse import DEFAULT_CONFIG, GIB


KINDS = frozenset({"morning_briefing", "folder_digest", "calendar_guard", "hardware_guard", "custom_skill"})
_DEFAULT_LOCK = RLock()
_PAYLOAD_LIMIT = 8192
_BRIEFING_LIMIT = 185
_RETRY_REASONS = {"dnd", "quiet_hours", "cooldown", "disabled", "hardware_unavailable", "muted"}


def _now(now_dt=None):
    now = now_dt or datetime.now().astimezone()
    return now if now.tzinfo is not None else now.astimezone()


def _stamp(now):
    return now.astimezone(timezone.utc).isoformat(timespec="microseconds")


def _parse_stamp(value, tz):
    if not value:
        return None
    try:
        return datetime.fromisoformat(value).astimezone(tz)
    except (TypeError, ValueError):
        return None


def _create_schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS heartbeat_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_code TEXT NOT NULL,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        kind TEXT NOT NULL,
        schedule_expr TEXT NOT NULL,
        quiet_respect INTEGER NOT NULL DEFAULT 1,
        cooldown_minutes INTEGER NOT NULL DEFAULT 60,
        payload_json TEXT NOT NULL DEFAULT '{}',
        last_run_at TEXT,
        last_status TEXT,
        created_at TEXT NOT NULL,
        last_checked_at TEXT,
        folder_snapshot_json TEXT,
        last_evaluated_at TEXT,
        last_delivered_at TEXT,
        UNIQUE(owner_code, slug)
    )""")
    columns = {row[1] for row in db.execute("PRAGMA table_info(heartbeat_rules)")}
    migrations = {
        "last_evaluated_at": "COALESCE(last_checked_at, last_run_at)",
        "last_delivered_at": "last_run_at",
    }
    pending = [(column, legacy) for column, legacy in migrations.items() if column not in columns]
    if pending:
        db.execute("SAVEPOINT heartbeat_migration")
        try:
            for column, legacy in pending:
                db.execute(f"ALTER TABLE heartbeat_rules ADD COLUMN {column} TEXT")
                db.execute(f"UPDATE heartbeat_rules SET {column} = {legacy}")
        except BaseException:
            db.execute("ROLLBACK TO heartbeat_migration")
            raise
        finally:
            db.execute("RELEASE heartbeat_migration")


def init_schema(db, *, db_lock=None):
    with db_lock or _DEFAULT_LOCK:
        _create_schema(db)


def _rows(db, sql, params=()):
    cursor = db.execute(sql, params)
    columns = [item[0] for item in cursor.description]
    return [dict(zip(columns, row)) for row in cursor]


def _rules(db, owner):
    return _rows(db, "SELECT * FROM heartbeat_rules WHERE owner_code=? ORDER BY id", (owner,))


def _get_rule(db, owner, rule_id):
    rows = _rows(db, "SELECT * FROM heartbeat_rules WHERE owner_code=? AND id=?", (owner, rule_id))
    return next(iter(rows), None)


def _get_rule_by_slug(db, owner, slug):
    rows = _rows(db, "SELECT * FROM heartbeat_rules WHERE owner_code=? AND slug=?", (owner, slug))
    return next(iter(rows), None)


def _public_rule(rule):
    return {
        **{key: val for key, val in rule.items() if key != "folder_snapshot_json"},
        "enabled": bool(rule["enabled"]), "quiet_respect": bool(rule["quiet_respect"]),
        "payload": json.loads(rule["payload_json"]),
    }


def list_heartbeat_rules(db, owner_code, *, db_lock=None):
    lock = db_lock or _DEFAULT_LOCK
    with lock:
        _create_schema(db)
        return [_public_rule(rule) for rule in _rules(db, normalize_owner_code(owner_code))]


def _sync(db, data_dir, owner):
    keys = ("slug", "name", "enabled", "kind", "schedule_expr", "quiet_respect", "cooldown_minutes", "payload")
    rules = [{key: rule[key] for key in keys} for rule in map(_public_rule, _rules(db, owner))]
    return sync_heartbeat_markdown_mirror(data_dir, rules, owner_code=owner)


def sync_heartbeat_mirror(db, data_dir, owner_code, *, db_lock=None):
    lock = db_lock or _DEFAULT_LOCK
    with lock:
        _create_schema(db)
        return _sync(db, data_dir, normalize_owner_code(owner_code))


def _data_dir(db, directory):
    if directory is not None:
        return Path(directory)
    db_path = next((path for _, name, path in db.execute("PRAGMA database_list") if name == "main"), "")
    return Path(db_path).parent if db_path else None


@contextmanager
def _edit_rules(db, data_dir, owner):
    """Keep the DB transaction open until the atomic mirror write succeeds."""
    directory = _data_dir(db, data_dir)
    db.execute("SAVEPOINT heartbeat_edit")
    written = False
    try:
        yield
        if directory is not None:
            written = bool(_sync(db, directory, owner)["updated_count"])
        db.execute("RELEASE heartbeat_edit")
    except BaseException:
        db.execute("ROLLBACK TO heartbeat_edit")
        db.execute("RELEASE heartbeat_edit")
        if written:
            _sync(db, directory, owner)
        raise


def _schedule(expr):
    if not isinstance(expr, str):
        raise ValueError("schedule_expr must use daily:HH:MM or interval:<minutes>m")
    if match := re.fullmatch(r"daily:([01][0-9]|2[0-3]):([0-5][0-9])", expr):
        return time(int(match[1]), int(match[2]))
    if match := re.fullmatch(r"interval:([1-9][0-9]{0,8})m", expr):
        return timedelta(minutes=int(match[1]))
    raise ValueError("schedule_expr must use daily:HH:MM or interval:<minutes>m")


def _slug(value):
    slug = value.casefold() if isinstance(value, str) else ""
    if not re.fullmatch(r"[\w-]{1,64}", slug):
        raise ValueError("slug must contain 1–64 letters, numbers, underscores or hyphens")
    return slug


def _cooldown(value):
    if type(value) is not int:
        raise ValueError("cooldown_minutes must be an integer")
    return max(5, min(1440, value))


def _payload(value):
    if isinstance(value, str):
        if len(value) > _PAYLOAD_LIMIT:
            raise ValueError("payload_json is too large")
        value = json.loads(value)
    if not isinstance(value, dict):
        raise ValueError("payload_json must be a JSON object")
    try:
        encoded = json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False)
    except (TypeError, RecursionError) as exc:
        raise ValueError("payload_json must be a JSON object") from exc
    if len(encoded) > _PAYLOAD_LIMIT:
        raise ValueError("payload_json is too large")
    return value, encoded


def save_heartbeat_rule(db, owner_code, patch, *, db_lock=None, data_dir=None):
    """Create a rule, or update the current owner's rule by ID or slug."""
    owner = normalize_owner_code(owner_code)
    lock = db_lock or _DEFAULT_LOCK
    with lock:
        _create_schema(db)
        rule_id = patch.get("id")
        if rule_id is not None:
            if type(rule_id) is not int or not 0 < rule_id < 2**63:
                raise ValueError("id must be a positive integer")
            prior = _get_rule(db, owner, rule_id)
            if prior is None:
                raise KeyError(rule_id)
            slug = _slug(patch.get("slug", prior["slug"]))
            if slug != prior["slug"] and _get_rule_by_slug(db, owner, slug):
                raise ValueError("This owner already has a rule with the requested slug")
        else:
            slug = _slug(patch.get("slug"))
            prior = _get_rule_by_slug(db, owner, slug)
        previous = _public_rule(prior) if prior else {}
        config = {**previous, **patch}
        kind = config.get("kind")
        if not isinstance(kind, str) or kind not in KINDS:
            raise ValueError("Unsupported heartbeat rule kind")
        name = config.get("name", slug)
        if not isinstance(name, str) or not 0 < len(name.strip()) <= 120:
            raise ValueError("name must contain 1–120 characters")
        enabled, quiet = config.get("enabled", True), config.get("quiet_respect", True)
        if not isinstance(enabled, bool) or not isinstance(quiet, bool):
            raise ValueError("enabled and quiet_respect must be booleans")
        schedule = config.get("schedule_expr", "daily:08:30" if kind == "morning_briefing" else "interval:60m")
        _schedule(schedule)
        cooldown = _cooldown(config.get("cooldown_minutes", 60))
        options, payload_json = _payload(patch.get("payload_json", patch.get("payload", previous.get("payload", {}))))
        old_options = previous.get("payload", {})
        folder_snapshot = prior["folder_snapshot_json"] if prior else None
        if kind == "folder_digest" and (
            folder_snapshot is None or previous.get("kind") != kind or old_options.get("folder_id") != options.get("folder_id")
        ):
            _, fingerprints = _folder_snapshot(db, owner, options)
            folder_snapshot = json.dumps(fingerprints)
        values = (slug, name.strip(), enabled, kind, schedule, quiet, cooldown, payload_json, folder_snapshot)
        with _edit_rules(db, data_dir, owner):
            if prior:
                db.execute("""UPDATE heartbeat_rules SET slug=?, name=?, enabled=?, kind=?, schedule_expr=?,
                    quiet_respect=?, cooldown_minutes=?, payload_json=?, folder_snapshot_json=?
                    WHERE owner_code=? AND id=?""", (*values, owner, prior["id"]))
                rule_id = prior["id"]
            else:
                rule_id = db.execute("""INSERT INTO heartbeat_rules(slug, name, enabled, kind, schedule_expr,
                    quiet_respect, cooldown_minutes, payload_json, folder_snapshot_json, owner_code, created_at)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?)""", (*values, owner, _stamp(_now()))).lastrowid
        return _public_rule(_get_rule(db, owner, rule_id))


def delete_heartbeat_rule(db, owner_code, rule_id, *, db_lock=None, data_dir=None):
    owner = normalize_owner_code(owner_code)
    lock = db_lock or _DEFAULT_LOCK
    with lock:
        _create_schema(db)
        if _get_rule(db, owner, rule_id) is None:
            return False
        with _edit_rules(db, data_dir, owner):
            db.execute("DELETE FROM heartbeat_rules WHERE owner_code=? AND id=?", (owner, rule_id))
        return True


def heartbeat_rule_due(rule, now_dt=None):
    """Evaluate interval or local wall-clock schedules without querying SQLite."""
    if not rule.get("enabled", True):
        return False
    now = _now(now_dt)
    schedule = _schedule(rule["schedule_expr"])
    created = _parse_stamp(rule.get("created_at"), now.tzinfo)
    checked = _parse_stamp(rule.get("last_checked_at") or rule.get("last_run_at"), now.tzinfo)
    if isinstance(schedule, timedelta):
        anchor = checked or created
        return anchor is None or now.timestamp() - anchor.timestamp() >= schedule.total_seconds()
    slot = datetime.combine(now.date(), schedule, now.tzinfo)
    return now >= slot and (created is None or created <= slot) and (checked is None or checked.date() < now.date())


def _skip(reason):
    return {"ok": True, "triggered": False, "skipped": reason}


def _quiet_minute(value):
    if type(value) is int and 0 <= value < 24:
        return value * 60
    if isinstance(value, str):
        hour = _schedule(f"daily:{value}")
        return hour.hour * 60 + hour.minute
    raise ValueError("quiet hours must use a local hour or HH:MM")


def _suppression(rule, config, now, force):
    if force:
        return None
    if not rule.get("enabled", True):
        return "disabled"
    alert_kind = f"heartbeat_{rule['kind']}".lower()
    if alert_kind in {str(kind).strip().lower() for kind in config.get("muted_kinds") or ()}:
        return "muted"
    if not rule.get("quiet_respect", True):
        return None
    if config["dnd"]:
        return "dnd"
    if config["auto_quiet_night"]:
        start = _quiet_minute(config["quiet_hours_start"])
        end = _quiet_minute(config["quiet_hours_end"])
        minute = now.hour * 60 + now.minute
        if (start <= minute < end) or (start > end and (minute >= start or minute < end)):
            return "quiet_hours"
    previous = _parse_stamp(rule.get("last_delivered_at") or rule.get("last_run_at"), now.tzinfo)
    if previous and now.timestamp() - previous.timestamp() < _cooldown(rule.get("cooldown_minutes", 60)) * 60:
        return "cooldown"
    return None


def _has_table(db, name):
    return db.execute("SELECT 1 FROM sqlite_master WHERE name=? AND type='table'", (name,)).fetchone() is not None


def _clean(value, limit):
    return " ".join(redact_secrets(str(value or "")).split())[:limit]


def _folder_snapshot(db, owner, options):
    target = options.get("folder_id")
    if target is not None and (type(target) is not int or not 0 < target < 2**63):
        raise ValueError("folder_id must be a positive integer")
    if not _has_table(db, "sag_knowledge_folders"):
        return [], {}
    clause = "owner_code=?" if target is None else "owner_code=? AND id=?"
    params = (owner,) if target is None else (owner, target)
    folders = _rows(db, f"SELECT * FROM sag_knowledge_folders WHERE {clause} ORDER BY id", params)
    digests = {str(folder["id"]): sha256() for folder in folders}
    if _has_table(db, "sag_folder_files"):
        sql = f"""SELECT folder_id, rel_path, sha256 FROM sag_folder_files
            WHERE folder_id IN (SELECT id FROM sag_knowledge_folders WHERE {clause})
            ORDER BY folder_id, rel_path"""
        for folder_id, path, digest in db.execute(sql, params):
            digests[str(folder_id)].update(json.dumps([path, digest], ensure_ascii=False).encode("utf-8"))
    return folders, {key: digest.hexdigest() for key, digest in digests.items()}


def _folder_changes(db, rule, owner, options, now):
    folders, current = _folder_snapshot(db, owner, options)
    saved = rule.get("folder_snapshot_json")
    if saved is not None:
        previous = json.loads(saved)
        changed = {key for key in previous.keys() | current.keys() if previous.get(key) != current.get(key)}
    else:
        since = _parse_stamp(rule.get("last_delivered_at") or rule.get("last_run_at") or rule.get("created_at"), now.tzinfo)
        changed = set(current) if since is None else {
            str(folder["id"]) for folder in folders
            if (created := _parse_stamp(folder.get("created_at"), now.tzinfo)) and created > since
        }
        if since and current and _has_table(db, "sag_folder_files"):
            recent = db.execute("""SELECT DISTINCT folder_id FROM sag_folder_files
                JOIN sag_knowledge_folders ON sag_knowledge_folders.id=folder_id
                WHERE owner_code=? AND julianday(updated_at)>julianday(?)""", (owner, _stamp(since)))
            changed.update(str(row[0]) for row in recent if str(row[0]) in current)
    return folders, changed, current


def _calendar(db, owner, start, end):
    # The local calendar is host-only and has no owner column.
    if owner != "MOSS" or not _has_table(db, "calendar_events"):
        return []
    return list_events(db, {"start": start.timestamp(), "end": end.timestamp()})


def _active_timers(db, owner):
    if not _has_table(db, "assistant_timers"):
        return []
    if _has_table(db, "chats"):
        return _rows(db, """SELECT t.label, COUNT(*) OVER () AS total FROM assistant_timers t
            LEFT JOIN chats c ON c.id=t.chat_id WHERE t.status='open'
            AND (c.owner_code=? OR (t.chat_id IS NULL AND ?='MOSS')) ORDER BY t.due_at, t.id LIMIT 2""", (owner, owner))
    if owner == "MOSS":
        return _rows(db, """SELECT label, COUNT(*) OVER () AS total FROM assistant_timers
            WHERE status='open' AND chat_id IS NULL ORDER BY due_at, id LIMIT 2""")
    return []


def _recent_sag(db, owner, now):
    if not _has_table(db, "sag_events"):
        return []
    return _rows(db, """SELECT title, COUNT(*) OVER () AS total FROM sag_events
        WHERE owner_code=? AND julianday(updated_at) BETWEEN julianday(?) AND julianday(?)
        ORDER BY updated_at DESC, id DESC LIMIT 2""", (owner, _stamp(now - timedelta(days=1)), _stamp(now)))


def _titles(rows, field, *, count=2, limit=22):
    return "、".join(_clean(row[field], limit) for row in rows[:count] if row.get(field))


def _briefing(db, owner, now, readiness):
    today = datetime.combine(now.date(), time.min, now.tzinfo)
    events = _calendar(db, owner, today, today + timedelta(days=1))
    timers = _active_timers(db, owner)
    recent = _recent_sag(db, owner, now)
    readiness = (readiness() if callable(readiness) else readiness) or {}
    counts = (len(events), timers[0]["total"] if timers else 0, recent[0]["total"] if recent else 0)
    parts = [f"{now.month}月{now.day}日早间简报。"]
    for label, rows, field, total in zip(("今日日程", "待办提醒", "近一天知识更新"),
                                         (events, timers, recent), ("title", "label", "title"), counts):
        titles = _titles(rows, field, limit=17)
        parts.append(f"{label}{total}项" + (f"，{titles}。" if titles else "。"))
    ready_count, total_count = readiness.get("ready_count"), readiness.get("total_count")
    if type(ready_count) is int and type(total_count) is int:
        parts.append(f"系统就绪情况，{total_count}项中有{ready_count}项可用。")
    else:
        parts.append("系统就绪情况暂无数据。")
    return {"text": "".join(parts)[:_BRIEFING_LIMIT], "today_events_count": counts[0],
            "timers_count": counts[1], "sag_changes_count": counts[2],
            "readiness": {"status": _clean(readiness.get("status") or "unknown", 30),
                          "ready_count": ready_count, "total_count": total_count}}


def _hardware_checks(sample, config):
    gpu, cpu, battery, memory, disk = (sample.get(key) or {} for key in ("gpu", "cpu", "battery", "memory", "disk"))
    on_battery = battery.get("present") is True and battery.get("ac") is False
    checks = ("gpu_temperature", gpu.get("temperature_c"), "gpu_temp_warn_c", 1, False), (
        "cpu_temperature", cpu.get("temperature_c"), "cpu_temp_warn_c", 1, False), (
        "battery_percent", battery.get("percent") if on_battery else None, "battery_low_pct", 1, True), (
        "memory_available_gib", memory.get("available"), "ram_low_gib", GIB, True), (
        "disk_free_gib", disk.get("free"), "disk_low_gib", GIB, True)
    readings, alerts = {}, []
    for metric, raw, config_key, unit, low in checks:
        if type(raw) in (int, float) and isfinite(raw):
            value = round(raw / unit, 1)
            readings[metric] = value
            threshold = config[config_key]
            if (low and raw < threshold * unit) or (not low and raw >= threshold * unit) or (
                metric == "battery_percent" and raw == threshold
            ):
                alerts.append({"metric": metric, "value": value, "threshold": threshold})
    return readings, alerts


def _evaluate(rule, db, watcher, config, now, force, readiness, hardware):
    if reason := _suppression(rule, config, now, force):
        return _skip(reason), None
    owner = normalize_owner_code(rule.get("owner_code"))
    kind = rule["kind"]
    options, _ = _payload(rule.get("payload", rule.get("payload_json", {})))
    payload = {"kind": kind, "title": _clean(rule.get("name") or kind, 80)}
    fingerprint = None
    if kind == "morning_briefing":
        payload.update(_briefing(db, owner, now, readiness))
    elif kind == "folder_digest":
        folders, changed, fingerprint = _folder_changes(db, rule, owner, options, now)
        if not changed and not force:
            return _skip("no_changes"), fingerprint
        labels = [_clean(folder.get("label") or PureWindowsPath(folder.get("path") or "").name, 32)
                  for folder in folders if str(folder["id"]) in changed][:3]
        text = f"有{len(changed)}个知识文件夹发生变化，目前挂载{len(folders)}个。"
        if labels:
            text += "更新范围包括" + "、".join(labels) + "。"
        payload.update(text=text, changed_folders=len(changed), folder_count=len(folders), labels=labels)
        if watcher is not None and normalize_owner_code(getattr(watcher, "_owner", None)) == owner:
            payload["last_scan_at"] = _clean(watcher.status().get("last_scan_at"), 40)
    elif kind == "calendar_guard":
        lead = config["calendar_lead_minutes"]
        events = [event for event in _calendar(db, owner, now, now + timedelta(minutes=lead))
                  if event["start"] >= now.timestamp()]
        if not events and not force:
            return _skip("no_events"), None
        upcoming = [{"title": _clean(event["title"], 48), "start": event["start"]} for event in events[:4]]
        text = f"未来{lead}分钟有{len(events)}项日程" + (f"，{_titles(upcoming, 'title')}。" if upcoming else "。")
        payload.update(text=text, events=upcoming)
    elif kind == "hardware_guard":
        readings, alerts = _hardware_checks(hardware or {}, config)
        if not force and not alerts:
            return _skip("no_alerts" if readings else "hardware_unavailable"), None
        labels = {"gpu_temperature": "显卡温度", "cpu_temperature": "处理器温度", "battery_percent": "电量",
                  "memory_available_gib": "可用内存", "disk_free_gib": "磁盘余量"}
        text = "、".join(labels[item["metric"]] for item in alerts) + "达到警戒阈值。" if alerts else (
            "硬件指标处于设定范围内。" if readings else "暂无硬件遥测数据。")
        payload.update(text=text, readings=readings, alerts=alerts, level="warn" if alerts else "info")
    elif kind == "custom_skill":
        skill_id, skill_slug = options.get("skill_id"), options.get("skill_slug", options.get("slug"))
        if not (type(skill_id) is int and 0 < skill_id < 2**63):
            skill_id = None
        if not isinstance(skill_slug, str) or not skill_slug.strip():
            skill_slug = None
        if skill_id is None and skill_slug is None:
            return _skip("missing_skill"), None
        payload.update(text=f"专属技能「{payload['title']}」已到执行时间。", skill_id=skill_id,
                       skill_slug=skill_slug, args=options.get("args", {}))
    else:
        raise ValueError("Unsupported heartbeat rule kind")
    return {"ok": True, "triggered": True, "payload": payload}, fingerprint


def evaluate_heartbeat_rule(rule, *, db, sag=None, watcher=None, pulse_config=None, now_dt=None, force=False,
                            readiness=None, hardware=None):
    """Evaluate a rule without changing its schedule, writing alerts, or scanning files."""
    with getattr(sag, "_lock", None) or _DEFAULT_LOCK:
        if (rule.get("kind") == "folder_digest" and rule.get("id") and "folder_snapshot_json" not in rule
                and _has_table(db, "heartbeat_rules")):
            persisted = _get_rule(db, normalize_owner_code(rule.get("owner_code")), rule["id"])
            if persisted:
                rule = {**rule, "folder_snapshot_json": persisted["folder_snapshot_json"]}
        result, _ = _evaluate(rule, db, watcher, {**DEFAULT_CONFIG, **(pulse_config or {})},
                              _now(now_dt), force, readiness, hardware)
    return result


def _record_evaluation(db, rule, now, status, *, slot_consumed=False, delivered=False, fingerprint=None):
    timestamp = _stamp(now)
    completed_at = timestamp if slot_consumed else rule["last_checked_at"]
    delivered_at = timestamp if delivered else rule["last_delivered_at"]
    snapshot = json.dumps(fingerprint) if fingerprint is not None else rule["folder_snapshot_json"]
    record = (timestamp, delivered_at, completed_at, status, snapshot)
    if record == tuple(rule[key] for key in (
        "last_evaluated_at", "last_delivered_at", "last_checked_at", "last_status", "folder_snapshot_json",
    )):
        return
    with nullcontext() if db.in_transaction else db:
        db.execute("""UPDATE heartbeat_rules SET last_evaluated_at=?, last_delivered_at=?, last_checked_at=?,
            last_status=?, folder_snapshot_json=?, last_run_at=? WHERE owner_code=? AND id=?""",
                   (*record, delivered_at, rule["owner_code"], rule["id"]))


def run_heartbeat_rule(db, owner_code, rule_id, *, db_lock=None, sag=None, watcher=None, pulse_config=None,
                       now_dt=None, force=False, due_only=False, readiness=None, hardware=None):
    """Evaluate a fresh rule. Scheduled runs wait for Pulse to confirm delivery."""
    lock = db_lock or getattr(sag, "_lock", None) or _DEFAULT_LOCK
    owner, now = normalize_owner_code(owner_code), _now(now_dt)
    with lock:
        _create_schema(db)
        rule = _get_rule(db, owner, rule_id)
        if rule is None:
            return None
        if due_only and not heartbeat_rule_due(rule, now):
            return _skip("not_due")
        config = {**DEFAULT_CONFIG, **(pulse_config or {})}
        result, fingerprint = _evaluate(rule, db, watcher, config, now, force, readiness, hardware)
        awaiting_delivery = due_only and result["triggered"]
        status = result.get("skipped") or ("pending_delivery" if awaiting_delivery else "triggered")
        _record_evaluation(
            db, rule, now, status, slot_consumed=not awaiting_delivery and status not in _RETRY_REASONS,
            delivered=result["triggered"] and not awaiting_delivery,
            fingerprint=None if awaiting_delivery else fingerprint,
        )
        if awaiting_delivery:
            result["_delivery_snapshot"] = fingerprint
        return {**result, "rule": _public_rule(_get_rule(db, owner, rule_id))}


def deliver_scheduled_heartbeat(db, result, *, db_lock, now_dt, emit):
    """Deliver on the Pulse event loop and finalize only the evaluation that still owns this slot."""
    prepared = result["rule"]
    now = _now(now_dt)
    with db_lock:
        rule = _get_rule(db, prepared["owner_code"], prepared["id"])
        if rule is None or _public_rule(rule) != prepared or not heartbeat_rule_due(rule, now):
            return
        delivered = bool(emit(result["payload"], prepared))
        _record_evaluation(
            db, rule, now, "delivered" if delivered else "not_delivered",
            slot_consumed=delivered, delivered=delivered,
            fingerprint=result.get("_delivery_snapshot") if delivered else None,
        )
