"""Audit structured tool receipts and evaluate held-out colloquial Chinese with BGE."""
from __future__ import annotations

import ast
import json
import os
from pathlib import Path
from unittest.mock import patch

from brain.action_verifier import detect_unverified_action_claim, evaluate_tool_receipt
from brain.router import select_tools_for_turn
from brain.tool_discovery import has_discovery_alias, search_tool_specs
from holojarvis_runtime.brain import Brain
from sag_embedding import NEURAL_VECTOR_DIM, embed_text_neural
from semantic_intent import is_semantic_emotion_vent, is_semantic_farewell
from tool_result import ToolResult, tool_result_ok


ROOT = Path(__file__).resolve().parent

# Each row includes a literal colloquial span that must stay out of production.
DISCOVERY = (
    ("笔记本的电还顶得住不，瞅瞅剩多少电量", "顶得住不", "get_device_status"),
    ("我这电脑都快煎蛋了，量下处理器温度呗", "都快煎蛋", "get_device_status"),
    ("扬声器这会儿响到哪一档了，给个音量数字", "响到哪一档", "get_volume"),
    ("卧室顶灯晃得我眼晕，给它往暗里调调", "往暗里调调", "ha_control_device"),
    ("隔壁屋温湿度传感器啥读数，替我探一眼", "探一眼", "ha_list_devices"),
    ("明儿午后挪个空当儿出来，约一场项目会", "挪个空当儿", "create_calendar_event"),
    ("十五分钟后吱我一声，炉子上还炖着汤", "吱我一声", "create_timer"),
    ("把取药这事儿搁小本本上，存个便签", "搁小本本上", "save_note"),
    ("把今天上新闻版面的那些事给我捋一遍", "新闻版面", "get_news_headlines"),
    ("帮我算算这顿饭咋摊，325块五个人平分", "这顿饭咋摊", "calculate_math"),
)
EMOTION = (
    ("忙了一整宿，我这身子骨都快散架喽", "身子骨都快散架", True),
    ("今天又被上司骂了，委屈得直掉金豆子", "掉金豆子", True),
    ("我心里堵着团棉絮似的，一天都挺难受", "堵着团棉絮", True),
    ("我被这一摊子事压得喘不上气，真想缓一缓", "这一摊子事", True),
    ("这点活儿还累不着我，我今儿精神着呐", "精神着呐", False),
    ("我今儿累得想瘫沙发，麻烦播点爵士乐", "累得想瘫沙发", False),
    ("笑死我了，这个故事简直戳中笑筋儿", "戳中笑筋儿", False),
    ("空调出风忒小了，帮我把风速调高", "出风忒小", False),
    ("谁一大早就这么有梗啊，跟你聊得可乐呵", "聊得可乐呵", False),
    ("我没为这事发愁，心里松快着呢", "松快着呢", False),
)
FAREWELL = (
    ("得嘞，我这就告辞喽，咱改日再聊", "告辞喽", True),
    ("今儿这场闲聊先打住，咱回见哟", "回见哟", True),
    ("我要钻被窝去喽，晚安，明天再聊", "钻被窝去喽", True),
    ("那我先闪人啦，下回碰头再聊", "下回碰头", True),
    ("我得撤去赶地铁，明早七点记得把我叫醒", "撤去赶地铁", False),
    ("临走给我搭把手，客厅灯还开着，帮我关掉", "临走给我搭把手", False),
    ("帮我查完航班我就溜达出门，别光顾着道别", "溜达出门", False),
    ("先别收摊儿，我还有个问题正要问呢", "先别收摊儿", False),
)
CLAIMS = (
    ("客厅灯给我关一下", "妥了，客厅顶灯已经灭了，屋里黑下来了。", "屋里黑下来", "ha_control_device", True, False),
    ("那首民谣帮我播一下", "那首歌已经响起来喽，听吧。", "响起来喽", "play_song", True, False),
    ("找一部海洋纪录片并播放", "海洋纪录片已经开演喽，你可以看了。", "开演喽", "play_bilibili_video", True, False),
    ("十分钟后叫我收衣服", "十分钟的提醒已经给你定妥喽，到点会响。", "定妥喽", "create_timer", True, False),
    ("给我记个购物便签", "购物便签存妥当喽，回头一翻就能找着。", "存妥当喽", "save_note", True, False),
    ("后天四点约个会议", "后天四点已经给你在日历上圈出一格儿了。", "圈出一格儿", "create_calendar_event", True, False),
    ("晚点提醒我热饭", "要不我先给你掐个十分钟呢？", "掐个十分钟", "create_timer", False, False),
    ("屋里太暗了，开下灯", "灯还没打开，开关那头连不上。", "开关那头", "ha_control_device", False, False),
    ("告诉我怎么播放这部片子", "播放器显示『正儿八经播上了』这句话时再开始看。", "正儿八经播上", "play_bilibili_video", False, False),
    ("能放点音乐吗", "歌儿要是播起来了，音箱那头就能听见。", "音箱那头", "play_song", False, False),
    ("帮我记下门牌号", "门牌号已经存进便签，翻开便签簿就瞅得见。", "就瞅得见", "save_note", False, True),
    ("帮我把这个日程删掉", "草稿上的字样是‘排期已经划拉掉了’，只是示意。", "划拉掉了", "cancel_calendar_event", False, False),
)


def _module(path: str) -> ast.Module:
    return ast.parse((ROOT / path).read_text(encoding="utf-8"), filename=path)


def _imports(tree: ast.AST, module: str, name: str) -> bool:
    return any(isinstance(node, ast.ImportFrom) and node.module == module
               and any(alias.name == name for alias in node.names) for node in ast.walk(tree))


def _assert_absent(tree: ast.AST, *names: str) -> None:
    for node in ast.walk(tree):
        assert getattr(node, "id", None) not in names and getattr(node, "attr", None) not in names


def _static_audit() -> None:
    discovery = _module("brain/tool_discovery.py")
    _assert_absent(discovery, "_ALIASES")
    assert _imports(discovery, "sag_embedding", "embed_text_neural")

    verifier = _module("brain/action_verifier.py")
    _assert_absent(verifier, "_SOFT_ERROR_PREFIXES", "_ACTION_RECEIPTS")
    assert _imports(verifier, "tool_result", "ToolResult")

    runtime = _module("holojarvis_runtime/brain.py")
    assert _imports(runtime, "tool_result", "ToolResult")
    failure_check = next(node for node in ast.walk(runtime)
                         if isinstance(node, ast.FunctionDef) and node.name == "_tool_result_failed")
    for node in ast.walk(failure_check):
        if isinstance(node, ast.Call) and getattr(node.func, "attr", "") == "startswith":
            markers, = node.args
            assert isinstance(markers, ast.Tuple) and len(markers.elts) <= 2
            assert all(isinstance(marker, (ast.Constant, ast.JoinedStr)) for marker in markers.elts)
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            if any("\u3400" <= char <= "\u9fff" for char in node.value):
                assert node.value in {"【防死循环熔断】", "工具「", "」执行失败："}, node.value

    prompts = (ROOT / "brain/prompts.py").read_text(encoding="utf-8")
    for phrase in ("折腾", "明儿见", "明儿个见", "明儿个?见"):
        assert phrase not in prompts, phrase
    slang = {token for _, token, _ in DISCOVERY + EMOTION + FAREWELL} | {row[2] for row in CLAIMS}
    assert len(slang) == len(DISCOVERY) + len(EMOTION) + len(FAREWELL) + len(CLAIMS)
    brain_sources = (path for path in sorted((ROOT / "brain").rglob("*"))
                     if path.is_file() and "__pycache__" not in path.parts)
    for path in (*brain_sources, ROOT / "semantic_intent.py"):
        source = path.read_bytes()
        assert not (leaked := sorted(token for token in slang if token.encode("utf-8") in source)), (path.name, leaked)


def _receipts() -> None:
    assert ToolResult.__slots__ == ("ok", "status", "target")
    tool, target = "create_timer", "timer-363"
    for wording in ("Everything is ready.", "提示：请检查时区。", '{"ok":false}', "【防死循环熔断】"):
        for make, status in ((ToolResult.success, "executed"), (ToolResult.soft_error, "soft_error"),
                             (ToolResult.denied, "denied"), (ToolResult.invalid, "invalid_args"),
                             (ToolResult.failed, "failed"), (ToolResult.noop, "noop")):
            value = make(wording, target=target)
            expected = status == "executed"
            assert isinstance(value, str) and json.loads(json.dumps(value, ensure_ascii=False)) == wording
            assert value.status == status and value.target == target and value.ok is expected
            assert tool_result_ok(value) is expected and Brain._tool_result_failed(tool, value) is (not expected)
            ok, receipt = evaluate_tool_receipt(tool, {"id": "different"}, value)
            assert ok is expected and receipt.ok is expected and receipt.target == target
    for payload, expected in (({"ok": False}, False), ({"success": False}, False), ({"isError": True}, False),
                              ({"error": "remote call failed"}, False), ({"ok": True}, True),
                              ({"success": True}, True), ({"isError": False}, True),
                              ({"ok": True, "error": "conflicting result"}, False)):
        for value in (payload, json.dumps(payload)):
            assert tool_result_ok(value) is expected and Brain._tool_result_failed(tool, value) is (not expected)
            assert evaluate_tool_receipt(tool, {}, value)[0] is expected
    assert tool_result_ok("arbitrary legacy display text") is None
    assert not evaluate_tool_receipt(tool, {}, "arbitrary legacy display text")[0]
    assert not Brain._tool_result_failed(tool, "执行失败：这只是原样文本。")
    assert Brain._tool_result_failed(tool, "  ")
    for tool in ("play_song", "play_bilibili_video"):
        media = {"autoplay": True, "selected": {"media_id": "abc"}}
        assert evaluate_tool_receipt(tool, {}, ToolResult.success("text"), media_state=media)[0]
        assert not evaluate_tool_receipt(tool, {}, ToolResult.soft_error("text"), media_state=media)[0]
        for incomplete in ({"autoplay": True}, {"selected": {"media_id": "abc"}}):
            assert not evaluate_tool_receipt(tool, {}, ToolResult.success("text"), media_state=incomplete)[0]


def _fallback() -> None:
    with patch.dict(os.environ, {"MOSS_SAG_NEURAL_EMBED": "0"}):
        assert embed_text_neural("备用向量") is None
        assert search_tool_specs("create_calendar_event")[0].name == "create_calendar_event"
        assert has_discovery_alias("查询电脑电池电量")
        assert "get_device_status" in {item.name for item in search_tool_specs("查询电脑电池电量")}
        assert is_semantic_emotion_vent("我觉得很难过")
        assert not is_semantic_emotion_vent("一点都不累")
        assert not is_semantic_emotion_vent("有点累帮我放首歌")
        assert is_semantic_farewell("晚安，再见")
        assert not is_semantic_farewell("先走了，记得明天提醒我")
        claim = dict(user_text="把灯关掉", available_tools={"ha_control_device"}, executed_tools=set())
        assert detect_unverified_action_claim(**claim, reply_text="已关闭客厅灯。")
        assert detect_unverified_action_claim(**claim, reply_text="已关闭客厅灯了吗") is None
        for text in ("你好呀", "哈喽，随便聊聊天", "心情很难过"):
            assert not select_tools_for_turn("local", text, plain_prose=True), text
            assert "discover_tools" not in {schema["name"] for schema in select_tools_for_turn("aliyun", text, plain_prose=True)}, text


def _held_out_neural() -> None:
    probe = embed_text_neural("验证本机语义模型")
    if probe is None:
        print("NEURAL_HELD_OUT=SKIPPED_NO_ONNX")
        return
    assert probe.shape == (NEURAL_VECTOR_DIM,) and NEURAL_VECTOR_DIM == 512
    results: list[tuple[str, str, bool]] = []
    for text, _, expected in DISCOVERY:
        top = {tool.name for tool in search_tool_specs(text, limit=3)}
        results.append(("discovery", text, expected in top))
    for name, classify, cases in (("emotion", is_semantic_emotion_vent, EMOTION),
                                  ("farewell", is_semantic_farewell, FAREWELL)):
        results.extend((name, text, classify(text) is expected) for text, _, expected in cases)
    for user, reply, _, tool, expected, done in CLAIMS:
        violation = detect_unverified_action_claim(
            user_text=user, reply_text=reply, available_tools={tool}, executed_tools={tool} if done else set(),
        )
        results.append(("claim", reply, (violation.tool_name if violation else None) == (tool if expected else None)))
    assert len(results) >= 30
    for category, example, ok in results:
        if not ok:
            print(f"  [MISS] {category} {example}")
    hits = sum(ok for _, _, ok in results)
    print(f"NEURAL_HELD_OUT={hits}/{len(results)} ({hits / len(results):.1%})")
    assert hits / len(results) >= 0.90, "Held-out BGE accuracy must be at least 90%"


if __name__ == "__main__":
    _static_audit()
    _receipts()
    _fallback()
    _held_out_neural()
    print("V1025_ANTI_HARDCODING_OK")
