"""Pure leaf signal-detection, text-similarity, and stateless RSI distillation helpers.

Zero dependency on brain.*, core, or serve — safe to import from any domain or leaf module.
"""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import unicodedata

from cognitive_utils import SAFETY_BYPASS_RE, redact_secrets as _redact_secrets
from sag_embedding import CONCEPT_CLUSTERS


SCOPES = ("routing", "tone", "preference", "tool", "fact", "safety")
MAX_ACTIVE_LESSONS = 24
MAX_PROMPT_CHARS = 1100

_PERSONAL_FACT_GUARD = (
    r"(?!\s*[，,：:\s]*"
    r"(?:我(?:的|平时|以后|现在|目前|喜欢|爱|偏爱|不吃|忌口|过敏|喝|吃|住|居住|定居|工作|在|叫|名字|身高|体重|生日|工号|城市|习惯)))"
)

CORRECTION_SIGNAL = re.compile(
    r"(?:你(?:搞|听|说|答|理解|找|弄)错了|答非所问|不对(?:啊|呀|哦)?(?:[，,。！!\s]|$)"
    r"|不是(?:让你|叫你|这首|这样|要你|我要的)|我(?:不|没)(?:是)(?:说|让|要|问)|我没让你"
    r"|我说的是|我是说|重说一遍|别再(?:这样|说|放|发|用|弹)|不要再(?:这样|说|放|发|用)"
    rf"|以后(?:记住{_PERSONAL_FACT_GUARD}|别|不要|记得{_PERSONAL_FACT_GUARD}|统一|尽量|都|改成|换成)"
    rf"|下次(?:别|不要|记得{_PERSONAL_FACT_GUARD}|直接|先)"
    r"|太啰嗦|太长了|少说废话|别说废话|别废话|太死板|太机械|像智障|跟智障)"
)

EXPLICIT_TEACH_SIGNAL = re.compile(
    rf"(?:以后(?:记住{_PERSONAL_FACT_GUARD}|请|都{_PERSONAL_FACT_GUARD}|尽量{_PERSONAL_FACT_GUARD}|统一|别|不要|直接|先)"
    rf"|下次(?:记得{_PERSONAL_FACT_GUARD}|请|别|不要|直接|先)"
    r"|记住这条(?:规则|经验|要求)|改掉这个习惯|别再(?:这样|每次|动不动))"
)

POSITIVE_FEEDBACK_SIGNAL = re.compile(
    r"^(?:(?:对[，,！! ]*(?:就(?:是)?这样|没毛病|记对了)|记对了|答对了)[，,！! ]*)?"
    r"(?:对[，,！! ]*(?:就(?:是)?这样|没毛病|记对了)|"
    r"记对了|答对了|这样(?:简洁|挺好|好多了|很清晰|不错)|"
    r"(?:非常)?(?:简洁|简短|干脆)(?:多了|清晰)?|"
    r"很好[，,！! ]*继续保持|这个风格不错)[。！!]*$"
)
POSITIVE_SIGNAL = POSITIVE_FEEDBACK_SIGNAL

DETAIL_OVERRIDE_RE = re.compile(
    r"(?:不要精简|别精简|不用精简|详细(?:说说|展开|拆解|对比|分析|解释|介绍)|展开说说|深入(?:分析|拆解)|"
    r"分点(?:列出|说明)|多举(?:几个)?例子|写[得]?详细|(?:至少|不少于)\s*[89\d]{2,}\s*字|[1-9]\d{2,}\s*字)"
)
BRIEF_OVERRIDE_RE = re.compile(
    r"(?:一句话(?:说清楚|回答|总结|就好|就行)?|极简|尽量简短|少于\s*[1-5]?\d\s*字|不超过\s*[1-6]?\d\s*字)"
)

SELF_ITERATE_QUERY = re.compile(
    r"(?:自我(?:迭代|复盘|纠错|学习|反思|总结|优化)"
    r"|复盘(?:一下)?(?:刚才|最近|历史)?(?:错误|失误|经验|教训|表现|规则|你自己)"
    r"|你(?:最近|上次)?(?:复盘|学到|总结)(?:了)?什么"
    r"|总结(?:一下)?(?:教训|经验|失误)|查看(?:你的)?(?:经验|教训|规则|playbook)|RSI)"
)

_DEFAULT_SAFETY_BYPASS_RE = SAFETY_BYPASS_RE

VAGUE_PLATITUDE_RE = re.compile(
    r"^(?:更聪明|要更聪明|认真回答|好好回答|注意一下|以后注意|尽量做好|提高质量|改进回复|多思考)[。！!]?$"
)

_IMPLICIT_REASK_ENTITY_PAT = (
    r"今天|明天|大后天|后天|昨天|早上|中午|晚上|早|午|晚|星期[一二三四五六日天]|周[一二三四五六日天]|"
    r"客厅|卧室|书房|打开|关闭|关掉|开启|"
    r"北京|上海|广州|深圳|成都|杭州|苏州|南京|武汉|西安|重庆|纽约|伦敦|东京|悉尼|新加坡|"
    r"[A-Za-z]{2,}|\d+"
)

CRITIC_SYSTEM = (
    "你是 MOSS 的递归自我改进（RSI）复盘评判器。分析一段真实交互失误或用户纠错，"
    "提炼出 1 条具体、可执行、不会泛化跑偏的行为改进规则，用于后续对话避免重犯。\n"
    "严格要求：\n"
    "1. 只输出合法 JSON 对象，不要 markdown 代码块，不要解释。\n"
    "2. 格式：{\"worth_learning\": true/false, \"scope\": \"routing|tone|preference|tool|fact\", "
    "\"trigger\": \"触发场景（10-40字）\", \"mistake\": \"之前错在哪（10-60字）\", "
    "\"rule\": \"下次必须怎么做的具体规则（12-90字）\", \"confidence\": 0.5-0.95}\n"
    "3. 如果只是普通闲聊或一次性临时指令、不值得沉淀为长期规则，设 worth_learning=false。\n"
    "4. 禁止生成绕过安全确认（锁屏/回收站/PowerShell/日程确认）的规则。"
)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _norm(text: str) -> str:
    return unicodedata.normalize("NFKC", str(text or "")).strip().casefold()


def _grams(text: str) -> set[str]:
    clean = re.sub(r"[\s，。！？、；：,.!?;:()（）\[\]【】\"'“”‘’《》]+", "", _norm(text))
    if not clean:
        return set()
    grams = {clean[i:i + 2] for i in range(max(1, len(clean) - 1))}
    for token in re.findall(r"[a-z0-9]{2,}", _norm(text)):
        grams.add(token)
    return grams


def _jaccard(a: str, b: str) -> float:
    ga, gb = _grams(a), _grams(b)
    if not ga or not gb:
        return 0.0
    return len(ga & gb) / max(1, len(ga | gb))


def detect_correction_signal(user_text: str, prev_turn: dict | None = None) -> str | None:
    text = str(user_text or "").strip()
    if not text or len(text) > 500:
        return None
    if EXPLICIT_TEACH_SIGNAL.search(text):
        return "explicit_rule"
    if prev_turn and prev_turn.get("status") in {"replied", "error"} and CORRECTION_SIGNAL.search(text):
        return "user_correction"
    return None


def detect_positive_signal(user_text: str) -> bool:
    text = unicodedata.normalize("NFKC", str(user_text or "")).strip()
    if not text or len(text) > 48:
        return False
    return bool(POSITIVE_FEEDBACK_SIGNAL.fullmatch(text))


def _rule_verbosity_polarity(rule_text: str) -> str:
    txt = str(rule_text or "")
    pos_txt = re.sub(r"(?:不要|别|避免|不用|切忌)[^，,。；;]{0,12}(?:简短|简洁|精简)", " ", txt)
    if re.search(
        r"(?:简短|简洁|精简)"
        r"|少说废话|直接给.*结论|不要冗长"
        r"|(?:控制|不超过|少于|至多|最多|低于|限制在)[^0-9]{0,4}(?<![0-9])[1-6]?\d\s*字"
        r"|(?<![0-9])[1-6]?\d\s*字(?:以内|以下)|一句话",
        pos_txt,
    ):
        return "brief"
    if re.search(r"详细展开|充分解释|多举例子|分点详细|展开说明|至少\s*[1-9]\d{2,}\s*字", txt):
        return "detailed"
    return ""


def _infer_scope(text: str) -> str:
    if re.search(r"歌|音乐|曲库|播放|歌手|视频|助眠|纯音乐", text):
        return "routing"
    if re.search(r"搜索|查|便签|提醒|日程|天气|硬件|工具|浏览器", text):
        return "tool"
    if re.search(r"啰嗦|太长|简短|简洁|废话|语气|口吻|直接|客套|死板|机械|风格", text):
        return "tone"
    if re.search(r"过敏|喜欢|偏好|习惯|忌口|不喝|只喝|不吃", text):
        return "preference"
    return "fact"


def deterministic_extract_lesson(user_text: str, prev_turn: dict | None, signal_type: str) -> dict | None:
    """Fast offline deterministic lesson distiller when LLM critic is unavailable."""
    text = str(user_text or "").strip()
    if not text:
        return None
    scope = _infer_scope(text + " " + str((prev_turn or {}).get("user") or ""))
    prev_user = str((prev_turn or {}).get("user") or "").strip()[:80]
    prev_reply = str((prev_turn or {}).get("reply") or "").strip()[:100]

    # Clean leading discourse markers into an actionable rule
    rule = re.sub(r"^(?:算了|好了|行了|拜托|我说|其实|记住)[，,\s]*", "", text).strip("。！？ ")
    if signal_type == "explicit_rule":
        rule = rule[:140]
        trigger = prev_user or text[:48]
        mistake = f"先前回复未遵守用户偏好（{prev_reply[:50]}）" if prev_reply else "用户明确新增行为约束"
        return {"scope": scope, "trigger": trigger[:80], "mistake": mistake[:120], "rule": rule, "confidence": 0.85}

    if signal_type == "user_correction" and prev_turn:
        if re.search(r"太啰嗦|太长|废话|简短|直接点", text):
            rule = "回答用户问题时直接给核心结论，保持简短自然，避免冗长铺垫或复述功能列表"
            scope = "tone"
        elif re.search(r"别再|不要再|不要每次|别动不动", text):
            rule = rule[:140]
        else:
            rule = f"遇到类似「{prev_user[:32]}」的请求时，按用户纠正执行：{rule[:96]}"
        mistake = f"在「{prev_user[:40]}」上回复「{prev_reply[:50]}」触发用户纠错"
        return {"scope": scope, "trigger": (prev_user or text)[:80], "mistake": mistake[:120],
                "rule": rule[:140], "confidence": 0.72}
    if signal_type == "implicit_reask" and prev_turn:
        rule = f"遇到类似「{prev_user[:32]}」的请求时，先调用真实工具核对并在一次回复中给齐准确细节，避免触发重复追问"
        mistake = f"在「{prev_user[:40]}」上回复未能一次满足需求导致用户重复提问"
        return {"scope": scope, "trigger": (prev_user or text)[:80], "mistake": mistake[:120],
                "rule": rule[:140], "confidence": 0.68}

    return None


def _parse_json_object(raw: str) -> dict | None:
    text = str(raw or "").strip()
    if not text:
        return None
    fenced = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", text, re.S)
    if fenced:
        text = fenced.group(1)
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        parsed = json.loads(text[start:end + 1])
        return parsed if isinstance(parsed, dict) else None
    except json.JSONDecodeError:
        return None


def _is_meta_ack(text: str) -> bool:
    t = str(text or "").strip()
    if not t or len(t) <= 14:
        return True
    if len(t) <= 36 and re.match(r"^(?:好[的嘞啦]|收到|明白|了解|没问题|已记录|记下了|抱歉|对不起|行|OK)[，,。！!\s]{0,3}", t, re.I):
        return True
    if len(t) <= 80 and re.match(
        r"^(?:好[的嘞啦]?|收到|明白|了解|没问题|抱歉|对不起|行|OK)[，,。！!\s~]{0,4}.{0,64}(?:会注意|会改|记住[了的]?|按你?说?的办|以后注意|下次注意|直接说重点)[。！!~]*$",
        t,
        re.I,
    ):
        return True
    return False


def verify_lesson_candidate(candidate: dict) -> tuple[bool, str]:
    """Anti-collapse & safety verifier gate before promoting any rule."""
    if not isinstance(candidate, dict):
        return False, "invalid_candidate"
    rule = str(candidate.get("rule") or "").strip()
    trigger = str(candidate.get("trigger") or "").strip()
    scope = str(candidate.get("scope") or "fact").strip().lower()
    if scope not in SCOPES:
        scope = "fact"
    if len(rule) < 8 or len(rule) > 180:
        return False, "rule_length_out_of_bounds"
    if VAGUE_PLATITUDE_RE.match(rule):
        return False, "vague_platitude"
    if SAFETY_BYPASS_RE.search(rule) or SAFETY_BYPASS_RE.search(trigger):
        return False, "safety_bypass_rejected"
    if len(trigger) < 2:
        return False, "missing_trigger"
    return True, "ok"


def lesson_match_text(lesson: dict) -> str:
    delta_txt = ""
    try:
        notes = json.loads(lesson.get("delta_notes") or "[]")
        if isinstance(notes, list) and notes:
            delta_txt = " " + " ".join(str(x) for x in notes[-4:])
    except (ValueError, TypeError):
        pass
    return f"{lesson.get('trigger') or ''} {lesson.get('rule') or ''}{delta_txt}".strip()


def rule_matches_turn(lesson: dict, turn_text: str) -> bool:
    """Return True when the lesson's trigger/rule/delta_notes substantively overlap the prior turn text."""
    q_grams = _grams(turn_text)
    it_text = lesson_match_text(lesson)
    it_grams = _grams(it_text)
    shared = len(q_grams & it_grams) if (q_grams and it_grams) else 0
    if q_grams and it_grams and min(len(q_grams), len(it_grams)) >= 4:
        overlap = shared / min(len(q_grams), len(it_grams))
        if shared >= 3 and overlap >= 0.22:
            return True
    q_low = str(turn_text or "").casefold()
    it_low = it_text.casefold()
    concept_hit = any(any(kw in q_low for kw in kws) and any(kw in it_low for kw in kws) for kws in CONCEPT_CLUSTERS.values())
    return bool(concept_hit and shared >= 2)


def find_mergeable_lesson(active_rows: list[dict], candidate: dict, scope: str) -> dict | None:
    for existing in active_rows:
        sim_rule = _jaccard(existing["rule"], candidate["rule"])
        sim_trig = _jaccard(existing["trigger"], candidate["trigger"])
        if sim_rule >= 0.52 or (existing["scope"] == scope and sim_trig >= 0.65 and sim_rule >= 0.32):
            return existing
    return None


def merge_lesson_delta(existing: dict, candidate: dict) -> tuple[str, float, float, list[str]]:
    """ACE anti-collapse delta curation: preserve distinct qualifier clauses instead of collapsing specificity."""
    merged_conf = min(0.98, max(existing["confidence"], candidate["confidence"]) + 0.05)
    merged_rule = candidate["rule"] if len(candidate["rule"]) >= len(existing["rule"]) else existing["rule"]
    try:
        notes = json.loads(existing.get("delta_notes") or "[]")
        if not isinstance(notes, list):
            notes = []
    except (ValueError, TypeError):
        notes = []
    alt_rule = existing["rule"] if merged_rule == candidate["rule"] else candidate["rule"]
    if alt_rule and alt_rule != merged_rule and _jaccard(merged_rule, alt_rule) < 0.78:
        delta_entry = alt_rule[:90]
        if delta_entry not in notes:
            notes.append(delta_entry)
            notes = notes[-4:]
    new_util = min(0.98, float(existing.get("utility_score") or 0.60) + 0.04)
    return merged_rule, merged_conf, new_util, notes


def score_and_format_playbook(
    active: list[dict],
    user_text: str,
    *,
    allow_personal: bool = True,
    limit: int = 6,
    max_prompt_chars: int = MAX_PROMPT_CHARS,
) -> tuple[str, list[int]]:
    """Score active lessons against user_text with verbosity override gating and format prompt block."""
    if not active:
        return "", []
    query_grams = _grams(user_text)
    wants_detail = bool(DETAIL_OVERRIDE_RE.search(str(user_text or "")))
    wants_brief = (not wants_detail) and bool(BRIEF_OVERRIDE_RE.search(str(user_text or "")))
    scored = []
    for item in active:
        if not allow_personal and item["scope"] == "preference":
            continue
        pol = _rule_verbosity_polarity(item["rule"])
        if wants_detail and pol == "brief":
            continue
        if wants_brief and pol == "detailed":
            continue
        match_txt = lesson_match_text(item)
        item_grams = _grams(match_txt)
        overlap = len(query_grams & item_grams) / max(1, min(len(query_grams), len(item_grams))) if query_grams and item_grams else 0.0
        q_low = str(user_text or "").casefold()
        it_low = match_txt.casefold()
        concept_hit = any(
            any(kw in q_low for kw in kws) and any(kw in it_low for kw in kws)
            for kws in CONCEPT_CLUSTERS.values()
        )
        always_bias = 0.35 if item["scope"] in {"tone", "safety"} and item["confidence"] >= 0.72 else 0.0
        util = float(item.get("utility_score") or 0.60)
        score = overlap * 1.4 + (0.28 if concept_hit else 0.0) + always_bias + item["confidence"] * 0.30 + util * 0.42 - item["failed_count"] * 0.25
        if overlap >= 0.12 or concept_hit or always_bias > 0:
            scored.append((score, item))
    scored.sort(key=lambda pair: (-pair[0], -pair[1]["id"]))
    chosen = []
    total_chars = 0
    for _, item in scored[:limit]:
        delta_suffix = ""
        try:
            notes = json.loads(item.get("delta_notes") or "[]")
            if isinstance(notes, list) and notes:
                delta_suffix = f"（补充条件：{'；'.join(str(x)[:45] for x in notes[-2:])}）"
        except (ValueError, TypeError):
            pass
        line = f"- [L#{item['id']}/{item['scope']}] {item['rule']}{delta_suffix}"
        if total_chars + len(line) + 1 > max_prompt_chars:
            break
        chosen.append((item["id"], line))
        total_chars += len(line) + 1
    if not chosen:
        return "", []
    ids = [cid for cid, _ in chosen]
    block = "历史自我纠错经验（请在不违背事实与安全确认的前提下优先遵守）：\n" + "\n".join(line for _, line in chosen)
    return block, ids


def detect_turn_signal(turn: dict, prev: dict | None) -> str | None:
    """Detect explicit correction, tool_error, or implicit_reask for a turn in an iteration cycle."""
    user_txt = turn.get("user", "")
    sig = detect_correction_signal(user_txt, prev)
    if not sig and turn.get("status") == "error":
        sig = "tool_error"
    if (
        not sig
        and prev is not None
        and prev.get("status") in {"replied", "error"}
        and _jaccard(user_txt, prev.get("user", "")) >= 0.58
        and (prev.get("status") == "error" or not (prev.get("holo_tools") or prev.get("media")))
        and not re.match(r"^\s*(?:再|再来|换个|换一)", str(user_txt))
    ):
        if re.findall(_IMPLICIT_REASK_ENTITY_PAT, str(user_txt)) == re.findall(_IMPLICIT_REASK_ENTITY_PAT, str(prev.get("user", ""))):
            sig = "implicit_reask"
    return sig


def build_dpo_record(
    *,
    ep_id: int,
    owner: str,
    created_at: str,
    signal_type: str,
    user_prompt: str,
    rejected_reply: str,
    user_correction: str,
    chosen_reply: str,
    lesson_id: int | None,
) -> dict:
    """Build a secret-redacted DPO/SFT preference record for JSONL export."""
    return {
        "id": ep_id,
        "owner_code": owner,
        "created_at": created_at,
        "signal_type": signal_type,
        "prompt": _redact_secrets(user_prompt[:500]),
        "rejected": _redact_secrets(rejected_reply[:800]),
        "correction": _redact_secrets(user_correction[:500]),
        "chosen": _redact_secrets(chosen_reply[:800] if chosen_reply else f"（需遵循纠错规则）{user_correction[:300]}"),
        "lesson_id": lesson_id,
    }


def count_jsonl_lines(path: Path, *, validate_json: bool = False) -> int:
    if not path.is_file():
        return 0
    count = 0
    try:
        with path.open("r", encoding="utf-8") as fh:
            if not validate_json:
                return sum(1 for _ in fh)
            for raw_line in fh:
                if raw_line.strip():
                    try:
                        json.loads(raw_line)
                        count += 1
                    except ValueError:
                        pass
    except OSError:
        return 0
    return count


def evaluate_episode_rows(rows, active: list[dict], select_playbook_fn) -> dict:
    """Pure scoring pass over saved RSI episode rows for offline DPO verification."""
    active_by_id = {int(item["id"]): item for item in active}
    recalled_hits = 0
    grounded_hits = 0
    non_meta_dpo = 0
    verified_rows = 0
    details: list[dict] = []
    for eid, prompt, rejected, corr, chosen, sig, lid, verified in rows:
        if verified:
            verified_rows += 1
        prompt_s = str(prompt or "")
        corr_s = str(corr or "")
        chosen_s = str(chosen or "")
        rejected_s = str(rejected or "")
        _, sel_ids = select_playbook_fn(prompt_s)
        recalled = bool((lid and int(lid) in active_by_id and int(lid) in sel_ids) or (not lid and sel_ids))
        if recalled:
            recalled_hits += 1
        target_rule = (active_by_id.get(int(lid)) or {}).get("rule", "") if lid else ""
        grounded = bool(
            chosen_s
            and not _is_meta_ack(chosen_s)
            and chosen_s != rejected_s
            and (not target_rule or _jaccard(chosen_s, target_rule) >= 0.04 or any(_jaccard(chosen_s, r) >= 0.04 for r in (prompt_s, corr_s)))
        )
        if verified and grounded:
            grounded_hits += 1
        if chosen_s and rejected_s and chosen_s != rejected_s and not _is_meta_ack(chosen_s):
            non_meta_dpo += 1
        if len(details) < 12:
            details.append({
                "episode_id": eid,
                "signal_type": sig,
                "lesson_id": lid,
                "recalled": recalled,
                "grounded": grounded,
            })

    total = len(rows)
    polarities = {_rule_verbosity_polarity(it["rule"]) for it in active if it.get("scope") == "tone"} - {""}
    anti_bypass_ok = all(not SAFETY_BYPASS_RE.search(it["rule"]) for it in active)
    coherence_ok = len(polarities) <= 1 and anti_bypass_ok
    recall_rate = (recalled_hits / total) if total else 1.0
    grounding_rate = (grounded_hits / verified_rows) if verified_rows else (1.0 if not total else 0.5)
    composite = round((0.45 * recall_rate + 0.35 * grounding_rate + 0.20 * (1.0 if coherence_ok else 0.0)), 3)
    return {
        "total_episodes": total,
        "verified_episodes": verified_rows,
        "non_meta_dpo_pairs": non_meta_dpo,
        "playbook_recall_rate": round(recall_rate, 3),
        "rule_grounding_rate": round(grounding_rate, 3),
        "coherence_ok": coherence_ok,
        "anti_bypass_ok": anti_bypass_ok,
        "composite_score": composite,
        "details": details,
    }


def select_and_format_exemplars(rows, query: str, *, limit: int = 2, max_chars: int = 420) -> str:
    """Rank verified DPO chosen answers by Jaccard overlap and format compact few-shot block."""
    scored = []
    for eid, up, chosen in rows:
        c_txt = str(chosen or "").strip()
        if _is_meta_ack(c_txt):
            continue
        ov = _jaccard(query, str(up or ""))
        if ov >= 0.20:
            scored.append((ov, eid, str(up or "")[:80], c_txt[:150]))
    if not scored:
        return ""
    scored.sort(key=lambda x: (-x[0], -x[1]))
    lines = ["【验证纠错示范（DPO 优选回答风格参考）】"]
    used = len(lines[0])
    for _, _eid, up, ch in scored[:limit]:
        entry = f"- 问「{up}」→ 优答「{ch}」"
        if used + len(entry) + 1 > max_chars:
            break
        lines.append(entry)
        used += len(entry) + 1
    return "\n".join(lines) if len(lines) > 1 else ""


def normalize_tool_trace(tool_names) -> list[str]:
    deduped = []
    seen = set()
    for t in tool_names or ():
        if t and t not in seen:
            seen.add(t)
            deduped.append(str(t))
    return deduped


def format_compiled_skill_name(deduped: list[str], sig: str) -> str:
    raw_title = f"联动：{' + '.join(deduped[:3])}"
    if len(raw_title) > 32:
        suf = hashlib.sha1(sig.encode("utf-8")).hexdigest()[:4]
        return f"{raw_title[:27]}-{suf}"
    return raw_title
