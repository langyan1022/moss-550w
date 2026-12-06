"""Memory, turn recall, RSI, SAG knowledge, briefing, world model, jobs, widgets, and skills handlers."""
from __future__ import annotations

import asyncio
import json
import re
from typing import TYPE_CHECKING

from brain.handler_core import _device_cache
from brain.math_date_tools import _safe_int
from brain.registry import TOOL_BY_NAME, scheduled_tool_action_allowed, ab as _ab
from brain.web_tools import run_web_search
from cognitive_utils import SAG_PUBLIC_SOURCES
from device_status import GIB
from holojarvis_runtime.brain import RUNTIME_TOOL_UNLOCK
from local_overview import local_clock_reply
from memory_store import find_memory, remove_memory, save_memory, select_memories
from sag_sources import add_knowledge_folder, ingest_url_to_sag, sync_all_knowledge_folders, sync_knowledge_folder
from tool_result import ToolResult
from wireframe_catalog import extract_wireframes_from_sag_hits, merge_wireframe_items

if TYPE_CHECKING:
    from brain.handlers import BrainTurnContext


_SAFE_SKILL_UNLOCK_ALLOWLIST = frozenset({
    "get_time", "get_volume", "get_device_status", "get_weather",
    "get_news_headlines", "web_search", "fetch_web_page",
    "calculate_math", "calculate_date", "list_local_directory", "read_local_file",
    "play_song", "list_media_catalog", "set_music_sleep_timer",
    "list_timers", "query_calendar", "search_notes", "search_knowledge",
    "search_user_memory", "get_situational_briefing", "consolidate_world_model",
    "review_self_lessons", "ha_list_devices", "ha_control_device",
    "list_recurring_tasks", "render_fui_widget", "list_capabilities",
})
_PRIVATE_SKILL_TOOLS = frozenset({"search_notes", "search_user_memory"})


async def _h_save_user_memory(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if ctx.ignore_memory:
        return ToolResult.denied("本轮要求不使用个人记忆，未写入长期记忆。")
    moss = ctx.moss
    fact = str(args.get("fact") or "").strip()
    replace_kw = str(args.get("replace_keyword") or "").strip()
    if len(fact) < 2 or len(fact) > 160:
        return ToolResult.invalid("长期记忆内容需在 2 至 160 字之间。")
    retired_texts = []
    retired_ids = []
    before_map = {m["id"]: m["text"] for m in moss.list_memories(ctx.turn_owner)}
    if replace_kw:
        for mid_old, mtext_old in before_map.items():
            if replace_kw.casefold() in mtext_old.casefold() and mtext_old.strip() != fact:
                retired_ids.append(mid_old)
                retired_texts.append(mtext_old)
    with moss.db:
        for old_id in retired_ids:
            remove_memory(moss.db, old_id, owner_code=ctx.turn_owner)
        key, change = save_memory(moss.db, fact, source="chat", chat=ctx.turn["chat_id"], turn=ctx.turn["id"], owner_code=ctx.turn_owner)
        moss.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
    saved_mem = find_memory(moss.db, key, owner_code=ctx.turn_owner)
    try:
        for old_id in retired_ids:
            moss.cascade_forget_memory(old_id, before_map.get(old_id, ""), extra_keyword=replace_kw, owner_code=ctx.turn_owner)
        if change == "updated" and key in before_map and before_map[key].strip() != fact:
            moss.cascade_forget_memory(key, before_map[key], extra_keyword=replace_kw, owner_code=ctx.turn_owner)
        moss.sag.upsert_event(
            content=saved_mem["text"], title=f"长期记忆 {saved_mem['text'][:32]}",
            source="memory", source_ref=f"memory:{key}", importance=1.25, pointer_ref=f"memory:{key}",
            owner_code=ctx.turn_owner,
        )
        soul = getattr(moss, "soul", None)
        if soul is not None:
            soul.sync_memories_to_sag_and_profile(owner_code=ctx.turn_owner)
    except Exception:
        pass
    moss._notify(ctx.turn_owner)
    await moss._sync_index(owner_code=ctx.turn_owner)
    cur_row = moss._get(ctx.turn["id"])
    mv = dict(cur_row.get("_memory_versions") or {})
    mids = list(cur_row.get("memory_ids") or [])
    for old_id in retired_ids:
        mv.pop(old_id, None)
        if old_id in mids:
            mids = [x for x in mids if x != old_id]
    if saved_mem:
        mv[key] = saved_mem.get("updated_at") or saved_mem.get("created_at")
        if key not in mids:
            mids.append(key)
        moss._update(cur_row, _memory_versions=mv, memory_ids=mids)
    verb = {"created": "已写入长期记忆", "updated": "已更新长期记忆", "unchanged": "长期记忆已存在"}[change]
    if retired_texts:
        replaced_desc = "；".join(f"「{t}」" for t in retired_texts[:3])
        return ToolResult.success(f"{verb}：{saved_mem['text']}（同时已移除旧记忆：{replaced_desc}）", target=key)
    make_result = ToolResult.noop if change == "unchanged" else ToolResult.success
    return make_result(f"{verb}：{saved_mem['text']}", target=key)


async def _h_forget_user_memory(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if ctx.ignore_memory:
        return ToolResult.denied("本轮要求忽略个人记忆，未修改长期记忆。")
    moss = ctx.moss
    kw = str(args.get("keyword") or "").strip()
    if len(kw) < 1:
        return ToolResult.invalid("请提供要遗忘的记忆关键词。")
    all_mems = moss.list_memories(ctx.turn_owner)
    matched = [m for m in all_mems if kw.casefold() in m["text"].casefold()]
    if not matched:
        terms = [tok.casefold() for tok in re.findall(r"[\u4e00-\u9fff]{2,}|[A-Za-z0-9]{2,}", kw)]
        if terms:
            matched = [m for m in all_mems if all(tok in m["text"].casefold() for tok in terms)]
    if not matched:
        return ToolResult.soft_error(f"长期记忆中没有找到包含「{kw}」的条目。", target=kw)
    if len(matched) > 3:
        preview = "；".join(f"「{m['text'][:40]}」" for m in matched[:5])
        return ToolResult.soft_error(f"关键词「{kw}」匹配到 {len(matched)} 条长期记忆（{preview}），请给出更具体的关键词避免误删。", target=kw)
    with moss.db:
        for item in matched:
            remove_memory(moss.db, item["id"], owner_code=ctx.turn_owner)
        moss.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
    for item in matched:
        moss.cascade_forget_memory(item["id"], item["text"], extra_keyword=kw, owner_code=ctx.turn_owner)
    moss._notify(ctx.turn_owner)
    await moss._sync_index(owner_code=ctx.turn_owner)
    cur_row = moss._get(ctx.turn["id"])
    mv = dict(cur_row.get("_memory_versions") or {})
    mids = list(cur_row.get("memory_ids") or [])
    del_ids = {item["id"] for item in matched}
    if del_ids.intersection(mv) or del_ids.intersection(mids):
        for did in del_ids:
            mv.pop(did, None)
        mids = [x for x in mids if x not in del_ids]
        moss._update(cur_row, _memory_versions=mv, memory_ids=mids)
    removed_desc = "；".join(f"「{item['text']}」" for item in matched)
    return ToolResult.success(f"已从长期记忆和知识库彻底删除 {len(matched)} 条记录：{removed_desc}", target=kw)


async def _h_search_user_memory(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if ctx.ignore_memory or not ctx.allow_own_personal:
        return ToolResult.denied("本轮未授权检索个人记忆。")
    q = str(args.get("query") or "").strip()
    all_mems = ctx.moss.list_memories(ctx.turn_owner)
    matched = select_memories(q, all_mems) if q else all_mems
    lines = [f"- [固定记忆] {m['text']}" for m in matched[:10]]
    soul = getattr(ctx.moss, "soul", None)
    if soul is not None:
        q_low = q.casefold()
        for tr in soul.list_profile(limit=24, owner_code=ctx.turn_owner):
            if tr.get("source") == "memory_mirror":
                continue
            if not q or q_low in tr["key"].casefold() or q_low in tr["value"].casefold() or q_low in tr["category"].casefold():
                lines.append(f"- [用户画像:{tr['category']}] {tr['key']} = {tr['value']}")
    if not lines:
        return ToolResult.soft_error(f"长期记忆与用户画像中没有与「{q}」相关的记录。" if q else "当前还没有保存任何长期记忆或用户画像。", target=q)
    return ToolResult.success("\n".join(lines[:16]), target=q)


async def _h_recall_turn_context(ctx: BrainTurnContext, args: dict) -> ToolResult:
    moss = ctx.moss
    ptr = str(args.get("pointer") or "").strip()
    if not ptr:
        return ToolResult.invalid("请提供来源指针，例如 turn:a1b2c3d4 或 E#12。")
    m_ev = re.fullmatch(r"E#?(\d{1,9})|#(\d{1,9})", ptr, re.I)
    if m_ev:
        eid = int(m_ev.group(1) or m_ev.group(2))
        row = moss.db.execute(
            "SELECT id, source, title, content, updated_at, pointer_ref, COALESCE(owner_code, 'MOSS') FROM sag_events WHERE id=?",
            (eid,),
        ).fetchone()
        if not row:
            return ToolResult.soft_error(f"未找到知识条目 E#{eid}。", target=ptr)
        row_owner = moss.normalize_owner(row[6])
        allowed_owner = (
            row_owner == ctx.turn_owner
            or (ctx.turn_owner != moss.DEFAULT_OWNER and row_owner == moss.DEFAULT_OWNER and row[1] in SAG_PUBLIC_SOURCES)
        )
        if not allowed_owner:
            return ToolResult.denied(f"未找到知识条目 E#{eid}。", target=ptr)
        if row[1] not in SAG_PUBLIC_SOURCES:
            if row_owner != ctx.turn_owner or ctx.ignore_memory or not ctx.allow_own_personal:
                return ToolResult.denied("本轮不读取私人记忆详情。", target=ptr)
        return ToolResult.success(f"[E#{row[0]}/{row[1]} {row[4]}] {row[2]}\n原文：{row[3]}", target=ptr)
    if ctx.ignore_memory:
        return ToolResult.denied("本轮不回查历史私人对话原文。", target=ptr)
    tid_prefix = re.sub(r"^turn[:#]?", "", ptr, flags=re.I).strip()
    if not re.fullmatch(r"[a-f0-9]{4,32}", tid_prefix, re.I):
        return ToolResult.invalid(f"指针格式无效：{ptr}", target=ptr)
    esc = tid_prefix.lower().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    rows = moss.db.execute(
        "SELECT t.id, t.doc FROM turns t LEFT JOIN chats c ON c.id = t.chat_id "
        "WHERE t.id LIKE ? ESCAPE '\\' AND COALESCE(c.owner_code, 'MOSS')=? ORDER BY t.rowid DESC LIMIT 2",
        (esc + "%", ctx.turn_owner),
    ).fetchall()
    if not rows:
        return ToolResult.soft_error(f"未找到前缀为 {tid_prefix} 的历史对话。", target=ptr)
    out = []
    for tid, raw_doc in rows:
        doc = json.loads(raw_doc)
        out.append(f"[turn:{tid[:8]} {doc.get('created_at', '')}]\n问：{doc.get('user', '')}\n答：{doc.get('reply', '')}")
    return ToolResult.success("\n---\n".join(out), target=ptr)


async def _h_record_self_lesson(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，未修改系统级经验准则。")
    moss = ctx.moss
    action, lesson = moss.rsi.promote_lesson(
        scope=str(args.get("scope") or "fact"),
        trigger=str(args.get("trigger") or ctx.text[:48]),
        rule=str(args.get("rule") or ""),
        mistake=str(args.get("mistake") or ""),
        confidence=0.86,
        source="explicit_teach",
        source_turn_id=ctx.turn["id"],
    )
    if lesson:
        moss.rsi.record_episode(
            chat_id=ctx.turn["chat_id"],
            failed_turn=ctx.earlier if isinstance(ctx.earlier, dict) else None,
            correction_turn=ctx.turn,
            user_prompt=str((ctx.earlier or {}).get("user") or ctx.text),
            rejected_reply=str((ctx.earlier or {}).get("reply") or ""),
            user_correction=ctx.text,
            chosen_reply="",
            signal_type="explicit_teach",
            lesson_id=lesson["id"],
            verified=False,
        )
        verb = "新增" if action == "added" else "合并强化"
        try:
            moss.sag.upsert_event(
                content=f"触发：{lesson['trigger']}；规则：{lesson['rule']}",
                title=f"RSI规则 L#{lesson['id']} [{lesson['scope']}]",
                source="rsi",
                source_ref=f"rsi:{lesson['id']}",
            )
        except Exception:
            pass
        return ToolResult.success(f"已通过 RSI 校验并{verb}经验 L#{lesson['id']}（{lesson['scope']}）：{lesson['rule']}", target=str(lesson["id"]))
    return ToolResult.soft_error(f"该条候选经验未通过校验（{action}），未写入长期规则。")


async def _h_review_self_lessons(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能查看或修改管理员级自我迭代经验。")
    if ctx.turn.get("_scheduled_readonly") and not scheduled_tool_action_allowed("review_self_lessons", args):
        return ToolResult.denied("后台定时任务只允许查看自我迭代经验。")
    moss = ctx.moss
    act = str(args.get("action") or "list")
    if act == "iterate":
        cyc = await moss.run_rsi_cycle(trigger="assistant_tool")
        return ToolResult.success(cyc["summary"], target=str(cyc.get("cycle_id") or act))
    if act == "retire":
        lid = _safe_int(args.get("lesson_id"), 0)
        if lid <= 0:
            return ToolResult.invalid(f"未找到生效中的经验规则 L#{lid}。", target=str(lid))
        if moss.rsi.retire_lesson(lid, reason="user_requested"):
            return ToolResult.success(f"已淘汰经验规则 L#{lid}。", target=str(lid))
        return ToolResult.soft_error(f"未找到生效中的经验规则 L#{lid}。", target=str(lid))
    snap = moss.rsi.status_snapshot()
    if not snap["lessons"]:
        return ToolResult.soft_error(
            f"当前尚未沉淀生效的自我迭代经验（已淘汰 {snap['retired_count']} 条，"
            f"已采集 DPO 样本 {snap['dpo_export_count']} 条）。当你在对话中纠正我或教我习惯时，我会自动提炼并验证入库。"
        )
    lines = [
        f"当前生效 RSI 经验 {snap['active_count']} 条（已淘汰 {snap['retired_count']} 条，"
        f"累计采集 {snap['episode_count']} 条纠错样本，DPO 导出 {snap['dpo_export_count']} 条）："
    ]
    for item in snap["lessons"][:10]:
        lines.append(f"- L#{item['id']} [{item['scope']} 置信{item['confidence']:.2f} 命中{item['applied_count']}次] {item['rule']}")
    return ToolResult.success("\n".join(lines))


async def _h_search_knowledge(ctx: BrainTurnContext, args: dict) -> ToolResult:
    q = str(args.get("query") or "").strip()
    res = ctx.moss.sag.search(
        q, limit=6, hops=1, touch=False, owner_code=ctx.turn_owner, include_public=True,
    )
    direct_visible = (
        [x for x in (res.get("direct") or []) if x.get("source") in SAG_PUBLIC_SOURCES]
        if (ctx.ignore_memory or not ctx.allow_own_personal)
        else list(res.get("direct") or [])
    )
    wf_items = extract_wireframes_from_sag_hits(direct_visible, explicit=True)
    if wf_items:
        try:
            cur_row = ctx.current_row()
            merged_wf = merge_wireframe_items(cur_row.get("wireframes"), wf_items)
            if merged_wf:
                ctx.moss._update(cur_row, wireframes=merged_wf)
        except Exception:
            pass
    if ctx.ignore_memory or not ctx.allow_own_personal:
        d_pub = direct_visible
        h_pub = [x for x in (res.get("hyperedge") or []) if x.get("source") in SAG_PUBLIC_SOURCES]
        if not d_pub and not h_pub:
            return ToolResult.soft_error(f"公开文档知识库中暂未检索到与「{q}」相关的条目。", target=q)
        lines = [
            f"- [E#{hit['id']}/{hit['source']}] {hit['citation_anchor']} {hit['title']}：{hit['content'][:220]}"
            for hit in (d_pub + h_pub)[:6]
        ]
        return ToolResult.success("\n".join(lines), target=q)
    if res["evidence_text"]:
        return ToolResult.success(res["evidence_text"], target=q)
    return ToolResult.soft_error(f"本机 SAG 知识库中暂未检索到与「{q}」直接相关或超边关联的条目。", target=q)


async def _h_ingest_knowledge(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能写入公共知识库。")
    title = str(args.get("title") or "").strip()
    url = str(args.get("url") or "").strip()
    folder_path = str(args.get("folder_path") or "").strip()
    file_path = str(args.get("file_path") or "").strip()
    sag, owner = ctx.moss.sag, ctx.turn_owner
    try:
        if url:
            result = await ingest_url_to_sag(sag, url, title=title, owner_code=owner)
            if not result["ok"]:
                return ToolResult.failed(f"网页剪藏失败：{result['error']}", target=url)
            return ToolResult.success(f"已剪藏《{result['title']}》到 SAG，共 {result['chunks']} 个知识片段。", target=url)
        if folder_path:
            folder = await asyncio.to_thread(
                add_knowledge_folder, sag.db, folder_path, label=title, owner_code=owner, db_lock=sag._lock,
            )
            result = await asyncio.to_thread(sync_knowledge_folder, sag, folder["id"], owner_code=owner)
            scope = f"知识文件夹《{folder['label'] or folder['path']}》"
        elif args.get("sync_all") is True:
            result = await asyncio.to_thread(sync_all_knowledge_folders, sag, owner_code=owner)
            scope = "已挂载的知识文件夹"
        else:
            result = None
        if result is not None:
            make_result = ToolResult.soft_error if result["errors"] else ToolResult.success
            return make_result(
                f"已同步{scope}。新增 {result['added_files']}，更新 {result['updated_files']}，"
                f"移除 {result['removed_files']}，跳过 {result['skipped_files']}，"
                f"入库 {result['chunks_ingested']} 个片段，{len(result['errors'])} 项失败。",
                target=folder_path or scope,
            )
        if file_path:
            items = await asyncio.to_thread(sag.ingest_file, file_path, title=title, owner_code=owner)
            make_result = ToolResult.success if items else ToolResult.noop
            return make_result(f"已导入本机文档，共 {len(items)} 个知识片段。", target=file_path)
    except (ValueError, OSError) as exc:
        return ToolResult.failed(f"知识入库失败：{exc}", target=folder_path or file_path or url)
    content = str(args.get("content") or args.get("text") or "").strip()
    if not content:
        return ToolResult.invalid("知识正文不能为空。")
    ev = sag.upsert_event(content=content, title=title or content[:40], source="doc", owner_code=owner)
    ents = "、".join(ev["entities"][:6]) if ev["entities"] else "无"
    return ToolResult.success(f"已入库 SAG 知识节点 E#{ev['id']}《{ev['title']}》，自动关联实体：{ents}。", target=str(ev["id"]))


async def _h_get_situational_briefing(ctx: BrainTurnContext, args: dict) -> ToolResult:
    moss = ctx.moss
    sample = await _device_cache().read()
    if not ctx.is_host_owner or ctx.ignore_memory:
        diag = moss.self_diagnostics(ctx.turn_owner)
        cpu_s = f"CPU {sample['cpu_percent']:.0f}%" if isinstance(sample.get("cpu_percent"), (int, float)) else ""
        mem = sample.get("memory") or {}
        ram_s = f"可用内存 {mem['available']/GIB:.1f} GiB" if isinstance(mem.get("available"), (int, float)) else ""
        hw_str = "、".join(x for x in (cpu_s, ram_s) if x) or "运行正常"
        return ToolResult.success(
            f"{_ab('local_clock_reply', local_clock_reply)()} 当前运行核心：{diag['brain']['active_model']}（{diag['brain']['active_provider']}），"
            f"主机状态：{hw_str}，未读取管理员私人日程或便签。"
        )
    wm_snap = moss.consolidator.latest_snapshot()
    brief = moss.pulse.generate_briefing(
        device_sample=sample,
        timers_count=len(moss.timers.snapshot()),
        notes_count=len((moss.notes.page("", archived=False, before=0, limit=50)).get("items") or []),
        rsi_active=moss.rsi.status_snapshot()["active_count"],
        sag_events=moss.sag.status_snapshot()["event_count"],
        world_model=(wm_snap or {}).get("world_model"),
    )
    return ToolResult.success(f"{brief['title']}：{brief['text']}")


async def _h_consolidate_world_model(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner or ctx.ignore_memory:
        return ToolResult.denied("当前身份或记忆限制策略下不执行主机世界模型整理。")
    if ctx.turn.get("_scheduled_readonly"):
        res = ctx.moss.consolidator.latest_snapshot(owner_code=ctx.turn_owner)
        if not res:
            return ToolResult.soft_error("当前没有可读取的世界模型快照。")
    else:
        res = await ctx.moss.consolidator.run_consolidation_async(trigger="assistant_tool")
    wm = res["world_model"]
    extra = "\n待核对冲突：" + "；".join(c["detail"] for c in wm["conflicts"][:3]) if wm.get("conflicts") else ""
    return ToolResult.success(res["summary"] + extra, target=str(res.get("generation_id") or "world_model"))


async def _h_submit_background_job(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能提交后台任务。")
    moss = ctx.moss
    kind = str(args.get("kind") or "web_research")
    engine = str(args.get("engine", "moss"))
    title = str(args.get("title") or ctx.text[:40]).strip()
    target = str(args.get("topic_or_path") or "").strip()
    params = {"topic": target or title} if kind == "web_research" else {"path": target}
    avail_cloud = moss.model_id != "local" and moss.model_available(moss.model_id)
    try:
        result = await moss.jobs.submit_with_engine(
            kind=kind, title=title, params=params, engine=engine, owner_code=ctx.turn_owner,
            data_dir=moss.drafts.parent,
            search_fn=run_web_search if kind == "web_research" else None,
            llm_client=moss.model_client() if avail_cloud and engine != "hermes" else None,
            llm_model=moss.model_name if avail_cloud else "",
        )
    except ValueError as exc:
        return ToolResult.invalid(str(exc))
    if not result["ok"]:
        return ToolResult.soft_error(f"Hermes 委派未完成（{result['status']}）。{result.get('error') or ''}", target="hermes")
    if result["status"] != "queued":
        summary = result.get("summary") or "Hermes 委派已完成。"
        details = [summary if len(summary) <= 4000 else summary[:4000] + "…（摘要已截断）"]
        if result.get("proposals"):
            details.append("技能提案已记录，请查看 Hermes 桥接状态。")
        if result.get("sag_error"):
            details.append(result["sag_error"])
        return ToolResult.success("\n".join(details), target=str(result.get("sag_event_id") or "hermes"))
    job = result["job"]
    return ToolResult.success(f"已提交后台异步任务 J#{job['id']}《{job['title']}》（类型：{kind}），执行进度将实时刷新到小屏，完成后自动写入 SAG 知识库并推送提示。", target=str(job["id"]))


async def _h_render_fui_widget(ctx: BrainTurnContext, args: dict) -> ToolResult:
    kind = str(args.get("kind") or "metrics")
    title = str(args.get("title") or "交互面板").strip()[:60]
    subtitle = str(args.get("subtitle") or "").strip()[:120]
    raw_spec = args.get("spec_json")
    try:
        spec = json.loads(raw_spec) if isinstance(raw_spec, str) else (raw_spec if isinstance(raw_spec, dict) else {})
    except json.JSONDecodeError:
        return ToolResult.invalid("组件 spec_json 不是合法 JSON，请修正后重试。")
    widget = {"kind": kind, "title": title, "subtitle": subtitle, "spec": spec}
    ctx.moss._update(ctx.current_row(), fui_widget=widget)
    return ToolResult.success(f"已在对话界面生成可交互 FUI 组件《{title}》（类型：{kind}），请结合该组件向用户给出一两句简洁说明。", target=title)


async def _h_save_custom_skill(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能创建专属技能。")
    req_tools = args.get("required_tools") if isinstance(args.get("required_tools"), list) else None
    sk = ctx.moss.jobs.save_skill(
        name=str(args.get("name") or ""),
        description=str(args.get("description") or ""),
        prompt=str(args.get("prompt") or ""),
        required_tools=req_tools,
    )
    return ToolResult.success(f"已沉淀专属技能「{sk['name']}」（#{sk['id']}，依赖工具：{', '.join(sk.get('required_tools') or ()) or '自动推断'}），现在可在大脑中枢中一键触发，也可直接对我说“运行{sk['name']}”。", target=str(sk["id"]))


async def _h_run_custom_skill(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能执行管理员专属技能。")
    skills = ctx.moss.jobs.list_skills()
    needle = str(args.get("name_or_id") or args.get("name") or args.get("id") or "").strip().lower()
    if not skills:
        return ToolResult.soft_error("当前还没有保存任何专属技能。")
    if not needle:
        return ToolResult.success("已保存的专属技能：\n" + "\n".join(f"- #{s['id']} {s['name']}：{s.get('description') or s['prompt'][:50]}" for s in skills[:12]))
    matched = next((s for s in skills if str(s["id"]) == needle or needle in s["name"].lower() or s["name"].lower() in needle), None)
    if not matched:
        return ToolResult.soft_error(f"未找到名为「{needle}」的专属技能。当前可用技能：{'、'.join(s['name'] for s in skills[:8])}。", target=needle)
    ctx.moss.jobs.mark_skill_used(matched["id"])
    unlocked_names: list[str] = []
    unlock_fn = RUNTIME_TOOL_UNLOCK.get(None)
    if unlock_fn is not None:
        schemas = []
        for tname in (matched.get("required_tools") or ()):
            if tname not in _SAFE_SKILL_UNLOCK_ALLOWLIST:
                continue
            if ctx.allowed_tools is not None and tname not in ctx.allowed_tools:
                continue
            if ctx.no_weather_lookup and tname == "get_weather":
                continue
            if ctx.ignore_memory and tname in _PRIVATE_SKILL_TOOLS:
                continue
            spec = TOOL_BY_NAME.get(tname)
            if spec is not None:
                schemas.append(spec.schema)
        if schemas:
            unlocked_names = unlock_fn(schemas)
            ctx.available_tools.update(unlocked_names)
            ctx.unlocked_tools.update(unlocked_names)
    unlock_note = f"（已为本轮安全解锁工具：{', '.join(unlocked_names)}）" if unlocked_names else ""
    return ToolResult.success(f"已调出专属技能「{matched['name']}」{unlock_note}，请立即在本轮按下列指令依次调用工具完成并向用户汇报结果：\n{matched['prompt']}", target=str(matched["id"]))
