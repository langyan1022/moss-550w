"""Dispatch due declarative rules within the existing proactive Pulse loop."""

from __future__ import annotations

import asyncio
from datetime import datetime
from functools import partial

from heartbeat_rules import deliver_scheduled_heartbeat, heartbeat_rule_due, list_heartbeat_rules, run_heartbeat_rule
from system_readiness import build_system_readiness


async def tick_heartbeat_rules(moss, *, hardware=None, now_dt=None, on_error=None):
    owner = moss.DEFAULT_OWNER
    now_dt = now_dt or datetime.now().astimezone()
    def emit(payload, rule):
        respect_quiet = rule["quiet_respect"]
        return moss.pulse._emit_alert(
            kind=f"heartbeat_{payload['kind']}", level=payload.get("level", "info"),
            title=payload["title"], body=payload["text"],
            dedup_key=f"heartbeat:{owner}:{rule['id']}", cooldown_sec=0, bypass_budget=True,
            respect_quiet=respect_quiet, respect_dnd=respect_quiet, owner_code=owner, _hour=now_dt.hour,
        )

    rules = list_heartbeat_rules(moss.db, owner, db_lock=moss._db_lock)
    for rule in rules:
        try:
            if not heartbeat_rule_due(rule, now_dt):
                continue
            run = asyncio.create_task(asyncio.to_thread(
                run_heartbeat_rule, moss.db, owner, rule["id"], db_lock=moss._db_lock,
                sag=moss.sag, watcher=moss.sag_folder_watcher, pulse_config=moss.pulse.config,
                now_dt=now_dt, due_only=True, readiness=partial(build_system_readiness, moss),
                hardware=hardware,
            ))
            try:
                result = await asyncio.shield(run)
            except asyncio.CancelledError:
                # The worker still owns the shared SQLite connection until its work finishes.
                await asyncio.gather(run, return_exceptions=True)
                raise
            if result and result["triggered"]:
                deliver_scheduled_heartbeat(moss.db, result, db_lock=moss._db_lock, now_dt=now_dt, emit=emit)
        except Exception as exc:
            if on_error is None:
                raise
            on_error(f"heartbeat:{rule['id']}", f"Heartbeat rule {rule['id']} failed ({type(exc).__name__})")
