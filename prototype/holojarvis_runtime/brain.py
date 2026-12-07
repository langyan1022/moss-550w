import ast
import asyncio
from contextvars import ContextVar
import json
import re
from time import perf_counter
from uuid import uuid4

from execution_guard import (
    check_batch_privilege_atomicity,
    is_non_retryable_result,
    validate_strict_tool_args,
)
from tool_result import ToolResult, tool_result_ok


RUNTIME_TOOL_UNLOCK: ContextVar = ContextVar("moss_runtime_tool_unlock", default=None)


def undisclosed_tool_result(name: str, *, can_discover: bool) -> ToolResult:
    hint = (
        "请先调用 discover_tools 查找并解锁所需能力。"
        if can_discover else "请改用已提供的工具或直接回答。"
    )
    return ToolResult.denied(f"工具「{name}」不在本轮可用列表中。{hint}", name)


def _trim_system_slots(sys_prompt: str, max_chars: int) -> str:
    """Trim injected system prompt by semantic priority slots rather than raw mid-rule slicing."""
    text = str(sys_prompt or "")
    if len(text) <= max_chars:
        return text
    lines = text.splitlines()
    if len(lines) <= 1:
        return text[:max_chars]

    # Classify lines from lowest eviction priority (dropped first) to highest (kept last)
    def _tier(ln: str) -> int:
        s = ln.lstrip()
        if any(tag in s for tag in ("说话节奏", "语气参考")):
            return 0
        if s.startswith((
            "- [E#", "【SAG", "【本机 SAG", "个人世界模型", "近期关键协作人", "近期核心关注主题",
            "知识图谱聚合主题群", "已检出潜在排期冲突", "待执行提醒", "用户已保存专属技能", "多步核对要求",
        )):
            return 1
        if s.startswith(("- [L#", "历史自我纠错经验", "【验证纠错示范", "【用户画像")):
            return 2
        if s.startswith(("用户画像", "长期协作信念", "【长期协作信念", "你的当前人格", "当前人格设定为", "本轮是")):
            return 3
        return 4  # Token-0 static MOSS rules, Constitution, 【本轮动态上下文】, safety gates, user memories

    indexed: list[dict] = []
    section_tier = 4
    for i, ln in enumerate(lines):
        t = _tier(ln)
        s = ln.lstrip()
        is_child = ln.startswith((" ", "\t")) or s.startswith(("- ", "* "))
        if is_child and t == 4 and section_tier < 4:
            t = section_tier
        elif not is_child:
            section_tier = t
        is_hdr = (not is_child) and (s.endswith(("：", ":")) or (s.startswith("【") and t < 4))
        indexed.append({"idx": i, "text": ln, "tier": t, "drop": False, "is_hdr": is_hdr})

    total = sum(len(x["text"]) + 1 for x in indexed) - 1
    for tier in (0, 1, 2, 3):
        if total <= max_chars:
            break
        for item in reversed(indexed):
            if total <= max_chars:
                break
            if not item["drop"] and item["tier"] == tier and not item["is_hdr"]:
                item["drop"] = True
                total -= len(item["text"]) + 1
        # Drop any section headers whose child items were all evicted so no dangling header remains
        for pos, item in enumerate(indexed):
            if item["drop"] or item["tier"] != tier or not item["is_hdr"]:
                continue
            has_child = False
            for nxt in indexed[pos + 1:]:
                if nxt["drop"]:
                    continue
                if nxt["text"].startswith((" ", "\t")) or nxt["text"].lstrip().startswith(("- ", "* ")):
                    has_child = True
                    break
                break
            if not has_child:
                item["drop"] = True
                total -= len(item["text"]) + 1
        if total > max_chars:
            for item in reversed(indexed):
                if total <= max_chars:
                    break
                if not item["drop"] and item["tier"] == tier:
                    item["drop"] = True
                    total -= len(item["text"]) + 1
    kept = "\n".join(x["text"] for x in indexed if not x["drop"])
    if len(kept) <= max_chars:
        return kept
    return kept[:max_chars]


def _repair_tool_args(raw: str, schema: dict | None = None) -> tuple[dict | None, str | None]:
    """Parse tool arguments JSON with deterministic 4B repair & schema type coercion."""
    txt = str(raw or "").strip()
    if not txt:
        parsed: dict = {}
    else:
        fenced = re.search(r"```(?:json)?\s*([\s\S]*?)\s*```", txt)
        if fenced:
            txt = fenced.group(1).strip()
        start = txt.find("{")
        end = txt.rfind("}")
        if start >= 0 and end > start:
            txt = txt[start:end + 1]
        candidates = [txt]
        cleaned = re.sub(r",\s*([}\]])", r"\1", txt)
        candidates.append(cleaned)
        if cleaned.count("{") > cleaned.count("}") and (cleaned.count("{") - cleaned.count("}")) <= 2:
            candidates.append(cleaned + "}" * (cleaned.count("{") - cleaned.count("}")))
        parsed = None
        last_err = None
        for cand in candidates:
            try:
                obj = json.loads(cand, parse_constant=lambda c: (_ for _ in ()).throw(ValueError(f"非标准 JSON 常量: {c}")))
                if isinstance(obj, dict):
                    parsed = obj
                    break
            except (json.JSONDecodeError, ValueError) as exc:
                last_err = exc
        if parsed is None:
            py_cand = re.sub(r"\btrue\b", "True", cleaned)
            py_cand = re.sub(r"\bfalse\b", "False", py_cand)
            py_cand = re.sub(r"\bnull\b", "None", py_cand)
            try:
                obj = ast.literal_eval(py_cand)
                if isinstance(obj, dict):
                    parsed = obj
            except (SyntaxError, ValueError):
                pass
        if parsed is None:
            return None, str(last_err or "需要合法 JSON 对象")

    return validate_strict_tool_args(parsed, schema)


def _to_openai_tool(t, *, compact: bool = False):
    desc = str(t.get("description") or "")
    if compact and len(desc) > 84:
        desc = desc[:81].rstrip() + "…"
    return {
        "type": "function",
        "function": {
            "name": t["name"],
            "description": desc,
            "parameters": t.get("input_schema") or {"type": "object", "properties": {}},
        },
    }


def _signature_args(value):
    """Canonicalize JSON numbers without changing the arguments passed to the tool."""
    if isinstance(value, dict):
        return {key: _signature_args(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_signature_args(item) for item in value]
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return value


def _compact_older_tool_messages(messages: list[dict], *, keep_recent_tools: int = 2, old_cap: int = 420) -> list[dict]:
    """Compact bulky tool outputs from earlier iterations without mutating the source list."""
    tool_indices = [idx for idx, msg in enumerate(messages) if msg.get("role") == "tool"]
    if len(tool_indices) <= keep_recent_tools:
        return messages
    protected = set(tool_indices[-keep_recent_tools:])
    compacted: list[dict] = []
    changed = False
    for idx, msg in enumerate(messages):
        if idx not in protected and msg.get("role") == "tool":
            raw = str(msg.get("content") or "")
            if len(raw) > old_cap:
                head = raw[: max(180, old_cap - 140)].rstrip()
                tail = raw[-100:].lstrip()
                compacted.append({**msg, "content": f"{head}\n…[早期工具输出已折叠，原始长度 {len(raw)} 字]…\n{tail}"})
                changed = True
                continue
        compacted.append(msg)
    return compacted if changed else messages


class Brain:
    def __init__(self, system, history, tools, stream_once, dispatch, *,
                 parallel_tools=(), idempotent_tools=None, on_tool_trace=None,
                 cancellation_token=None, tool_budget_chars: int = 7200,
                 compact_tools: bool = False, committed_receipts: list[dict] | None = None,
                 executed_signatures: dict[str, str] | None = None, write_arg_normalizers=None,
                 is_host_owner: bool = True, host_only_tools=(), allowed_tools=None,
                 pending_guard=None, pending_scope=None):
        self._system = system
        self._messages = list(history)
        self._compact_tools = bool(compact_tools)
        self._tools = []
        self._set_tools(tools)
        self._parallel_tools = frozenset(parallel_tools or ())
        self._idempotent_tools = frozenset(self._parallel_tools if idempotent_tools is None else idempotent_tools)
        self._on_tool_trace = on_tool_trace
        self._cancellation_token = cancellation_token
        self._tool_budget_chars = max(1200, int(tool_budget_chars or 7200))
        self._stream_once = stream_once
        self._dispatch = dispatch
        self._ro_cache = {}
        self._duplicate_hits = 0
        self._signature_counts = {}
        self._signature_failures = {}
        self._non_retryable: dict[tuple[str, str], ToolResult] = {}
        self._committed_receipts = committed_receipts if committed_receipts is not None else []
        self._executed_signatures = executed_signatures if executed_signatures is not None else {}
        self._write_arg_normalizers = write_arg_normalizers or {}
        self._shared_ledger = committed_receipts is not None or executed_signatures is not None
        self._is_host_owner = bool(is_host_owner)
        self._host_only_tools = frozenset(host_only_tools or ())
        self._allowed_tools = None if allowed_tools is None else frozenset(allowed_tools)
        self._pending_guard = pending_guard
        self._pending_scope = pending_scope

    def _set_tools(self, tools):
        self._tools[:] = [_to_openai_tool(t, compact=self._compact_tools) for t in tools]
        self._tool_names = {t["name"] for t in tools}
        self._tool_schemas = {t["name"]: (t.get("input_schema") or {}) for t in tools}

    def _system_prompt(self, force_synthesis: bool) -> str:
        if force_synthesis:
            return self._system + "\n请严格依据本轮已有工具结果直接给出最终中文文字答复，不要再调用任何工具；未查到的事实如实说明。"
        return self._system

    def refresh_provider_context(self, system, tools, *, messages, active_tools):
        """Refresh the current stream request and dispatch view without changing its history."""
        self._system = system
        # Keep the ordinary request's reference to the tool list. Synthesis uses a separate empty list.
        self._set_tools(tools)
        messages[0] = {"role": "system", "content": self._system_prompt(active_tools is not self._tools)}

    def unlock_tools(self, new_tools: list[dict]) -> list[str]:
        """Append newly discovered schemas without changing the cached tool prefix."""
        added = []
        for t in new_tools or ():
            name = t.get("name") if isinstance(t, dict) else None
            if not name or name in self._tool_names:
                continue
            self._tools.append(_to_openai_tool(t, compact=self._compact_tools))
            self._tool_names.add(name)
            self._tool_schemas[name] = t.get("input_schema") or {}
            added.append(name)
        return added

    def _is_cancelled(self) -> bool:
        return bool(self._cancellation_token and getattr(self._cancellation_token, "cancelled", False))

    def _emit_trace(self, entry):
        if self._on_tool_trace:
            try:
                self._on_tool_trace(entry)
            except Exception:
                pass

    @staticmethod
    def _sanitize_args_preview(args: dict) -> str:
        if not isinstance(args, dict) or not args:
            return ""
        parts = []
        for k, v in list(args.items())[:4]:
            ks = str(k)
            if any(w in ks.lower() for w in ("token", "secret", "password", "key", "auth")):
                val_s = "***"
            else:
                val_s = v if isinstance(v, str) else json.dumps(v, ensure_ascii=False)
                val_s = str(val_s).replace("\n", " ").strip()[:28]
            parts.append(f"{ks}={val_s}")
        return ", ".join(parts)[:80]

    @staticmethod
    def _tool_result_failed(name: str, output: object) -> bool:
        if isinstance(output, ToolResult):
            return not output.ok
        if output is None or tool_result_ok(output) is False:
            return True
        if isinstance(output, str):
            result = output.strip()
            return not result or result.startswith(("【防死循环熔断】", f"工具「{name}」执行失败："))
        return False

    async def _exec_one(self, tc_id, name, args, *, is_parallel=False):
        if self._is_cancelled():
            raise asyncio.CancelledError("turn cancelled")
        started = perf_counter()
        args_preview = self._sanitize_args_preview(args)
        self._emit_trace({"id": tc_id, "name": name, "status": "running", "ms": 0, "parallel": is_parallel, "args": args_preview})
        try:
            result = await self._dispatch(name, args)
            if isinstance(result, ToolResult):
                output, soft_failed = result, not result.ok
            else:
                output = result if isinstance(result, str) else "" if result is None else json.dumps(result, ensure_ascii=False)
                soft_failed = self._tool_result_failed(name, output)
            ms = round((perf_counter() - started) * 1000)
            entry = {"id": tc_id, "name": name, "status": "error" if soft_failed else "ok", "ms": ms,
                     "parallel": is_parallel, "args": args_preview}
            if soft_failed:
                entry["error"] = "soft_failure"
            self._emit_trace(entry)
            return output
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            if self._is_cancelled():
                raise asyncio.CancelledError("turn cancelled") from exc
            ms = round((perf_counter() - started) * 1000)
            self._emit_trace({"id": tc_id, "name": name, "status": "error", "ms": ms, "parallel": is_parallel, "args": args_preview, "error": str(exc)[:120]})
            return ToolResult.failed(f"工具「{name}」执行失败：{exc}", name)

    async def _run_tools(self, tool_calls):
        batch_names = [tc["function"]["name"] for tc in tool_calls]
        if len(batch_names) > 1 and (self._host_only_tools or self._allowed_tools is not None):
            ok_batch, offending, deny_msg = check_batch_privilege_atomicity(
                batch_names, is_host_owner=self._is_host_owner,
                host_only_tools=self._host_only_tools, allowed_tools=self._allowed_tools,
            )
            if not ok_batch:
                denied = ToolResult.denied(deny_msg, offending)
                for tc in tool_calls:
                    name = tc["function"]["name"]
                    self._emit_trace({
                        "id": tc["id"], "name": name, "status": "error", "ms": 0,
                        "parallel": False, "args": "", "error": "atomic_privilege_denied",
                    })
                    self._messages.append({"role": "tool", "tool_call_id": tc["id"], "content": denied})
                return

        prepared = []
        call_signatures = {}
        for tc in tool_calls:
            fn = tc["function"]
            name = fn["name"]
            if (not self._is_host_owner and name in self._host_only_tools) or (
                self._allowed_tools is not None and name not in self._allowed_tools
            ):
                prepared.append((tc["id"], None, ToolResult.denied(f"工具「{name}」需要管理员权限或超出当前会话授权，操作未执行。", name)))
                continue
            if name not in self._tool_names:
                prepared.append((tc["id"], None, undisclosed_tool_result(name, can_discover="discover_tools" in self._tool_names)))
                continue
            args, repair_err = _repair_tool_args(fn["arguments"] or "{}", self._tool_schemas.get(name))
            if repair_err or args is None:
                prepared.append((tc["id"], None, ToolResult.invalid(f"工具参数错误（{repair_err}），请修正参数后重试。", name)))
                continue
            if self._pending_guard is not None and self._pending_scope is not None:
                stale = self._pending_guard.check_stale_call(
                    self._pending_scope[0], self._pending_scope[1], tool_name=name, args=args,
                )
                if stale is not None:
                    self._emit_trace({
                        "id": tc["id"], "name": name, "status": "error", "ms": 0,
                        "parallel": False, "args": self._sanitize_args_preview(args), "error": "revoked_pending_guard",
                    })
                    prepared.append((tc["id"], None, stale))
                    continue
            normalize = self._write_arg_normalizers.get(name)
            identity_args = (normalize(args) or args) if normalize else args
            signature = (name, json.dumps(_signature_args(identity_args), sort_keys=True, ensure_ascii=False))
            if signature in self._non_retryable:
                self._duplicate_hits += 1
                prior_err = self._non_retryable[signature]
                self._emit_trace({
                    "id": tc["id"], "name": name, "status": "error", "ms": 0,
                    "parallel": False, "args": self._sanitize_args_preview(args), "error": "no_retry_guard",
                })
                prepared.append((tc["id"], None, prior_err))
                continue
            write_key = f"{name}:{signature[1]}" if name not in self._idempotent_tools else None
            if write_key is not None and write_key in self._executed_signatures:
                self._duplicate_hits += 1
                prepared.append((tc["id"], None, self._executed_signatures[write_key]))
                continue
            prior = self._signature_counts.get(signature, 0)
            self._signature_counts[signature] = prior + 1
            if self._signature_failures.get(signature, 0) >= 2 or prior >= 2:
                message = (
                    f"【防死循环熔断】工具 {name} 已使用相同参数连续执行多次且未取得进展。"
                    "请更换参数、尝试其他工具，或直接如实向用户说明当前状况。"
                )
                prepared.append((tc["id"], None, ToolResult.failed(message, name)))
                self._emit_trace({
                    "id": tc["id"], "name": name, "status": "error", "ms": 0,
                    "parallel": False, "args": self._sanitize_args_preview(args), "error": "stuck_loop_guard",
                })
                continue
            if name in self._idempotent_tools and signature in self._ro_cache:
                self._duplicate_hits += 1
                prev = str(self._ro_cache[signature])
                prepared.append((
                    tc["id"],
                    None,
                    ToolResult.noop(f"本轮已使用相同参数调用过工具「{name}」，无需重复查询，请直接结合以下结果回答或改用其他工具：\n{prev[:600]}", name),
                ))
                continue
            call_signatures[len(prepared)] = signature
            prepared.append((tc["id"], (name, args), None))

        valid_indices = [i for i, (_, call, _) in enumerate(prepared) if call is not None]
        can_parallel = (
            len(valid_indices) > 1
            and bool(self._parallel_tools)
            and all(prepared[i][1][0] in self._parallel_tools & self._idempotent_tools for i in valid_indices)
        )

        outputs = {}
        if can_parallel:
            tasks = [
                self._exec_one(prepared[i][0], prepared[i][1][0], prepared[i][1][1], is_parallel=True)
                for i in valid_indices
            ]
            results = await asyncio.gather(*tasks)
            for i, out in zip(valid_indices, results):
                outputs[i] = out
        else:
            for i in valid_indices:
                tc_id, (name, args), _ = prepared[i]
                if name in self._idempotent_tools:
                    outputs[i] = await self._exec_one(tc_id, name, args)
                    continue
                write_key = f"{name}:{call_signatures[i][1]}"
                if write_key in self._executed_signatures:
                    self._duplicate_hits += 1
                    outputs[i] = self._executed_signatures[write_key]
                    continue
                output = await self._exec_one(tc_id, name, args)
                outputs[i] = output
                if tool_result_ok(output) is True:
                    self._executed_signatures[write_key] = output
                    self._committed_receipts.append({"name": name, "content": output})

        for i in valid_indices:
            name, args = prepared[i][1]
            is_err = self._tool_result_failed(name, outputs[i])
            signature = call_signatures[i]
            self._signature_failures[signature] = self._signature_failures.get(signature, 0) + 1 if is_err else 0
            if is_non_retryable_result(outputs[i]):
                self._non_retryable[signature] = outputs[i]
            if name in self._idempotent_tools and not is_err:
                self._ro_cache[signature] = outputs[i]

        if any(prepared[i][1][0] not in self._idempotent_tools for i in valid_indices):
            self._ro_cache.clear()
            if any(
                prepared[i][1][0] not in self._idempotent_tools
                and not self._tool_result_failed(prepared[i][1][0], outputs[i])
                for i in valid_indices
            ):
                # A successful write can change a read-only result, so its old
                # signature is a new query rather than another stuck repeat.
                for signature in tuple(self._signature_counts):
                    if signature[0] in self._idempotent_tools:
                        self._signature_counts.pop(signature, None)
                        self._signature_failures.pop(signature, None)

        for i, (tc_id, call, err_msg) in enumerate(prepared):
            content = outputs[i] if call is not None else err_msg
            self._messages.append({"role": "tool", "tool_call_id": tc_id, "content": content})

    @staticmethod
    def _merge_alternating(msgs):
        merged = []
        for msg in msgs:
            role = msg.get("role")
            txt = str(msg.get("content") or "").strip()
            if not txt:
                continue
            if merged and merged[-1]["role"] == role:
                merged[-1] = {"role": role, "content": merged[-1]["content"] + "\n\n" + txt}
            else:
                merged.append({"role": role, "content": txt})
        while len(merged) > 1 and merged[0].get("role") != "user":
            merged.pop(0)
        return merged

    def _tool_free_messages(self):
        """Flatten prior tool_calls / tool turns into plain alternating messages with adaptive per-tool budget."""
        tool_total = sum(1 for msg in self._messages if msg.get("role") == "tool" and (msg.get("content") or "").strip())
        per_tool_cap = max(420, min(2400, self._tool_budget_chars // max(1, tool_total)))
        out = []
        tool_notes = []
        for msg in self._messages:
            role = msg.get("role")
            if role == "assistant" and msg.get("tool_calls"):
                txt = (msg.get("content") or "").strip()
                if txt:
                    out.append({"role": "assistant", "content": txt})
                continue
            if role == "tool":
                c = (msg.get("content") or "").strip()
                if c:
                    tool_notes.append(c[:per_tool_cap])
                continue
            if tool_notes:
                out.append({"role": "user", "content": "【本轮已获取的工具结果】\n" + "\n---\n".join(tool_notes)})
                tool_notes.clear()
            out.append(msg)
        if tool_notes:
            out.append({"role": "user", "content": "【本轮已获取的工具结果】\n" + "\n---\n".join(tool_notes)})
        return self._merge_alternating(out)

    async def ask_stream(self, user_text, *, on_text=None, required_tool=None, terminal_tools=(), finish_after_tool=None,
                         stream_prose=False):
        if not self._shared_ledger:
            self._committed_receipts.clear()
            self._executed_signatures.clear()
        if required_tool is not None and required_tool not in self._tool_names:
            raise ValueError("指定的首轮工具未注册")
        self._signature_counts.clear()
        self._signature_failures.clear()
        unlock_tok = RUNTIME_TOOL_UNLOCK.set(self.unlock_tools)
        try:
            return await self._ask_stream_impl(
                user_text, on_text=on_text, required_tool=required_tool,
                terminal_tools=terminal_tools, finish_after_tool=finish_after_tool,
                stream_prose=stream_prose,
            )
        finally:
            RUNTIME_TOOL_UNLOCK.reset(unlock_tok)

    async def _ask_stream_impl(self, user_text, *, on_text=None, required_tool=None, terminal_tools=(),
                               finish_after_tool=None, stream_prose=False):
        if self._committed_receipts:
            cap = max(120, min(800, self._tool_budget_chars // len(self._committed_receipts)))
            receipts = "\n".join(f"{receipt['name']}: {receipt['content'][:cap]}" for receipt in self._committed_receipts)
            user_text = f"{user_text}\n\n【本轮已成功提交的工具回执】\n{receipts}\n请依据这些回执继续作答，已完成的操作无需重复执行。"
            if any(receipt["name"] == required_tool for receipt in self._committed_receipts):
                required_tool = None
        self._messages.append({"role": "user", "content": user_text})
        seen_ids = set()
        ran_any_tool = False
        tool_call_counts = {}
        retried_required = False
        retried_empty = False
        soft_terminal_results = set()
        max_iterations = 8
        for iteration in range(max_iterations):
            if self._is_cancelled():
                raise asyncio.CancelledError("turn cancelled")
            content = ""
            acc = {}
            runaway_tool = ran_any_tool and any(cnt >= max_iterations - 1 for cnt in tool_call_counts.values())
            force_synthesis = ran_any_tool and (
                iteration == max_iterations - 1 or self._duplicate_hits >= 2 or runaway_tool
            )
            active_tools = [] if force_synthesis else self._tools
            required = required_tool if ((iteration == 0 or retried_required) and not force_synthesis) else None
            sys_prompt = self._system_prompt(force_synthesis)
            if force_synthesis:
                body_msgs = self._tool_free_messages()
            elif iteration >= 3 and sum(len(str(m.get("content") or "")) for m in self._messages) > int(
                self._tool_budget_chars * (2.6 if self._compact_tools else 1.8)
            ):
                body_msgs = self._tool_free_messages()
            else:
                body_msgs = _compact_older_tool_messages(self._messages) if iteration >= 2 else self._messages
            if self._compact_tools:
                schema_chars = sum(len(json.dumps(t, ensure_ascii=False)) for t in active_tools)
                total_chars = len(sys_prompt) + schema_chars + sum(len(str(m.get("content") or "")) for m in body_msgs)
                char_limit = int(self._tool_budget_chars * 2.8)
                if total_chars > char_limit:
                    body_msgs = self._tool_free_messages()
                    while len(body_msgs) > 2 and (len(sys_prompt) + schema_chars + sum(len(str(m.get("content") or "")) for m in body_msgs)) > char_limit:
                        body_msgs = body_msgs[1:]
                    while len(body_msgs) > 1 and body_msgs[0].get("role") != "user":
                        body_msgs = body_msgs[1:]
                    rem_budget = char_limit - schema_chars - sum(len(str(m.get("content") or "")) for m in body_msgs)
                    if rem_budget >= 320 and len(sys_prompt) > rem_budget:
                        sys_prompt = _trim_system_slots(sys_prompt, rem_budget)
            messages = [{"role": "system", "content": sys_prompt}, *body_msgs]
            finish = None
            preview = on_text if (not active_tools or stream_prose or iteration > 0) and not required and not soft_terminal_results else None
            async for choice in self._stream_once(messages, active_tools, required):
                if self._is_cancelled():
                    raise asyncio.CancelledError("turn cancelled")
                delta = choice.delta
                if delta.tool_calls and preview:
                    if content:
                        preview("")
                    preview = None
                if delta.content:
                    content += delta.content
                    if preview:
                        preview(content)
                for tc in delta.tool_calls or ():
                    part = acc.setdefault(tc.index, {"id": "", "name": "", "arguments": ""})
                    part["id"] += tc.id or ""
                    if tc.function:
                        part["name"] += tc.function.name or ""
                        part["arguments"] += tc.function.arguments or ""
                if choice.finish_reason:
                    finish = choice.finish_reason

            if finish not in ("stop", "tool_calls", "length"):
                raise RuntimeError(f"模型未完整返回本轮内容（{finish or '流中断'}）")
            if finish == "length" and acc and content.strip():
                acc.clear()
            if acc and active_tools:
                tcs = []
                batch_ids = set()
                for idx, (_, a) in enumerate(sorted(acc.items())):
                    raw_id = str(a["id"] or "").strip()
                    if not raw_id or raw_id in batch_ids or raw_id in seen_ids:
                        raw_id = f"tc_{iteration}_{idx}_{uuid4().hex[:6]}"
                    batch_ids.add(raw_id)
                    tcs.append({"id": raw_id, "type": "function",
                                "function": {"name": a["name"], "arguments": a["arguments"]}})
                ids = batch_ids
                names = [tc["function"]["name"] for tc in tcs]
                terminal = any(n in self._tool_names and n in terminal_tools for n in names)
                if terminal and len(tcs) != 1:
                    raise ValueError("本轮即时回执工具需要单独调用")
                if required and required not in names:
                    if iteration < max_iterations - 1 and not retried_required:
                        retried_required = True
                        self._messages.append({"role": "user", "content": f"请先调用必需工具 `{required}` 完成本轮核查，再作答。"})
                        continue
                    raise ValueError("模型未按指定工具发出调用")
                retried_required = False
                seen_ids.update(ids)
                for n in names:
                    tool_call_counts[n] = tool_call_counts.get(n, 0) + 1
                self._messages.append({"role": "assistant", "content": content, "tool_calls": tcs})
                await self._run_tools(tcs)
                ran_any_tool = True
                instant_receipt = terminal or (
                    finish_after_tool and len(tcs) == 1 and names[0] in self._tool_names and finish_after_tool(names[0])
                )
                if instant_receipt:
                    tool_result = self._messages[-1].get("content", "")
                    if not self._tool_result_failed(names[0], tool_result):
                        return tool_result
                    soft_terminal_results.add(tool_result.strip())
                continue
            if required or (active_tools and finish == "tool_calls"):
                if iteration < max_iterations - 1 and not retried_required:
                    retried_required = True
                    hint = f"请立即调用工具 `{required}` 获取数据后再回答。" if required else "请重新发起工具调用或直接输出明确回答。"
                    self._messages.append({"role": "user", "content": hint})
                    continue
                raise ValueError("模型没有返回本轮需要的工具调用")
            if not content.strip():
                if force_synthesis:
                    # Fallback to latest non-empty tool result if model produced empty synthesis
                    last_tool = next((m["content"] for m in reversed(self._messages) if m.get("role") == "tool" and (m.get("content") or "").strip()), "")
                    if last_tool and not self._tool_result_failed("", last_tool):
                        return last_tool.strip()
                    if soft_terminal_results:
                        return "我刚才没接准你的意思，请再说一遍。"
                if iteration < max_iterations - 1 and not retried_empty:
                    retried_empty = True
                    self._messages.append({"role": "user", "content": "请直接用简洁中文回复刚才的问题。"})
                    continue
                raise ValueError("模型没有返回文字")
            if any(hint and hint in content for hint in soft_terminal_results):
                if iteration < max_iterations - 1:
                    self._messages.append({"role": "user", "content": "不要复述内部工具提示，请自然回应用户刚才的话。"})
                    continue
                return "我刚才没接准你的意思，请再说一遍。"
            if soft_terminal_results and on_text:
                on_text(content)
            self._messages.append({"role": "assistant", "content": content})
            return content.strip()

        raise RuntimeError("工具调用已达本轮上限")
