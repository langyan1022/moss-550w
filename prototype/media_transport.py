from datetime import datetime, timedelta, timezone
import math
import re


_VERBS = {"暂停": "pause", "停一下": "pause", "停一停": "pause", "停下": "stop",
          "停止": "stop", "关掉": "stop", "关闭": "stop", "继续": "resume", "恢复": "resume",
          "接着": "resume"}
_VERB = "(?P<verb>" + "|".join(_VERBS) + ")"
_MEDIA = (r"(?:(?:当前(?:的)?|这(?:首|段|个))?(?P<kind>音乐|歌曲|歌|音频|视频|影片|短片|电影|播放器)"
          r"|(?P<this_song>这(?:一)?首))")
_PREFIX = r"\s*(?:(?:MOSS|莫斯|摩斯)\s*[,，、]\s*)?(?:(?:请你?|麻烦你?|帮我|给我|先|那就)\s*)*"
_ENDING = r"(?:一下|一会儿|一会)?(?:吧|啦)?\s*[。！!]?\s*"
_COMMANDS = [
    re.compile(_PREFIX + _VERB + r"(?P<playback>播放|放|播)?" + r"(?:\s*(?:一下|下)?\s*" + _MEDIA + ")?" + _ENDING, re.I),
    re.compile(_PREFIX + r"(?:把|将|让)?" + _MEDIA + r"\s*(?:先)?" + _VERB + r"(?:播放|放|播)?" + _ENDING, re.I),
]
_COLLOQUIAL_STOP = re.compile(
    _PREFIX + r"(?:别|不要|不用)(?:再|继续)?(?:播放|播|放)\s*"
    r"(?:(?P<reference>这(?:一)?首(?:歌曲|歌|曲子)?|这(?:一)?段)(?:了)?|" + _MEDIA + r"了|了)" + _ENDING, re.I
)
_STOP_LISTENING = re.compile(_PREFIX + r"(?:我)?不(?:想)?听了" + _ENDING, re.I)
_VIDEO = {"视频", "影片", "短片", "电影"}
_LABEL = {"pause": "暂停", "resume": "继续播放", "stop": "停止"}


def _target_kind(kind):
    return None if not kind or kind == "播放器" else "video" if kind in _VIDEO else "audio"


def parse_transport(text, live=False, *, stoppable=False, explicit=False):
    for pattern in _COMMANDS:
        match = pattern.fullmatch(text)
        if match:
            verb, kind = match.group("verb", "kind")
            kind = kind or ("歌" if match["this_song"] else None)
            if explicit and not (kind or match.groupdict().get("playback")):
                return None
            if not kind and verb in {"继续", "接着", "恢复"} and "播" not in text and "放" not in text and not live:
                return None
            return _VERBS[verb], _target_kind(kind)
    if stoppable or explicit:
        if match := _COLLOQUIAL_STOP.fullmatch(text):
            reference, kind = match.group("reference", "kind")
            if reference and "首" in reference:
                return "stop", "audio"
            return "stop", _target_kind(kind)
        if not explicit and _STOP_LISTENING.fullmatch(text):
            return "stop", "audio"
    return None


def prepare_transport(action, kind, snapshot, item, player, request_id, queued=None):
    label = _LABEL[action]
    if not player or not request_id:
        return {"reply": f"这次请求没有连接到当前页面的播放器，无法{label}。"}
    if not re.fullmatch(r"[a-zA-Z0-9-]{16,64}", request_id):
        raise ValueError("播放器请求标识无效")
    queue_matches = queued and (not kind or kind == queued["kind"])
    if queue_matches and action == "resume":
        return {"reply": f"《{queued['title']}》已在等待播放。"}
    if queue_matches:
        live = snapshot["state"] in ("playing", "buffering") and (not kind or kind == item.get("kind", "audio"))
        primary = {"turn_id":player["turn_id"], "media_id":player["media_id"], "title":item["title"]} if live else queued
        return {"status": "player_requested", "route_note": "本次播放控制尚未收到页面回执。",
                "transport": {"request_id":request_id, "action":action, "target_turn":primary["turn_id"],
                              "media_id":primary["media_id"], "title":primary["title"], "queued":queued,
                              "control_live":bool(live)}}
    if snapshot["state"] == "idle":
        return {"reply": f"当前页面没有可以{label}的媒体。"}
    if kind and kind != item.get("kind", "audio"):
        target = "视频" if kind == "video" else "音乐"
        return {"reply": f"当前页面没有可以{label}的{target}。"}
    return {"status": "player_requested", "route_note": "本次播放控制尚未收到页面回执。",
            "transport": {"request_id": request_id, "action": action, "target_turn": player["turn_id"],
                          "media_id": player["media_id"], "title": item["title"]}}


def transport_reply(transport, report):
    if not all(report.get(k) == transport[k] for k in ("request_id", "target_turn", "media_id")):
        raise ValueError("播放器回执与本轮控制目标不符")
    action, event = transport["action"], report.get("event")
    if not isinstance(event, str):
        raise ValueError("缺少播放器回执状态")
    label = _LABEL[action]
    title = "《" + transport["title"] + "》"
    queue = transport.get("queued")
    cancelled = report.get("cancelled_queue") is True
    queue_reply = f"已取消待播放的《{queue['title']}》。" if queue and cancelled else ""
    if cancelled and not queue:
        raise ValueError("本轮没有待播放项目")
    if event == "queue_cancelled":
        if not queue_reply or transport.get("control_live"):
            raise ValueError("待播放项目与回执不符")
        return queue_reply
    if event in {"unavailable", "blocked", "failed"}:
        return queue_reply + {"unavailable": f"当前页面的播放对象已经变化，无法{label}{title}。",
                "blocked": f"浏览器阻止了{label}{title}，请点击播放器的播放键。",
                "failed": f"播放器未能{label}{title}。"}[event]
    expected = {"pause": "paused", "resume": "playing", "stop": "stopped"}[action]
    if expected != event or (queue and not (cancelled and transport.get("control_live"))):
        raise ValueError("播放器回执的状态与操作不一致")
    position = report.get("position")
    if type(position) not in (int, float) or not math.isfinite(position) or position < 0:
        raise ValueError("播放器回执缺少有效的播放位置")
    return queue_reply + {"paused": f"已暂停{title}。", "playing": f"正在播放{title}。", "stopped": f"已停止{title}，播放位置已回到起点。"}[event]


PLAY_CLAIM = re.compile(
    r"(?<!没)(?<!未)(?<!不)(?<!还没)(?<!没能)(?<!暂未)(?<!无法)(?<!没办法)"
    r"(?<!要不要)(?<!要不要我)(?<!需要我)(?<!要我)(?<!让我)(?<!可以)(?<!我能)(?<!如果)(?<!假如)(?<!如果我)(?<!假如我)"
    r"(?<!说)(?<!\")(?<!')(?<!“)(?<!「)(?<!『)"
    r"(?:"
    r"(?:已经|正在|已|刚刚|刚才)(?:为(?:您|你)|帮(?:您|你)|给(?:您|你))?(?:开始|成功)?(?:播放|播出|放了|放上|播上|打开了)|"
    r"(?:播放|播出)(?:了《|成功|完毕)|"
    r"(?:给|帮|为)(?:您|你)(?:放上了?|播上了?|打开了?|放了|播了|播放了|放一?首《|播一?首《)|"
    r"(?:给|帮|为)(?:您|你)?安排上了[，,\s]*《|安排上了[，,\s]*《|"
    r"放起来了|播起来了|开播了|(?:点开|加载|载入)了《|"
    r"已在\s*B\s*站找到.{0,16}视频|正在加载第\s*\d+\s*个|已切换到第\s*\d+\s*个视频"
    r")",
    re.I,
)


DIRECT_PLAY = re.compile(r"(?:(?:请|那就|现在|直接|就|赶紧)\s*)+(?:播(?:放)?|放)(?:这(?:一)?首|它)?(?:吧|啊|呀|呗)?"
                         r"(?:[,，。!！\s]+(?:别废话了?|不用再问了?|别问了?|不用问了?))?[。!！]*")


def followup_song(text, context, turns, player=None, queued_player=None, *, identified_audio=None):
    if not turns or not DIRECT_PLAY.fullmatch(text.strip()):
        return None
    chat = turns[-1].get("chat_id")
    for turn in reversed(turns[-4:]):
        if turn.get("chat_id") != chat or turn.get("status") != "replied":
            break
        media = turn.get("media") or {}
        identified = identified_audio if turn is turns[-1] else None
        if identified and "unavailable_ordinal" in identified:
            return {"action": "select", "current": True, "play": True, "mode": "track"}
        selected = identified or media.get("suggested") or media.get("selected")
        if selected and selected.get("kind") == "audio":
            key = selected["media_id"]
            if player and player.get("media_id") == key and player.get("state") in {"playing", "buffering"}:
                state = "正在本页播放" if player["state"] == "playing" else "正在本页缓冲"
                return {"action": "playback_note", "note": f"《{selected['title']}》{state}。", "identified_audio": identified}
            if queued_player and queued_player.get("media_id") == key:
                return {"action": "playback_note", "note": f"《{selected['title']}》正在本页等待开播。", "identified_audio": identified}
            if identified:
                return {"action": "select", "current": True, "play": True, "mode": "track"}
            items = (context or {}).get("items") or []
            index = next((i for i, item in enumerate(items, 1) if item.get("media_id") == key), None)
            if index is not None:
                return {"action": "select", "index": index, "play": True, "mode": "track"}
            return {"action": "named_song", "title": selected["title"], "artist": selected.get("artist", ""),
                    "play": True, "mode": "track"}
        if DIRECT_PLAY.fullmatch(turn["user"].strip()):
            continue
        if not turn.get("source") and len(turn["user"].strip()) <= 80:
            return {"action": "retry_named", "text": turn["user"]}
        break
    return {"action": "playback_note", "note": "这段对话里暂时没有待播放的曲目。"}


def verified_media_answer(answer, media=None, receipts=()):
    def asserted_play_claim():
        for match in PLAY_CLAIM.finditer(answer):
            before = answer[:match.start()]
            if any(before.rfind(opener) > before.rfind(closer) for opener, closer in (("“", "”"), ("「", "」"), ("『", "』"))):
                continue
            if any(before.count(mark) % 2 for mark in ('"', "'", "`")):
                continue
            clause_start = max((before.rfind(mark) for mark in "，,。；;！!？?\n"), default=-1) + 1
            if re.search(r"如果|假如|假设|要是|比如|例如|没能|无法|还没|暂未|要不要|需要我|推荐|建议|模型说|回复是|例子|示例", before[clause_start:]):
                continue
            return True
        return False

    if not asserted_play_claim() and not re.search(r"(?:源文件|音轨)时长已(?:经)?(?:估算|推算)", answer):
        return answer
    view = media or {}
    played = next((record["result"] for record in receipts if record["tool"] == "play_media"
                   and record["result"].get("status") == "played"), None)
    if played is None and view.get("autoplay") and (view.get("playback") or {}).get("status") == "played":
        played = view["playback"]
    if played:
        return f"测试播放器已播完《{played['title']}》的 {played['clip_s']:g} 秒片段。"
    if view.get("autoplay") and view.get("play_mode") == "track" and view.get("selected"):
        return f"已向浏览器请求播放《{view['selected']['title']}》。"
    return "本轮没有收到播放器的播放回执。"


def recover_artist_request(text, turns, chat_id, latest_start=None, *, classify):
    reactions = {"啥玩意", "什么玩意", "哎", "唉"}
    retry = {"怎么没放", "怎么没播", "怎么没播放", "那就放啊", "那就播啊", "再试一次"}
    def wording(s):
        return s.strip().rstrip("。！？!?…").strip()
    followup = wording(text)
    if followup not in reactions | retry:
        return None
    cutoff = datetime.now(timezone.utc) - timedelta(minutes=30)
    for turn in reversed(turns[-3:]):
        if turn.get("chat_id") != chat_id or turn.get("status") != "replied":
            return None
        try:
            if datetime.fromisoformat(turn["created_at"]) < cutoff:
                return None
        except (KeyError, ValueError, TypeError):
            return None
        original = wording(turn.get("user", ""))
        media = turn.get("media") or {}
        started = (turn.get("browser_playback") or {}).get("event") == "started"
        if turn.get("retried_artist_turn") and followup in retry:
            note = "上次重试已收到开始播放的回执。" if started else "上次重试还没有收到开始播放的回执。"
            return {"action": "playback_note", "note": note}
        if media.get("autoplay") or started or media.get("playback") or turn.get("receipt"):
            return None
        actions = set(turn.get("media_actions") or ())
        tools_used = {entry.get("tool") for entry in turn.get("native_receipts") or ()}
        if actions - {"search"} or tools_used - {"search_media"}:
            return None
        if original in reactions:
            continue
        if not (actions or tools_used) or not media.get("items"):
            return None
        intent = classify(original, None)
        if not intent or intent["action"] != "listen" or not intent.get("artist"):
            return None
        if latest_start and latest_start.get("at"):
            try:
                if datetime.fromisoformat(latest_start["at"]) >= datetime.fromisoformat(turn["created_at"]):
                    return None
            except (TypeError, ValueError):
                return None
        if followup in reactions:
            return {"action": "playback_note", "note": "刚才只收到了歌曲检索结果，播放器没有确认切歌。"}
        return {**intent, "retried_artist_turn": turn["id"]}
    return None
