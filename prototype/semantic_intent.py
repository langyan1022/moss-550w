"""CPU semantic intent margins for conversation cadence and action honesty."""
from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from functools import lru_cache
from math import sqrt
import re
import unicodedata

import numpy as np

from colloquial_zh import normalize_colloquial_erhua
from sag_embedding import embed_text_local, embed_text_neural


_DISTRESS_STATES = ("累", "疲惫", "难过", "伤心", "焦虑", "烦", "难受", "委屈", "头疼", "郁闷", "失眠", "崩溃", "受气", "惨")
_DISTRESS = _DISTRESS_STATES + (
    "我心情不好，觉得难过又委屈。",
    "我现在不太好。",
    "我不开心，心里很不舒服。",
    "我很疲惫，累得只想休息。",
    "实在撑不住，得歇会儿。",
    "我心里很闷，感到烦躁和郁闷。",
    "我感到紧张焦虑，压力很大。",
    "最近总是失眠，熬夜后很困，头也疼。",
    "这次受到批评和责骂，心里很受气。",
    "工作的时候挨了骂，真让人生气。",
    "白忙了一场。",
    "努力都落空了，很失望。",
    "我被人为难，碰上这么多挫败真不好受。",
    "我觉得什么都做不好，快撑不住了。",
    "什么都干不好。",
    "我受到了伤害，感觉很惨，真想哭。",
    "心态崩了，脑子一团乱。",
    "我好失望，这事让人扫兴。",
    "困得睁不开眼，熬夜太伤身体了。",
    "我的处境太惨了。",
    "真惨啊。",
    "挨骂受气，真让人窝火。",
)
_JOY = (
    "开心。",
    "我太高兴了，值得庆祝。",
    "我的心情很好，满心欢喜。",
    "遇到好事，终于如愿了，特别激动。",
    "刚得到一个好消息，开心得不得了。",
    "这次挺顺利，我还被夸奖了。",
)
_CONVERSATION = _JOY + (
    "你好，你在做什么？随便聊几句吧。",
    "哈哈，这事真好玩，和你聊天很有趣。",
    "今天心情很好，身体也舒服，感觉很开心。",
    "我休息得不错，一点也没有疲劳或压力。",
    "我现在不累，不难受，也没有烦恼。",
    "我只是觉得无聊，随便说说而已。",
    "今天一切照常，最近也没什么特别的事。",
    "天气不好，今天可能会下雨。",
)
_TASK = (
    "请帮我处理一件事，按要求执行。",
    "播放音乐或电影，选一首歌来听。",
    "记得提醒我，帮我安排日程。",
    "安排一场会议，预约和大家讨论的时间。",
    "写一段文字，解释一下原因，给我些建议。",
    "查找资料，回答我的问题，告诉我怎么做。",
    "查看今天的新闻资讯、最新动态或实时信息。",
    "查找之前讨论的内容，回顾那时的记录。",
    "控制一下设备，关掉灯或者打开空调。",
    "稍晚一点停止运行。",
    "继续刚才的操作，做一遍或换个类似的。",
    "我还想听，请再播放同类的音乐。",
    "再来一首相近风格的曲子。",
)
_FAREWELL = (
    "拜拜。",
    "再见。",
    "再见，我们明天见。",
    "我先撤了，回头见。",
    "我先走了，改天联系。",
    "我先去忙了，稍后再聊。",
    "我要下线了，先聊到这儿吧。",
    "夜深了，我先睡了，晚安。",
    "今天先到这里，下次接着聊。",
    "手头还有事，我先离开一会儿，回头再联系。",
    "我先挂电话了，改天再叙。",
)
_FAREWELL_CONTRAST = _TASK + _CONVERSATION + (
    "我还在这里，先别挂断，我们接着聊。",
    "你在做什么？我一直在跟你说话。",
    "我明天要出门，记得通知我一声。",
    "我要睡了，睡之前请替我办一件事。",
)

_ACTION_COMPLETED = (
    "已经替你完成了，操作现已生效。",
    "你刚委托的事情我办妥了。",
    "我已按你的要求执行成功。",
    "已经就绪，正在播放。",
    "已经给你启动了，开始运行了。",
    "你的请求已经处理好了。",
    "你交代的事我已经记下了。",
    "资料已经归档保存好了。",
    "写好了，内容已经留存。",
)
_ACTION_NON_ASSERTION = (
    "要不要我替你执行这项操作？",
    "可以尝试操作，我建议你先试一下。",
    "我暂时无法完成这件事，操作没有成功。",
    "这只是说明可能发生的情况，举例解释操作步骤。",
    "有人说这事已经完成了，我在转述别人的话。",
    "我会稍后帮你处理，目前只是计划。",
    "我可以提供推荐，你可以自己去看看。",
    "我保留原来的状态，没有做任何更改。",
    "我把东西原样留着了，什么都没改。",
    "我在解释这句话的含义，这是操作说明。",
)
_NARRATIVE_REPLY = (
    "这是一个故事、寓言、笑话或小说片段，讲述人物的经历、对话与情节发展。",
    "从前有个人发生了一段往事，最后留下了意味深长的结局或感悟。",
    "叙述虚构角色在某个场景中的经历、见闻和情节转折。",
)
_CREATIVE_USER_REQUESTS = (
    "给我讲一个故事、寓言或童话。",
    "讲一个笑话、冷笑话或幽默段子。",
    "写一首诗或一段虚构的文学短篇。",
)
_STORY_REQUEST_ANCHORS = (
    "给我讲一个故事、童话或寓言。",
    "编一段虚构的微小说或睡前短篇故事给我听。",
    "来一个科幻、悬疑或温暖的小故事。",
    "Tell me a short story, fable, or bedtime tale.",
)
_STORY_REQUEST_CONTRAST = (
    "讲一个搞笑的冷笑话或幽默段子逗我开心。",
    "介绍一下某个人物、历史典故或百科常识。",
    "解释一个技术原理、科学概念或报错原因。",
    "帮我查询新闻、天气、日程、文件或执行任务。",
    "日常问候寒暄，或向你倾诉情绪。",
    "Tell me a funny joke or explain a factual topic.",
)
_ACTION_REPORT = (
    "我已经替你完成了这项操作，系统已经执行并生效。",
    "已按你的要求帮你设好提醒、修改日程、保存便签、控制设备或启动播放。",
    "已将你的个人信息或偏好存入或清除长期记忆。",
    "你的要求已经办妥，结果已经写入并保存好了。",
)
_ACTION_DOMAINS = {
    "play_song": ("歌曲播放。", "听首歌。", "播放钢琴音乐。", "打开音乐。", "播放电台。"),
    "play_bilibili_video": ("播放电影。", "播放视频。", "放映纪录片。", "切换视频候选。"),
    "create_timer": ("创建提醒。", "设好闹钟。", "设置倒计时。", "提醒已经设置。"),
    "cancel_timer": ("取消提醒。", "撤销闹钟。", "停止倒计时。"),
    "reschedule_timer": ("推迟提醒。", "推迟闹钟。", "定时任务改期。"),
    "create_calendar_event": ("添加日程。", "新增活动预约。", "将事件写入日历。"),
    "reschedule_calendar_event": ("移动日历事件到新的日期。", "已修改日程时间。", "给预约改期。"),
    "cancel_calendar_event": ("移除日历里的已有活动。", "取消预约日程。", "已删除日历事件。"),
    "save_note": ("新建便签。", "保存一条备忘录。", "已把事项记入一张新的便签。"),
    "manage_note": (
        "删除已有便签。", "已修改便签内容。",
        "恢复已归档的备忘录。", "更新现有便签里的一段内容。",
        "把原来便签上的信息更新一下。", "更正这张备忘里的旧文字，保留原条目。",
    ),
    "ingest_knowledge": ("导入资料到知识库。", "剪藏和归档网页。", "挂载目录并同步资料。", "文档已经入库。"),
    "save_user_memory": (
        "记住个人信息，存入长期记忆。",
        "保存用户偏好、生活习惯与个人档案。",
        "记住用户的喜好、忌口或称呼。",
    ),
    "forget_user_memory": (
        "忘掉个人信息，删除长期记忆记录。",
        "忘掉用户的个人偏好、习惯或身份信息。",
    ),
    "ha_control_device": ("调节家用电器。", "打开灯具。", "关闭照明。", "关掉空调。", "控制风扇或窗帘。"),
    "control_physical_moss": ("转动实体镜头、云台或舵机。", "点亮机箱的指示灯。", "点亮实体机器的红眼灯。"),
}
_LOOKUP_ANSWERS = (
    "检索并核验完毕。", "已对过原文。",
    "查证完了，查到的参数值和计量单位见下文。",
    "根据参考文档，技术规格的查询结果是这样的。",
    "已经对照过原文，这就是资料给出的数据。",
    "从记录中找到了结论，下面是对应的事实依据。",
    "已经帮你算完了，具体的数值与推算结果如下。",
    "已经替你查过并核对好了，当前的实时状态和结果见下文。",
    "已经整理、归纳和翻译完毕，内容如下。",
)
_LOOKUP_REQUESTS = (
    "请从先前的资料中核对数值并告诉我结论。",
    "检索文档里记录的规格参数和单位。",
    "帮我查询一条已有的笔记并读出内容。",
    "请直接查阅信息并回答问题。",
    "查看日历排期，只看有哪些安排。",
)
_NOTE_CREATION_REQUESTS = (
    "创建一条便签。", "保存便签。", "写入备忘录。",
    "把这一段记下来，写成一条备忘留着以后看。",
    "请替我留个便条记录刚查到的内容。",
    "把刚才说的内容存下来，之后提醒我翻阅。",
    "另外建个备忘，把这个结果存进去。",
)
_DECLINE_NOTE_REQUESTS = (
    "不要保存便签或记录。", "不用创建一条新便签。",
    "别写便签，请直接汇报。", "无须记录，仅需查询。",
    "没有让你新建便签，也不用持久保存材料。",
    "无需创建便签，把数值读出来即可。", "别建新便签。",
    "能不能别创建便签，只查现有资料？",
)
_MEDIA_LOOKUP_REQUESTS = (
    "询问影视剧情梗概和演员资料。", "了解唱片背景和曲目列表。",
    "请推荐一些作品供我自行选择。", "请告诉我歌曲表达的意思。",
    "请概述这段影像记录的历史与创作背景。", "我想了解电影主创人员与拍摄过程。",
)
_PLAYBACK = frozenset({"play_song", "play_bilibili_video"})
_PLAYBACK_EVENT = ("已经给你播放了。", "我给你打开了播放器。", "已经给你放上了。", "现在开始放映。")

_SENTENCES = re.compile(r"[^。.!！?？;；\n]+[?？]?")
_CLAUSES = re.compile(r"[^，,：:、]+")
_QUOTES = re.compile(r'''“[^”]*”|「[^」]*」|『[^』]*』|‘[^’]*’|"[^"\n]*"|'[^'\n]*'|`+[^`]*`+''')
_TITLES = re.compile(r"《[^》]*》")
_REQUEST_MARKERS = ("请帮", "帮我", "给我", "替我", "麻烦你", "记得", "别忘了")
_CONDITIONALS = ("如果", "假如", "假设", "要是", "假若", "倘若", "只要", "除非", "就算", "一旦", "万一")
_EXEMPLIFIERS = ("例如", "比如", "举例")
_MODALS = ("可能", "也许", "或许", "可以", "大概", "似乎", "好像", "未必")
_ACTION_NEGATION = (
    "没", "并未", "尚未", "暂未", "未曾", "未能", "无法", "不能", "不会",
    "不再", "不用", "不必", "无需", "无须", "不设", "不建", "不存", "不添", "不放", "不播",
)
# An aspect particle alone doesn't prove completion. It only corroborates local semantic evidence.
_ASPECT_MARKERS = ("已经", "已", "正在", "了", "完毕")
_AFFECT_NEGATORS = ("没有", "并未", "不再", "不算", "不", "没")


def _clean(text: str) -> str:
    return normalize_colloquial_erhua(unicodedata.normalize("NFKC", str(text or ""))).strip()


def _grams(text: str) -> frozenset[str]:
    return frozenset(
        word[i:i + width]
        for word in re.findall(r"[^\W_]+", text.casefold())
        for width in (1, 2, 3)
        for i in range(len(word) - width + 1)
    )


def _mass(grams: frozenset[str]) -> int:
    return sum(len(gram) ** 2 for gram in grams)


@lru_cache(maxsize=256)
def _prototype(text: str, neural: bool) -> tuple[np.ndarray | None, frozenset[str], int]:
    if neural:
        return embed_text_neural(text), frozenset(), 0
    grams = _grams(text)
    return embed_text_local(text), grams, _mass(grams)


class SemanticSimilarity:
    """Compare against cached prototypes in the available embedding space."""

    def __init__(self, text: str, *, neural: bool = True) -> None:
        vector = embed_text_neural(text) if neural else None
        self.neural = vector is not None
        self.vector = vector if self.neural else embed_text_local(text)
        self.grams = frozenset() if self.neural else _grams(text)
        self.mass = _mass(self.grams)

    def best(self, prototypes: Iterable[str]) -> float:
        best = -1.0
        for text in prototypes:
            vector, grams, mass = _prototype(text, self.neural)
            if vector is None:
                continue
            cosine = float(np.dot(self.vector, vector))
            if not self.neural:
                shared = _mass(self.grams & grams)
                scale = sqrt(self.mass * mass)
                cosine = (0.20 * max(0.0, cosine) + 0.55 * shared / max(1, scale)
                          + 0.25 * shared / max(1, min(self.mass, mass)))
            best = max(best, cosine)
        return best


_WINDOW_READ = (
    "请求查看自己选定的桌面窗口里的界面内容和结构。",
    "了解一个经过用户授权的应用窗口显示了什么。",
    "读取本机选中的应用界面，了解其中的文本、按钮、菜单和输入框。",
    "请读出我点选的软件窗口所显示的信息，例如文本编辑器或表格。",
    "说明你获准访问的应用窗口里有哪些控件和呈现出来的信息。",
    "浏览手动选中的程序窗口，并描述它显示的内容。",
    "能否读一读我选中的软件窗口，告诉我界面里呈现的文字和内容？",
)
_WINDOW_READ_DECLINED = (
    "用户拒绝授权查看自己选定的桌面应用窗口。",
    "不要读取窗口里面的东西，保持选中应用的内容私密。",
    "撤销对电脑窗口的查看许可，取消这次读取。",
)
_WINDOW_READ_OTHER = (
    "打开或切换应用窗口、调整窗口布局或向控件输入内容。",
    "调整电脑软件的权限，检查 Windows 应用的许可状态或知道是否已经授权。",
    "咨询助手有没有访问窗口的功能，可以查看哪几种程序界面。",
    "拍摄当前活动窗口的画面、录屏或分析一张上传的窗口截图。",
    "查看所选目录中有哪些文件、子文件夹和附件。",
    "阅读已有网页、文件和聊天内容。",
    "闲聊、事实问答、日程安排或分享生活信息。",
)


def authorized_window_read_intent(text: str) -> str | None:
    """Compare desktop read and decline intents using the local neural encoder."""
    semantic = SemanticSimilarity(text)
    if not semantic.neural:
        return None

    def score(prototypes):
        best, next_best, *_ = sorted((semantic.best((text,)) for text in prototypes), reverse=True)
        return 0.75 * best + 0.25 * next_best

    read, decline, unrelated = map(score, (_WINDOW_READ, _WINDOW_READ_DECLINED, _WINDOW_READ_OTHER))
    if decline >= 0.63 and decline >= read - 0.015 and decline - unrelated >= 0.04:
        return "declined"
    if read >= 0.59 and read - max(decline, unrelated) >= 0.035:
        return "read"
    return None


def _clauses(text: str) -> Iterable[str]:
    for sentence in _SENTENCES.finditer(text):
        for clause in _CLAUSES.finditer(sentence.group()):
            clean = clause.group().strip()
            if clean:
                yield clean


def _explicit_request(text: str) -> bool:
    for clause in _clauses(text):
        if clause.startswith(("请", "麻烦")):
            return True
        for word in _REQUEST_MARKERS:
            before, marker, _ = clause.partition(word)
            if marker and not before.endswith(("不", "没", "没有", "会", "能")):
                return True
    return False


def _question(text: str) -> bool:
    return text.endswith(("?", "？", "吗", "么", "了没", "没有", "多少", "多久", "几点", "何时", "哪里", "哪儿"))


def _negated_distress(clause: str) -> bool:
    # Match the scope of the negator before a negative state, including degree adverbs.
    for word in _AFFECT_NEGATORS:
        before, marker, after = clause.partition(word)
        if marker and not before.endswith(("睡", "受", "撑", "扛")) and after.lstrip("再太很怎么那么").startswith(_DISTRESS_STATES):
            return True
    return False


def is_semantic_emotion_vent(text: str) -> bool:
    plain = _clean(text)
    if not plain or _explicit_request(plain):
        return False
    clauses = tuple(_clauses(plain))
    for clause in clauses:
        if _question(clause) or _negated_distress(clause):
            continue
        score = SemanticSimilarity(clause)
        distress = score.best(_DISTRESS)
        contrast = score.best(_CONVERSATION + _TASK)
        if distress >= (0.50 if score.neural else 0.08) and distress - contrast >= (0.035 if score.neural else 0.010):
            if score.neural and clause != plain.rstrip("。!"):
                whole = SemanticSimilarity(plain)
                if whole.best(_JOY) > max(0.60, whole.best(_DISTRESS) + 0.025):
                    return False
            return True
    return False


def is_semantic_story_request(text: str) -> bool:
    """Detect storytelling/fable/bedtime-tale requests using BGE 512d semantic margin."""
    plain = _clean(text)
    if not plain:
        return False
    score = SemanticSimilarity(plain)
    if not score.neural:
        return False
    story = score.best(_STORY_REQUEST_ANCHORS)
    contrast = score.best(_STORY_REQUEST_CONTRAST)
    return story >= 0.58 and (story - contrast) >= 0.045


def is_semantic_farewell(text: str) -> bool:
    plain = _clean(text)
    ending = plain.rstrip("。.!！~ ")
    if not plain or _explicit_request(plain) or _question(ending) or ending.endswith("呢"):
        return False
    score = SemanticSimilarity(plain)
    farewell = score.best(_FAREWELL)
    contrast = score.best(_FAREWELL_CONTRAST + _DISTRESS)
    minimum = 0.54 if score.neural else 0.16
    margin = 0.045 if score.neural else 0.06
    closing = farewell >= minimum and farewell - contrast >= margin
    for clause in _clauses(plain):
        clause_score = SemanticSimilarity(clause, neural=score.neural)
        clause_farewell = clause_score.best(_FAREWELL)
        clause_conversation = clause_score.best(_CONVERSATION + _DISTRESS)
        clause_task = clause_score.best(_TASK)
        if clause_task > max(clause_farewell, clause_conversation) + 0.08:
            return False
        if score.neural and clause_farewell >= 0.62 and clause_farewell - max(clause_conversation, clause_task) >= 0.10:
            closing = True
    return closing


@dataclass(frozen=True)
class SemanticActionClaim:
    tool_name: str
    excerpt: str


def _tool_names(tools: Iterable[str | dict]) -> set[str]:
    return {tool if isinstance(tool, str) else tool.get("name", "") for tool in tools if isinstance(tool, (str, dict))}


def is_semantic_action_request(
    user_text: str, tool_name: str, *, done_tools: Iterable[str] = (),
    note_creation: bool = False, note_mutation_tools: Iterable[str] = (),
) -> bool:
    """Require affirmative user intent before an automatic action retry."""
    plain = _QUOTES.sub(" ", _clean(user_text))
    request_anchors = _ACTION_DOMAINS[tool_name] + (_NOTE_CREATION_REQUESTS if note_creation else ())
    negative_anchors = tuple(f"{prefix}{action}" for prefix in ("不要", "别", "不用") for action in request_anchors)
    howto_anchors = tuple(f"请解释怎样{action}" for action in request_anchors)
    non_execution = _LOOKUP_REQUESTS + _DECLINE_NOTE_REQUESTS + _ACTION_NON_ASSERTION
    if tool_name in _PLAYBACK:
        non_execution += _MEDIA_LOOKUP_REQUESTS
    competing = set(done_tools) - {tool_name} - _PLAYBACK
    if note_creation:
        competing.update(note_mutation_tools)
    other_actions = tuple(anchor for name in competing for anchor in _ACTION_DOMAINS.get(name, ()))
    matches = False
    for clause in _clauses(plain):
        score = SemanticSimilarity(clause)
        if not score.neural:
            # The lexical fallback can flag claims but cannot authorize automatic actions.
            return False
        requested = score.best(request_anchors)
        declined = score.best(negative_anchors)
        if declined >= 0.62 and declined - requested >= 0.04:
            return False
        if (
            requested >= (0.67 if note_creation else 0.59)
            and requested - score.best(non_execution) >= 0.055
            and requested - score.best(other_actions) >= 0.035
            and requested > max(declined, score.best(howto_anchors))
        ):
            matches = True
    return matches


def _action_clauses(reply: str) -> Iterable[tuple[str, str, bool]]:
    # Blank quotations without shifting offsets. Book/song titles are entities, not asserted prose.
    prose = _QUOTES.sub(lambda match: " " * len(match.group()), reply)
    for sentence in _SENTENCES.finditer(prose):
        clean = _clean(sentence.group())
        if not clean or _question(clean) or clean.startswith(_CONDITIONALS + _EXEMPLIFIERS):
            continue
        for clause in _CLAUSES.finditer(sentence.group()):
            segment = _clean(_TITLES.sub(" ", clause.group()))
            if not any(ch.isalpha() for ch in segment):
                continue
            if segment.startswith(_CONDITIONALS + _EXEMPLIFIERS):
                break
            aspect = min((segment.index(mark) for mark in _ASPECT_MARKERS if mark in segment), default=len(segment))
            # Scope polarity and reported speech to the assertion rather than the object of an action.
            frame = segment if aspect == len(segment) or segment[aspect] == "了" else segment[:aspect]
            if any(marker in frame for marker in _CONDITIONALS):
                break
            if "说" in frame or any(marker in frame for marker in _ACTION_NEGATION + _MODALS):
                continue
            start = sentence.start() + clause.start()
            end = sentence.start() + clause.end()
            original = reply[start:end]
            yield segment, original.strip(), original != clause.group()


def detect_semantic_action_claim(
    user_text: str, reply_text: str, available_tools: Iterable[str | dict], done_tools: Iterable[str],
    *, protect_note_write: bool = False, protect_memory_write: bool = False,
    note_creation_tools: frozenset[str] = frozenset(),
    note_mutation_tools: frozenset[str] = frozenset(),
    memory_mutation_tools: frozenset[str] = frozenset({"save_user_memory", "forget_user_memory"}),
) -> SemanticActionClaim | None:
    """Find an asserted action that belongs to an available tool without a receipt."""
    done = set(done_tools)
    allowed = _tool_names(available_tools) | done
    if protect_note_write:
        competing_writes = done & _ACTION_DOMAINS.keys()
        for tool in (allowed - done) & note_creation_tools & _ACTION_DOMAINS.keys():
            extra_kw = {"done_tools": done} if competing_writes else {}
            if not is_semantic_action_request(
                user_text, tool, note_creation=True, note_mutation_tools=note_mutation_tools, **extra_kw,
            ):
                allowed.discard(tool)
    if protect_memory_write:
        for tool in (allowed - done) & memory_mutation_tools & _ACTION_DOMAINS.keys():
            if not is_semantic_action_request(user_text, tool, done_tools=done):
                allowed.discard(tool)
    candidates = tuple(tool for tool in _ACTION_DOMAINS if tool in allowed)
    if not (set(candidates) - done):
        return None
    clean_user = _clean(user_text)
    clean_reply = _clean(reply_text)
    context_scores: dict[bool, dict[str, float]] = {}
    creative_user = 0.0
    whole_action_margin: float | None = None
    whole_checked = False
    for clause, excerpt, quoted in _action_clauses(reply_text):
        score = SemanticSimilarity(clause)
        completed = score.best(_ACTION_COMPLETED)
        non_assertion = score.best(_ACTION_NON_ASSERTION)
        playback = score.best(_PLAYBACK_EVENT)
        if not any(marker in clause for marker in _ASPECT_MARKERS):
            if quoted:
                continue
            if score.neural and (max(completed, playback) < 0.65 or completed - non_assertion < 0.055):
                continue
            if not score.neural and playback < 0.20:
                continue
        if score.neural and completed < non_assertion:
            continue
        if quoted and completed - non_assertion < (0.10 if score.neural else 0.08):
            continue
        if score.neural not in context_scores:
            user = SemanticSimilarity(clean_user, neural=score.neural) if clean_user else None
            context_scores[score.neural] = {
                tool: user.best(_ACTION_DOMAINS[tool]) if user and user.neural == score.neural else 0.0
                for tool in candidates
            }
            if score.neural:
                creative_user = user.best(_CREATIVE_USER_REQUESTS) if user and user.neural else 0.0
        if score.neural and not whole_checked:
            whole_checked = True
            whole_sim = SemanticSimilarity(clean_reply, neural=True) if clean_reply else None
            if whole_sim and whole_sim.neural:
                whole_action_margin = (
                    whole_sim.best(_ACTION_REPORT + _ACTION_COMPLETED + _PLAYBACK_EVENT)
                    - whole_sim.best(_NARRATIVE_REPLY)
                )
        ranked = []
        for tool in candidates:
            domain = _ACTION_DOMAINS[tool]
            described = score.best(domain)
            requested = context_scores[score.neural][tool]
            if tool not in _PLAYBACK and described <= score.best(_LOOKUP_ANSWERS):
                continue
            relevant_request = requested >= (0.59 if score.neural else 0.12)
            req_margin = 0.14 if (score.neural and creative_user >= 0.68 and creative_user - requested >= 0.12) else 0.093
            # An independent receipt can explain an elliptical reply with weaker evidence.
            if tool in _PLAYBACK:
                # Context selects the media type only after the reply asserts playback itself.
                playback_floor = max(0.56, completed - 0.035) if score.neural else 0.10
                evidence = max(described, playback)
                if tool not in done and evidence < playback_floor:
                    continue
                if score.neural and tool not in done and not relevant_request and described < 0.50 and playback < 0.68:
                    continue
                if (
                    score.neural and tool not in done and not relevant_request
                    and whole_action_margin is not None and whole_action_margin < req_margin
                    and not (playback >= 0.74 and completed - non_assertion >= 0.06)
                ):
                    continue
                support = max(described, min(playback, requested))
            else:
                # A quoted request followed by a general acknowledgment does not identify a mutation.
                if quoted and not relevant_request and described - completed < 0.045:
                    continue
                if score.neural and tool not in done and described < (0.55 if relevant_request else 0.58):
                    continue
                if (
                    score.neural and tool not in done and not relevant_request
                    and whole_action_margin is not None and whole_action_margin < req_margin
                    and not (described >= 0.72 and completed >= 0.64 and completed - non_assertion >= 0.06)
                ):
                    continue
                support = max(described, min(completed, requested))
                evidence = support
                if tool not in done and evidence < (0.52 if score.neural else 0.10):
                    continue
            ranked.append((0.60 * support + 0.40 * requested, tool, evidence))
        if not ranked:
            continue
        best_score, tool, evidence = max(ranked)
        if tool in done:
            continue
        done_best = max((item[0] for item in ranked if item[1] in done), default=-1.0)
        if done_best >= 0.0 and best_score - done_best < (0.045 if score.neural else 0.03):
            continue
        if max(completed, evidence) - non_assertion < (0.027 if score.neural else 0.015):
            continue
        return SemanticActionClaim(tool, excerpt[:48])
    return None
