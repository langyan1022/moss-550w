"""Productivity Brain tool handlers: timers, local calendar, notes, and recurring tasks."""
from __future__ import annotations

from datetime import date, datetime, time as dt_time, timedelta
import re
from time import time as epoch_now
from typing import TYPE_CHECKING
from uuid import uuid4

from assistant_notes import NoteUpdate
from assistant_timers import DURATION as TIMER_DURATION, duration_seconds
from brain.math_date_tools import _parse_brain_datetime, _parse_iso_date, _safe_int
from local_calendar import (
    _slot as calendar_slot,
    apply_mutation as apply_calendar_mutation,
    calendar_event_snapshot,
    calendar_list_reply,
    calendar_reply,
    create_event as create_calendar_db_event,
    list_events,
)
from tool_result import ToolResult

if TYPE_CHECKING:
    from brain.handlers import BrainTurnContext


def _resolve_timer_id(moss, kw: str, chat_id: str, action_name: str) -> tuple[int, str | None]:
    """Match a pending timer by exact or fuzzy label, disambiguating by chat_id."""
    snap = moss.timers.snapshot()
    exact = [it for it in snap if it.get("label") == kw]
    fuzzy = exact or [it for it in snap if kw.casefold() in str(it.get("label") or "").casefold()]
    if len(fuzzy) == 1:
        return int(fuzzy[0]["id"]), None
    if len(fuzzy) > 1:
        same_chat = [it for it in fuzzy if it.get("chat_id") == chat_id]
        if len(same_chat) == 1:
            return int(same_chat[0]["id"]), None
        desc = "、".join(f"{it['id']} 号「{it['label']}」" for it in fuzzy[:5])
        return 0, f"匹配到多个待处理提醒（{desc}），请按编号调用 {action_name}。"
    return 0, None


async def _h_list_timers(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能读取主机个人待办提醒。")
    return ctx.moss.timers.execute({"action": "list"})


async def _h_create_timer(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能修改主机个人待办提醒。")
    mins = args.get("minutes")
    label = str(args.get("label") or "").strip()
    if isinstance(mins, bool) or not isinstance(mins, (int, float)) or not 0.5 <= mins <= 1440 or not label:
        return ToolResult.invalid("创建提醒需要有效的分钟数（0.5-1440）和提醒内容。")
    sec = int(round(mins * 60))
    moss = ctx.moss
    with moss.db:
        reply_t = moss.timers.execute(
            {"action": "create", "label": label[:80], "seconds": sec},
            chat_id=ctx.turn["chat_id"], turn_id=ctx.turn["id"],
        )
        moss.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
    moss._notify()
    await moss.sync_reminders()
    return reply_t


async def _h_reschedule_timer(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能修改主机个人待办提醒。")
    moss = ctx.moss
    tid = _safe_int(args.get("timer_id"), 0)
    kw = str(args.get("keyword") or "").strip()
    delay_mins = args.get("delay_minutes")
    new_time = str(args.get("new_time") or "").strip()
    if delay_mins is None and not new_time:
        return ToolResult.invalid("改期提醒需要提供 delay_minutes（偏移分钟数）或 new_time（新的提醒时间）。")
    if tid <= 0 and kw:
        tid, err = _resolve_timer_id(moss, kw, ctx.turn["chat_id"], "reschedule_timer")
        if err:
            return ToolResult.soft_error(err, target=kw)
    intent_r = {
        "action": "reschedule", "all": False, "id": tid if tid > 0 else None,
        "latest": tid <= 0 and not kw, "next": False, "label": "" if tid > 0 else kw,
    }
    if isinstance(delay_mins, (int, float)) and delay_mins != 0:
        intent_r["shift_seconds"] = int(round(float(delay_mins) * 60))
    else:
        rel_m = re.fullmatch(rf"(?P<delay>{TIMER_DURATION})(?:之?后|以后)", new_time)
        if rel_m:
            intent_r["seconds"] = duration_seconds(rel_m["delay"])
        else:
            try:
                dt_new = _parse_brain_datetime(new_time)
            except ValueError as exc:
                return ToolResult.invalid(str(exc))
            intent_r.update(day=dt_new.date().isoformat(), hour=dt_new.hour, minute=dt_new.minute, day_offset=0)
    with moss.db:
        reply_r = moss.timers.execute(intent_r, chat_id=ctx.turn["chat_id"], turn_id=ctx.turn["id"])
        moss.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
    moss._notify()
    await moss.sync_reminders()
    return reply_r


async def _h_cancel_timer(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能取消主机个人待办提醒。")
    moss = ctx.moss
    tid = _safe_int(args.get("timer_id"), 0)
    kw = str(args.get("keyword") or "").strip()
    if tid <= 0 and kw:
        tid, err = _resolve_timer_id(moss, kw, ctx.turn["chat_id"], "cancel_timer")
        if err:
            return ToolResult.soft_error(err, target=kw)
    intent_c = {
        "action": "cancel", "all": False, "id": tid if tid > 0 else None,
        "latest": tid <= 0 and not kw, "next": False, "label": "" if tid > 0 else kw,
    }
    with moss.db:
        reply_c = moss.timers.execute(intent_c, chat_id=ctx.turn["chat_id"], turn_id=ctx.turn["id"])
        moss.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
    moss._notify()
    await moss.sync_reminders()
    return reply_c


def _find_future_calendar_event(moss, kw: str, date_filter: str) -> tuple[dict | None, ToolResult | None]:
    """Locate a single upcoming calendar event by keyword and optional ISO date filter."""
    now_ts = int(epoch_now())
    if date_filter:
        try:
            d_target = _parse_iso_date(date_filter)
        except Exception as exc:
            return None, ToolResult.invalid(f"日期过滤格式无效：{exc}", target=kw)
        win_start = int(datetime.combine(d_target, dt_time.min).astimezone().timestamp())
        win_end = int(datetime.combine(d_target + timedelta(days=1), dt_time.min).astimezone().timestamp())
        rows = moss.db.execute(
            "SELECT operation_id, title, start, end, slot FROM calendar_events "
            "WHERE end > ? AND start < ? AND end > ? ORDER BY start",
            (now_ts, win_end, win_start),
        ).fetchall()
    else:
        rows = moss.db.execute(
            "SELECT operation_id, title, start, end, slot FROM calendar_events WHERE end > ? ORDER BY start LIMIT 50",
            (now_ts,),
        ).fetchall()
    exact = [r for r in rows if r[1].casefold() == kw.casefold()]
    matched = exact or [r for r in rows if kw.casefold() in r[1].casefold()]
    if not matched:
        if date_filter:
            all_future = moss.db.execute(
                "SELECT operation_id, title, start, end, slot FROM calendar_events WHERE end > ? ORDER BY start LIMIT 50",
                (now_ts,),
            ).fetchall()
            alt = [r for r in all_future if r[1].casefold() == kw.casefold()] or [
                r for r in all_future if kw.casefold() in r[1].casefold()
            ]
            if alt:
                listing = "；".join(
                    f"「{r[1]}」（{datetime.fromtimestamp(r[2]).strftime('%Y-%m-%d %H:%M')}-{datetime.fromtimestamp(r[3]).strftime('%H:%M')}）"
                    for r in alt[:3]
                )
                return None, ToolResult.soft_error(
                    f"{date_filter} 当天未找到「{kw}」，但未来日程中存在：{listing}。如需操作它，请省略 date 或传入准确日期后重试。",
                    target=kw,
                )
        return None, ToolResult.soft_error(f"没有找到尚未结束且包含「{kw}」的本机日程。", target=kw)
    if len(matched) > 1:
        listing = "；".join(f"「{r[1]}」（{r[4]}）" for r in matched[:5])
        return None, ToolResult.soft_error(f"找到多条匹配「{kw}」的日程（{listing}），请补充具体日期。", target=kw)
    snap = calendar_event_snapshot(moss.db, matched[0][0])
    if not snap:
        return None, ToolResult.soft_error(f"日程「{kw}」已不存在。", target=kw)
    return snap, None


async def _h_query_calendar(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能读取主机个人日程。")
    day_key = str(args.get("day") or "today")
    today_d = date.today()
    if day_key == "this_week":
        start_d = today_d - timedelta(days=today_d.weekday())
        end_d = start_d + timedelta(days=7)
        detail = f"本周（{start_d.isoformat()} 至 {(end_d - timedelta(days=1)).isoformat()}）"
    elif day_key == "next_week":
        start_d = today_d - timedelta(days=today_d.weekday()) + timedelta(days=7)
        end_d = start_d + timedelta(days=7)
        detail = f"下周（{start_d.isoformat()} 至 {(end_d - timedelta(days=1)).isoformat()}）"
    elif day_key == "next_7_days":
        start_d = today_d
        end_d = today_d + timedelta(days=7)
        detail = f"未来 7 天（{start_d.isoformat()} 至 {(end_d - timedelta(days=1)).isoformat()}）"
    else:
        offset = {"today": 0, "tomorrow": 1, "day_after_tomorrow": 2}.get(day_key, 0)
        label = {"today": "今天", "tomorrow": "明天", "day_after_tomorrow": "后天"}.get(day_key, "今天")
        start_d = today_d + timedelta(days=offset)
        end_d = start_d + timedelta(days=1)
        detail = f"{label}（{start_d.isoformat()}）"
    start_ts = int(datetime.combine(start_d, dt_time.min).astimezone().timestamp())
    end_ts = int(datetime.combine(end_d, dt_time.min).astimezone().timestamp())
    intent_cal = {"start": start_ts, "end": end_ts, "detail": detail}
    events = list_events(ctx.moss.db, intent_cal)
    make_result = ToolResult.success if events else ToolResult.soft_error
    return make_result(calendar_list_reply(intent_cal, events), target=detail)


async def _h_create_calendar_event(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能修改主机个人日程。")
    moss = ctx.moss
    title_c = str(args.get("title") or "").strip().strip("「」《》\"'")
    start_raw = str(args.get("start_time") or "").strip()
    end_raw = str(args.get("end_time") or "").strip()
    if not title_c or len(title_c) > 100:
        return ToolResult.invalid("请提供 1 至 100 字的日程名称。")
    try:
        start_dt = _parse_brain_datetime(start_raw)
        end_dt = _parse_brain_datetime(end_raw, reference_date=start_dt.date())
    except ValueError as exc:
        return ToolResult.invalid(f"日程时间格式有误：{exc}")
    if end_dt <= start_dt:
        return ToolResult.invalid("日程结束时间必须晚于开始时间。")
    start_ts, end_ts = int(start_dt.timestamp()), int(end_dt.timestamp())
    if start_ts <= epoch_now():
        return ToolResult.invalid("日程开始时间已过去，请提供未来的起止时间。")
    slot = calendar_slot(start_dt, end_dt)
    overlaps = [
        ev for ev in list_events(moss.db, {"start": start_ts, "end": end_ts})
        if not (ev["title"] == title_c and ev["start"] == start_ts and ev["end"] == end_ts)
    ]
    intent_add = {"action": "calendar_create", "title": title_c, "start": start_ts, "end": end_ts, "slot": slot}
    operation_id = uuid4().hex
    try:
        receipt = create_calendar_db_event(moss.db, operation_id, intent_add)
    except ValueError as exc:
        return ToolResult.failed(f"创建日程失败：{exc}", target=title_c)
    with moss.db:
        moss.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
    moss.sync_calendar_sag(receipt)
    moss._notify()
    msg = calendar_reply(receipt)
    if overlaps:
        conflict_desc = "；".join(f"「{ev['title']}」（{ev['slot']}）" for ev in overlaps[:3])
        msg += f" 注意：该时段与已有日程存在时间冲突：{conflict_desc}。"
    make_result = ToolResult.noop if receipt["operation_id"] != operation_id else ToolResult.success
    return make_result(msg, target=title_c)


async def _h_reschedule_calendar_event(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能修改主机个人日程。")
    moss = ctx.moss
    kw = str(args.get("keyword") or "").strip().strip("「」《》\"'")
    if not kw:
        return ToolResult.invalid("请提供要改期的日程名称或关键词。")
    try:
        start_dt = _parse_brain_datetime(str(args.get("new_start_time") or "").strip())
        end_dt = _parse_brain_datetime(str(args.get("new_end_time") or "").strip(), reference_date=start_dt.date())
    except ValueError as exc:
        return ToolResult.invalid(f"新日程时间格式有误：{exc}")
    if end_dt <= start_dt:
        return ToolResult.invalid("新结束时间必须晚于新开始时间。")
    start_ts, end_ts = int(start_dt.timestamp()), int(end_dt.timestamp())
    if start_ts <= epoch_now():
        return ToolResult.invalid("新日程开始时间已过去，请提供未来的起止时间。")
    snap, err = _find_future_calendar_event(moss, kw, str(args.get("date") or "").strip())
    if err or not snap:
        return err or ToolResult.soft_error("未找到目标日程。", target=kw)
    new_slot = calendar_slot(start_dt, end_dt)
    try:
        receipt = apply_calendar_mutation(
            moss.db,
            uuid4().hex,
            {"action": "calendar_reschedule", "before": snap, "after": {"start": start_ts, "end": end_ts, "slot": new_slot}},
        )
    except ValueError as exc:
        return ToolResult.failed(f"改期日程失败：{exc}", target=kw)
    with moss.db:
        moss.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
    moss.sync_calendar_sag(receipt)
    moss._notify()
    return ToolResult.success(calendar_reply(receipt), target=snap["title"])


async def _h_cancel_calendar_event(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能修改主机个人日程。")
    moss = ctx.moss
    kw = str(args.get("keyword") or "").strip().strip("「」《》\"'")
    if not kw:
        return ToolResult.invalid("请提供要取消的日程名称或关键词。")
    snap, err = _find_future_calendar_event(moss, kw, str(args.get("date") or "").strip())
    if err or not snap:
        return err or ToolResult.soft_error(f"日程「{kw}」已不存在。", target=kw)
    try:
        receipt = apply_calendar_mutation(moss.db, uuid4().hex, {"action": "calendar_cancel", "before": snap})
    except ValueError as exc:
        return ToolResult.failed(f"取消日程失败：{exc}", target=kw)
    with moss.db:
        moss.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
    moss.sync_calendar_sag({**receipt, "action": "calendar_cancel"})
    moss._notify()
    return ToolResult.success(calendar_reply(receipt), target=snap["title"])


async def _h_save_note(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能写入主机便签。")
    moss = ctx.moss
    note_text = str(args.get("text") or "").strip()
    if not note_text or len(note_text) > 1200:
        return ToolResult.invalid("便签正文需在 1 至 1200 字之间。")
    with moss.db:
        created = moss.notes.add(note_text)
        moss.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
    moss.sync_note_sag(created, archived=False)
    moss._notify()
    return ToolResult.success(f"已记入本机便签（#{created['id']}）并同步至 SAG 知识库：{created['text'][:80]}", target=str(created["id"]))


async def _h_search_notes(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner or ctx.ignore_memory:
        return ToolResult.denied("本轮不读取主机个人便签。")
    q = str(args.get("query") or "").strip()
    items = ctx.moss.notes.page(q, archived=False, before=0, limit=8).get("items") or []
    if not items:
        return ToolResult.soft_error(f"便签里没有找到包含「{q}」的记录。" if q else "目前还没有保存任何便签。", target=q)
    return ToolResult.success("\n".join(f"#{n['id']} {n['text']}" for n in items), target=q)


async def _h_manage_note(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能修改主机便签。")
    moss = ctx.moss
    act = str(args.get("action") or "").strip()
    nid = _safe_int(args.get("note_id"), 0)
    new_text = args.get("text")
    if nid <= 0 or act not in {"edit", "archive", "restore"}:
        return ToolResult.invalid("请提供有效的便签编号与操作类型（edit/archive/restore）。")
    try:
        cur_note = moss.notes.get(nid)
        op = NoteUpdate(
            version=cur_note["version"], action=act,
            text=str(new_text).strip() if act == "edit" and new_text is not None else None,
        )
        with moss.db:
            updated_note = moss.notes.update(nid, op)
            moss.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
        moss.sync_note_sag(updated_note, archived=(act == "archive"))
        moss._notify()
        verb = {"edit": "已更新", "archive": "已归档", "restore": "已恢复"}[act]
        return ToolResult.success(f"{verb}便签 #{updated_note['id']}：{updated_note['text'][:80]}", target=str(nid))
    except Exception as exc:
        return ToolResult.failed(f"操作便签失败：{exc}", target=str(nid))


async def _h_create_recurring_task(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能创建周期任务。")
    task = ctx.moss.routines.create_task(
        name=str(args.get("name") or ""),
        schedule=str(args.get("schedule") or ""),
        action_kind=str(args.get("action_kind") or "reminder"),
        payload=str(args.get("payload") or ""),
    )
    return ToolResult.success(f"已创建周期例行任务 #{task['id']}「{task['name']}」，计划：{task['schedule_label']}（类型：{task['action_kind']}）。", target=str(task["id"]))


async def _h_list_recurring_tasks(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能读取主机周期任务。")
    items = ctx.moss.routines.list_tasks()
    if not items:
        return ToolResult.soft_error("当前还没有设置任何周期例行任务。")
    lines = [
        f"- #{t['id']} {t['name']}｜{t['schedule_label']}｜{'启用' if t['enabled'] else '暂停'}"
        + (f"｜上次执行 {t['last_run_at']}" if t.get("last_run_at") else "")
        for t in items[:15]
    ]
    return ToolResult.success(f"当前共有 {len(items)} 条周期例行任务：\n" + "\n".join(lines))


async def _h_delete_recurring_task(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能删除周期任务。")
    target = str(args.get("target") or "")
    removed = ctx.moss.routines.delete_task(target)
    if not removed:
        return ToolResult.soft_error("未找到匹配的周期例行任务。", target=target)
    return ToolResult.success(f"已删除周期例行任务 #{removed['id']}「{removed['name']}」（{removed['schedule_label']}）。", target=str(removed["id"]))
