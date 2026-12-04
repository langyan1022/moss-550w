"""Evaluate the enabled Proactive Pulse sentinels and release deferred alerts."""

from __future__ import annotations

from datetime import time as dt_time, timedelta, timezone

from cognitive_utils import normalize_owner_code


def evaluate_pulse_tick(
    engine, *, device_sample, weather_sample, hw_sensors, on_hw_frame,
    media_playing, user_active, event_lookup, date_type, datetime_type, now_iso, gib,
) -> list[dict]:
    emitted: list[dict] = []

    if not engine._is_quiet_hour() and not engine.config["dnd"]:
        with engine._db_lock:
            q_rows = engine.db.execute(
                "SELECT owner_code, title FROM pulse_quiet_digest ORDER BY id ASC"
            ).fetchall()
        by_owner: dict[str, list[str]] = {}
        for q_own, q_title in q_rows:
            norm_q = normalize_owner_code(q_own)
            by_owner.setdefault(norm_q, []).append(str(q_title))
        for item in engine._quiet_digest:
            if not q_rows:
                norm_q = normalize_owner_code(item.get("owner_code") or "MOSS")
                by_owner.setdefault(norm_q, []).append(str(item.get("title") or ""))
        flushed_owners: set[str] = set()
        for q_own, digest_titles in by_owner.items():
            if not digest_titles:
                continue
            titles = "、".join(digest_titles[:4])
            digest_al = engine._emit_alert(
                kind="morning_digest",
                level="info",
                title=f"早间夜间摘要（{len(digest_titles)} 项）",
                body=f"夜间安静时段延后通知：{titles}",
                dedup_key=f"morning_digest:{q_own}:{date_type.today().isoformat()}",
                cooldown_sec=43200,
                bypass_budget=True,
                owner_code=q_own,
                media_playing=media_playing,
                user_active=user_active,
                on_hw_frame=on_hw_frame,
            )
            if digest_al:
                emitted.append(digest_al)
                flushed_owners.add(q_own)
                with engine._db_lock, engine.db:
                    engine.db.execute("DELETE FROM pulse_quiet_digest WHERE owner_code=?", (q_own,))
        if flushed_owners:
            engine._quiet_digest = [
                x for x in engine._quiet_digest
                if normalize_owner_code(x.get("owner_code") or "MOSS") not in flushed_owners
            ]

    has_presence_sensor = isinstance(hw_sensors, dict) and "person_present" in hw_sensors and hw_sensors.get("person_present") is not None
    is_away = bool(has_presence_sensor and hw_sensors.get("person_present") is False)
    if has_presence_sensor:
        cur_present = not is_away
        if engine._last_presence is False and cur_present and engine._deferred_alerts:
            queued = list(engine._deferred_alerts)
            engine._deferred_alerts.clear()
            for item in queued:
                # Flush alerts deferred while the user stepped away from the desk
                engine._cooldowns.pop(item["dedup_key"], None)
                flushed = engine._emit_alert(
                    kind=item["kind"], level=item["level"], title=item["title"],
                    body=item["body"], dedup_key=item["dedup_key"], cooldown_sec=item["cooldown_sec"],
                    bypass_budget=True, owner_code=item.get("owner_code", "MOSS"), is_away=False, on_hw_frame=on_hw_frame,
                )
                if flushed:
                    emitted.append(flushed)
        engine._last_presence = cur_present

    # 1. Hardware Thermal / Battery / Memory / Disk Sentinel
    if isinstance(device_sample, dict):
        gpu = device_sample.get("gpu") or {}
        gpu_t = gpu.get("temperature_c")
        if isinstance(gpu_t, (int, float)) and gpu_t >= engine.config["gpu_temp_warn_c"]:
            al = engine._emit_alert(
                kind="thermal_gpu",
                level="crit" if gpu_t >= engine.config["gpu_temp_warn_c"] + 5 else "warn",
                title=f"显卡温度偏高 ({gpu_t:.0f}°C)",
                body=f"{gpu.get('name') or 'GPU'} 当前 {gpu_t:.0f}°C（负载 {gpu.get('percent') or 0:.0f}%），建议检查散热或高负载任务。",
                dedup_key="thermal_gpu",
                cooldown_sec=900,
                bypass_budget=True,
                is_away=is_away,
                media_playing=media_playing,
                user_active=user_active,
                on_hw_frame=on_hw_frame,
            )
            if al:
                emitted.append(al)

        cpu = device_sample.get("cpu") or {}
        cpu_t = cpu.get("temperature_c")
        if isinstance(cpu_t, (int, float)) and cpu_t >= engine.config["cpu_temp_warn_c"]:
            al = engine._emit_alert(
                kind="thermal_cpu",
                level="crit" if cpu_t >= engine.config["cpu_temp_warn_c"] + 5 else "warn",
                title=f"处理器温度偏高 ({cpu_t:.0f}°C)",
                body=f"CPU 当前 {cpu_t:.0f}°C，注意散热风道与后台占用。",
                dedup_key="thermal_cpu",
                cooldown_sec=900,
                bypass_budget=True,
                is_away=is_away,
                media_playing=media_playing,
                user_active=user_active,
                on_hw_frame=on_hw_frame,
            )
            if al:
                emitted.append(al)

        bat = device_sample.get("battery") or {}
        if bat.get("present") is True and bat.get("ac") is False and isinstance(bat.get("percent"), (int, float)):
            if bat["percent"] <= engine.config["battery_low_pct"]:
                al = engine._emit_alert(
                    kind="battery_low",
                    level="crit" if bat["percent"] <= 10 else "warn",
                    title=f"低电量提醒 ({bat['percent']:.0f}%)",
                    body="当前使用电池供电且电量偏低，建议及时接通电源以免中断本机任务。",
                    dedup_key="battery_low",
                    cooldown_sec=900,
                    bypass_budget=True,
                    is_away=is_away,
                    on_hw_frame=on_hw_frame,
                )
                if al:
                    emitted.append(al)

        mem = device_sample.get("memory") or {}
        if isinstance(mem.get("available"), (int, float)) and mem["available"] / gib < engine.config["ram_low_gib"]:
            avail_g = mem["available"] / gib
            al = engine._emit_alert(
                kind="ram_low",
                level="warn",
                title=f"可用内存吃紧 ({avail_g:.1f} GiB)",
                body="本机剩余内存低于阈值，建议清理占用进程以保持语音与模型流畅。",
                dedup_key="ram_low",
                cooldown_sec=1200,
                is_away=is_away,
                media_playing=media_playing,
                user_active=user_active,
                on_hw_frame=on_hw_frame,
            )
            if al:
                emitted.append(al)

        disk = device_sample.get("disk") or {}
        if isinstance(disk.get("free"), (int, float)) and disk["free"] / gib < engine.config["disk_low_gib"]:
            free_g = disk["free"] / gib
            al = engine._emit_alert(
                kind="disk_low",
                level="warn",
                title=f"系统盘余量不足 ({free_g:.1f} GiB)",
                body=f"磁盘 {disk.get('drive') or 'C:'} 仅剩 {free_g:.1f} GiB，注意及时清理缓存或归档大文件。",
                dedup_key="disk_low",
                cooldown_sec=3600,
                is_away=is_away,
                media_playing=media_playing,
                user_active=user_active,
                on_hw_frame=on_hw_frame,
            )
            if al:
                emitted.append(al)

    # 2. Upcoming Local Calendar Event Sentinel (next N minutes) + Weather Commute Causality
    now_local = datetime_type.now().astimezone()
    lead = timedelta(minutes=int(engine.config["calendar_lead_minutes"]))
    win_start = int(now_local.timestamp())
    win_end = int((now_local + lead).timestamp())
    try:
        with engine._db_lock:
            events = event_lookup(engine.db, {"start": win_start, "end": win_end, "detail": "即将开始"})
    except Exception:
        events = []
    for ev in events:
        ev_id = ev.get("operation_id") or ev.get("id") or ""
        start_epoch = ev.get("start") if ev.get("start") is not None else ev.get("start_at")
        if start_epoch is None:
            continue
        ev_key = f"cal:{ev_id}:{start_epoch}"
        with engine._db_lock:
            already = engine.db.execute("SELECT 1 FROM proactive_notified WHERE key=?", (ev_key,)).fetchone()
        if already:
            continue
        start_dt = datetime_type.fromtimestamp(start_epoch).astimezone()
        mins_left = max(1, int(round((start_dt - now_local).total_seconds() / 60)))
        al = engine._emit_alert(
            kind="calendar_upcoming",
            level="info",
            title=f"日程即将开始（约 {mins_left} 分钟后）",
            body=f"{start_dt.strftime('%H:%M')} · {ev.get('title') or '未命名日程'}",
            dedup_key=ev_key,
            cooldown_sec=86400,
            bypass_budget=True,
            is_away=is_away,
            media_playing=media_playing,
            user_active=user_active,
            on_hw_frame=on_hw_frame,
        )
        if al:
            with engine._db_lock, engine.db:
                engine.db.execute("INSERT OR IGNORE INTO proactive_notified(key, notified_at) VALUES (?, ?)", (ev_key, now_iso()))
            emitted.append(al)

    # 3. Causal Cross-Signal: Precipitation Weather + Today Calendar Event
    if isinstance(weather_sample, dict) and weather_sample:
        w_desc = str(weather_sample.get("weather") or weather_sample.get("condition") or weather_sample.get("summary") or "")
        if any(k in w_desc for k in ("雨", "雪", "雷")):
            today_end = int(datetime_type.combine(now_local.date() + timedelta(days=1), dt_time.min).astimezone().timestamp())
            commute_end = max(today_end, win_start + 6 * 3600)
            try:
                with engine._db_lock:
                    rem_today = event_lookup(engine.db, {"start": win_start, "end": commute_end, "detail": "今日"})
            except Exception:
                rem_today = []
            if rem_today:
                first = rem_today[0]
                first_ev = first.get("title") or "今日日程"
                first_start = first.get("start") or first.get("start_at") or win_start
                ev_date = datetime_type.fromtimestamp(first_start, tz=timezone.utc).astimezone().date().isoformat()
                ev_id = first.get("operation_id") or first.get("id") or ev_date
                w_key = f"weather_commute:{ev_date}:{ev_id}"
                with engine._db_lock:
                    w_already = engine.db.execute("SELECT 1 FROM proactive_notified WHERE key=?", (w_key,)).fetchone()
                if not w_already:
                    al = engine._emit_alert(
                        kind="weather_commute",
                        level="info",
                        title="恶劣天气出行提示",
                        body=f"当前天气「{w_desc[:24]}」，今日尚有「{first_ev[:24]}」日程，出门请带伞并留足路途时间。",
                        dedup_key=w_key,
                        cooldown_sec=43200,
                        bypass_budget=True,
                        is_away=is_away,
                        media_playing=media_playing,
                        user_active=user_active,
                        on_hw_frame=on_hw_frame,
                    )
                    if al:
                        with engine._db_lock, engine.db:
                            engine.db.execute("INSERT OR IGNORE INTO proactive_notified(key, notified_at) VALUES (?, ?)", (w_key, now_iso()))
                        emitted.append(al)

    return emitted
