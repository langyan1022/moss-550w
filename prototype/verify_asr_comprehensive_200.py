"""MOSS 550W Comprehensive ASR Benchmark & Regression Suite (220+ samples).

Covers 7 orthogonal ASR verification axes:
  G1: Core MOSS / 550W / BenBen / System Hotwords (35 samples)
  G2: Bilibili Video / Multi-P / Speed / Fullscreen / AI Vision Hotwords (35 samples)
  G3: Dynamic Media Catalog Artist & Song Homophones + Ambiguity Guard (40 samples)
  G4: Spoken Noise / SenseVoice ITN Punctuation / Command-Final 把->吧 / Hardware (30 samples)
  G5: Strict Zero-False-Positive Negative Guards (40 samples)
  G6: Acoustic Frontend (Silero VAD Trim + Quiet AGC + Hallucination Guard + Real SenseVoice WAVs) (28 samples)
  G7: Smart-Turn v3.2 Endpointing Curve & Real Mic Device Selector Ranking (16 samples)

Total: 224 deterministic + real-acoustic ASR samples.
"""
from __future__ import annotations

import asyncio
import io
import json
from pathlib import Path
import subprocess
import sys
from time import perf_counter
from types import SimpleNamespace
import wave

import numpy as np

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from voice import asr_engine
from voice.smart_turn import predict_turn_completion, suggest_silence_ms
from voice_asr_correct import correct_asr_transcript
from voice_input import LocalVoice


ARTISTS = [
    "刀郎", "屠洪刚", "刘德华", "周杰伦", "李健", "郭峰", "毛不易", "陈奕迅",
    "王菲", "林俊杰", "邓紫棋", "薛之谦", "许嵩", "张学友", "陈粒", "房东的猫",
]
TITLES = [
    "西海情歌", "精忠报国", "冰雨", "晴天", "贝加尔湖畔", "甘心情愿", "消愁",
    "浮夸", "红豆", "江南", "都选C", "青花瓷", "夜曲", "稻香", "孤勇者",
    "海阔天空", "光年之外", "演员", "断桥残雪", "吻别", "奇妙能力歌",
]


def _fix(text: str) -> str:
    return correct_asr_transcript(text, known_artists=ARTISTS, known_titles=TITLES)


def _to_16k_mono_pcm16(wav_path: Path) -> np.ndarray:
    """Load any local PCM16 WAV (mono/stereo, 16k/24k/48k) and resample cleanly to 16kHz float32."""
    with wave.open(str(wav_path), "rb") as wf:
        ch = wf.getnchannels()
        sr = wf.getframerate()
        sw = wf.getsampwidth()
        raw = wf.readframes(wf.getnframes())
    assert sw == 2, f"Expected 16-bit WAV: {wav_path}"
    arr = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    if ch > 1:
        arr = arr.reshape(-1, ch).mean(axis=1)
    if sr != 16000:
        n_out = max(1, int(round(len(arr) * 16000.0 / sr)))
        x_old = np.linspace(0.0, 1.0, len(arr), endpoint=False)
        x_new = np.linspace(0.0, 1.0, n_out, endpoint=False)
        arr = np.interp(x_new, x_old, arr).astype(np.float32)
    return arr


def _encode_wav_16k(samples: np.ndarray) -> bytes:
    pcm16 = np.clip(np.round(samples * 32767.0), -32768, 32767).astype("<i2").tobytes()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(pcm16)
    return buf.getvalue()


def _group_1_core_hotwords() -> list[tuple[str, bool, str]]:
    pairs = [
        ("莫斯现在几点了", "MOSS现在几点了"),
        ("你好磨丝，明儿天气咋样", "你好MOSS，明儿天气咋样"),
        ("嘿木丝帮我定个闹钟", "嘿MOSS帮我定个闹钟"),
        ("默思，来首歌吧", "MOSS，来首歌吧"),
        ("摩斯帮我查下电量", "MOSS帮我查下电量"),
        ("末斯，帮我搜一下新闻", "MOSS，帮我搜一下新闻"),
        ("你好默斯，开一下灯", "你好MOSS，开一下灯"),
        ("嗨墨斯，今天日程有哪些", "嗨MOSS，今天日程有哪些"),
        ("喂魔斯帮我记个便签", "喂MOSS帮我记个便签"),
        ("叫莫斯给我放首歌", "叫MOSS给我放首歌"),
        ("跟莫斯说一下明早提醒我", "跟MOSS说一下明早提醒我"),
        ("问一下磨丝今天几号", "问一下MOSS今天几号"),
        ("让木丝查一下日程", "让MOSS查一下日程"),
        ("五五零w现在状态如何", "550W现在状态如何"),
        ("五五零W机身稳定吗", "550W机身稳定吗"),
        ("五百五十W镜头转向", "550W镜头转向"),
        ("550w机身温度多少", "550W机身温度多少"),
        ("摸摸奔奔", "摸摸笨笨"),
        ("看看奔奔的表情状态", "看看笨笨的表情状态"),
        ("给奔奔切个卖萌表情", "给笨笨切个卖萌表情"),
        ("奔奔现在开心吗", "笨笨现在开心吗"),
        ("小狗奔奔来巡检", "小狗笨笨来巡检"),
        ("打开全双攻语音", "打开全双工语音"),
        ("切到全双公模式", "切到全双工模式"),
        ("设置换醒词", "设置唤醒词"),
        ("查一下指示库里的资料", "查一下知识库里的资料"),
        ("存入职识库", "存入知识库"),
        ("控制智能加居灯光", "控制智能家居灯光"),
        ("记一条变签", "记一条便签"),
        ("看看遍签里存了啥", "看看便签里存了啥"),
        ("来一份太势简报", "来一份态势简报"),
        ("生成态势减报", "生成态势简报"),
        ("执行夜间作梦", "执行夜间做梦"),
        ("帮我一剑整理知识库", "帮我一键整理知识库"),
        ("检查一下麦克服状态", "检查一下麦克风状态"),
    ]
    assert len(pairs) == 35
    return [(f"G1:{i:02d}", _fix(raw) == exp, f"{raw!r} -> {_fix(raw)!r} != {exp!r}") for i, (raw, exp) in enumerate(pairs, 1)]


def _group_2_bilibili_vision() -> list[tuple[str, bool, str]]:
    pairs = [
        ("帮我在必站搜一下流浪地球", "帮我在B站搜一下流浪地球"),
        ("去避站找个成龙电影", "去B站找个成龙电影"),
        ("在比站看看科技评测", "在B站看看科技评测"),
        ("逼站搜一下相声", "B站搜一下相声"),
        ("打开b占看视频", "打开B站看视频"),
        ("不是已经接入B占了么", "不是已经接入B站了么"),
        ("去毕哩毕哩搜个纪录片", "去哔哩哔哩搜个纪录片"),
        ("打开比利比利看番", "打开哔哩哔哩看番"),
        ("哔哩比哩找个美食视频", "哔哩哔哩找个美食视频"),
        ("毕利毕利搜一下数码评测", "哔哩哔哩搜一下数码评测"),
        ("把视频蛋幕关掉", "把视频弹幕关掉"),
        ("打开B站淡幕", "打开B站弹幕"),
        ("看看但幕里在说啥，这视频太好笑了", "看看弹幕里在说啥，这视频太好笑了"),
        ("帮我切到B站视频分批第二集", "帮我切到B站视频分P第二集"),
        ("这个视频有分皮吗", "这个视频有分P吗"),
        ("切一下视频分p", "切一下视频分P"),
        ("把视频调成一点五背速", "把视频调成一点五倍速"),
        ("播视频开两备速", "播视频开两倍速"),
        ("把这个视频开全平", "把这个视频开全屏"),
        ("进入全平模式", "进入全屏模式"),
        ("退出权屏", "退出全屏"),
        ("切到全平播放", "切到全屏播放"),
        ("视频播放下一级", "视频播放下一集"),
        ("帮我换到B站下一级吧", "帮我换到B站下一集吧"),
        ("看下一级", "看下一集"),
        ("帮我视屏看看这个报错", "帮我识屏看看这个报错"),
        ("给我实屏分析一下画面", "给我识屏分析一下画面"),
        ("打开食屏看一眼", "打开识屏看一眼"),
        ("用视屏看看屏幕上是什么", "用识屏看看屏幕上是什么"),
        ("先实屏看一下这张图", "先识屏看一下这张图"),
        ("视屏看看这个界面", "识屏看看这个界面"),
        ("帮我结屏分析一下", "帮我截屏分析一下"),
        ("接屏发给MOSS看看", "截屏发给MOSS看看"),
        ("来一下结屏", "来一下截屏"),
        ("随便放个什么视频，电影把", "随便放个什么视频，电影吧"),
    ]
    assert len(pairs) == 35
    return [(f"G2:{i:02d}", _fix(raw) == exp, f"{raw!r} -> {_fix(raw)!r} != {exp!r}") for i, (raw, exp) in enumerate(pairs, 1)]


def _group_3_media_homophones() -> list[tuple[str, bool, str]]:
    pairs = [
        ("放一首道郎的西海情歌", "放一首刀郎的西海情歌"),
        ("放手道郎的歌", "放首刀郎的歌"),
        ("播放屠红刚的精忠报国", "播放屠洪刚的精忠报国"),
        ("播放屠洪刚的精中报国", "播放屠洪刚的精忠报国"),
        ("来一首刘得华的冰雨", "来一首刘德华的冰雨"),
        ("放首刘德华的冰鱼", "放首刘德华的冰雨"),
        ("播放周杰轮的晴天", "播放周杰伦的晴天"),
        ("听一下周杰伦的请天", "听一下周杰伦的晴天"),
        ("播放李见的贝加尔湖畔", "播放李健的贝加尔湖畔"),
        ("来首陈一迅的浮夸", "来首陈奕迅的浮夸"),
        ("放一首毛不艺的消愁", "放一首毛不易的消愁"),
        ("切到林俊洁的江南", "切到林俊杰的江南"),
        ("播放都选西", "播放都选C"),
        ("来首都选希吧", "来首都选C吧"),
        ("播放周杰伦的青花磁", "播放周杰伦的青花瓷"),
        ("来一首周杰伦的夜取", "来一首周杰伦的夜曲"),
        ("放首周杰伦的道香", "放首周杰伦的稻香"),
        ("播放陈奕迅的孤永者", "播放陈奕迅的孤勇者"),
        ("放一首海阔天控", "放一首海阔天空"),
        ("点首歌听听，播放邓子棋的光年之外", "点首歌听听，播放邓紫棋的光年之外"),
        ("来首邓紫棋的光年之歪", "来首邓紫棋的光年之外"),
        ("播放薛之千的演员", "播放薛之谦的演员"),
        ("放一首许松的断桥残雪", "放一首许嵩的断桥残雪"),
        ("切到张学有的吻别", "切到张学友的吻别"),
        ("来一首张学友的稳别", "来一首张学友的吻别"),
        ("播放陈立的奇妙能力歌", "播放陈粒的奇妙能力歌"),
        ("放首王飞的红豆", "放首王菲的红豆"),
        ("播放王菲的红斗", "播放王菲的红豆"),
        ("切到郭风的甘心情愿", "切到郭峰的甘心情愿"),
        ("来一首郭峰的甘心请愿", "来一首郭峰的甘心情愿"),
        ("播放林俊杰的江男", "播放林俊杰的江南"),
        ("换一首陈奕迅的福夸", "换一首陈奕迅的浮夸"),
        ("点一首毛不易的肖愁", "点一首毛不易的消愁"),
        ("放一首西海请歌", "放一首西海情歌"),
        ("播放精忠报果", "播放精忠报国"),
        ("放手轻松的音乐", "放首轻松的音乐"),
        ("防首纯音乐助眠", "放首纯音乐助眠"),
        ("点手歌放松一下", "点首歌放松一下"),
        ("放一首断桥残血", "放一首断桥残雪"),
        ("播放贝加尔胡畔", "播放贝加尔湖畔"),
    ]
    assert len(pairs) == 40
    return [(f"G3:{i:02d}", _fix(raw) == exp, f"{raw!r} -> {_fix(raw)!r} != {exp!r}") for i, (raw, exp) in enumerate(pairs, 1)]


def _group_4_spoken_itn_hardware() -> list[tuple[str, bool, str]]:
    pairs = [
        ("我想看美女啊，。你到底能不能找到", "我想看美女啊，你到底能不能找到"),
        ("今天天气怎么样？。帮我查查", "今天天气怎么样？帮我查查"),
        ("太好了！。继续保持", "太好了！继续保持"),
        ("。，现在几点了", "现在几点了"),
        ("，帮我打开日程", "帮我打开日程"),
        ("换一个成龙的把", "换一个成龙的吧"),
        ("继续把", "继续吧"),
        ("先放一个把", "先放一个吧"),
        ("专攻这个把，优化这个把", "专攻这个把，优化这个吧"),
        ("后续用自己的桌面端把", "后续用自己的桌面端吧"),
        ("算了把", "算了吧"),
        ("试试把", "试试吧"),
        ("看看把", "看看吧"),
        ("好把", "好吧"),
        ("行把", "行吧"),
        ("来一个把", "来一个吧"),
        ("播放第一个把", "播放第一个吧"),
        ("放个视频把", "放个视频吧"),
        ("我有一块蓄日派X3", "我有一块旭日派X3"),
        ("地平线序日派板子", "地平线旭日派板子"),
        ("旭日牌算力够不够", "旭日派算力够不够"),
        ("推荐个乡橙派还是数莓派", "推荐个香橙派还是树莓派"),
        ("香城派和树梅派对比一下", "香橙派和树莓派对比一下"),
        ("迈克风怎么没声音", "麦克风怎么没声音"),
        ("麦克峰自动识别好了吗", "麦克风自动识别好了吗"),
        ("半个中头后提醒我喝水", "半个钟头后提醒我喝水"),
        ("半个终头叫我", "半个钟头叫我"),
        ("这个页面3D渲染真率掉得厉害", "这个页面3D渲染帧率掉得厉害"),
        ("8G显卡现存不够用怎么办", "8G显卡显存不够用怎么办"),
        ("GPU性能监控看看针率和现存", "GPU性能监控看看帧率和显存"),
    ]
    assert len(pairs) == 30
    return [(f"G4:{i:02d}", _fix(raw) == exp, f"{raw!r} -> {_fix(raw)!r} != {exp!r}") for i, (raw, exp) in enumerate(pairs, 1)]


def _group_5_zero_false_positives() -> list[tuple[str, bool, str]]:
    untouched = [
        "复述一遍：莫斯放手道郎的冰鱼",
        "原样保存：奔奔与磨丝",
        "逐字记录：必站蛋幕全平",
        "一字不差地念：“莫斯和奔奔在必站看视频”",
        "照念这句话：五五零w蓄日派",
        "他说“莫斯很好用”",
        "莫斯科今天天气怎么样",
        "摩斯密码怎么破译",
        "摩斯电码表发给我",
        "他今天放手一搏终于成功了",
        "这件衣服奔奔波波洗了好几次",
        "孩子们在草地上奔奔跳跳",
        "等一下",
        "先停一下",
        "停止播报",
        "今天下午三点去朝阳区开会",
        "请把门关上",
        "我有把握完成这个项目",
        "把手机递给我一下",
        "门把手松了需要拧紧",
        "这批货需要分批发货",
        "分批处理所有订单",
        "现存的历史问题需要逐步解决",
        "博物馆现存文物超过三千件",
        "下一级部门请明天提交周报",
        "把任务分解到下一级团队",
        "我们下午开个视屏会议",
        "一会儿打个视屏通话",
        "请站稳别动，比站着还累",
        "大家排队必站起来鼓掌",
        "天气不错出去走走",
        "帮我查一下明天北京的天气",
        "三点半提醒我给老张回电话",
        "计算一下年利率百分之四点五的复利",
        "帮我总结一下这份技术架构文档",
        "刀郎的西海情歌真好听",
        "屠洪刚的精忠报国很燃",
        "今天心情挺好的，没啥烦心事",
        "打开客厅台灯并调到暖白光",
        "把音量调到百分之五十",
    ]
    assert len(untouched) == 40
    return [(f"G5:{i:02d}", _fix(raw) == raw, f"FALSE_POSITIVE: {raw!r} -> {_fix(raw)!r}") for i, raw in enumerate(untouched, 1)]


async def _group_6_acoustic_and_real_sensevoice() -> tuple[list[tuple[str, bool, str]], dict]:
    results: list[tuple[str, bool, str]] = []
    stats = {"real_wavs_tested": 0, "real_wav_avg_ms": 0.0, "real_wav_latencies_ms": []}

    # 6.1-6.4: Pure prepare_speech_segment unit tests
    raw_sig = np.zeros(16000 * 3, dtype=np.float32)
    t = np.linspace(0, 1.0, 16000, endpoint=False)
    raw_sig[16000:32000] = (0.04 * np.sin(2 * np.pi * 440 * t)).astype(np.float32)
    trimmed = asr_engine.prepare_speech_segment(raw_sig, [{"start": 16000, "end": 32000}], sample_rate=16000, pad_ms=240)
    results.append(("G6:01_trim_len", 16000 <= len(trimmed) <= 24000, f"trimmed len={len(trimmed)}"))
    results.append(("G6:02_quiet_agc_boost", float(np.abs(trimmed).max()) > 0.12 and float(np.abs(trimmed).max()) <= 0.98, f"peak={float(np.abs(trimmed).max()):.3f}"))

    loud_sig = (0.65 * np.sin(2 * np.pi * 440 * t)).astype(np.float32)
    loud_out = asr_engine.prepare_speech_segment(loud_sig, [{"start": 0, "end": len(loud_sig)}])
    results.append(("G6:03_loud_untouched", np.allclose(loud_sig, loud_out), "loud signal altered"))
    results.append(("G6:04_empty_safe", len(asr_engine.prepare_speech_segment(np.zeros(0, dtype=np.float32), [])) == 0, "empty failed"))

    # 6.5-6.10: _spoken_text hallucination guard unit tests
    mk = lambda text, lang="zh", event="speech": SimpleNamespace(text=text, lang=f"<|{lang}|>", event=f"<|{event}|>")
    results.append(("G6:05_drop_kana_noise", asr_engine._spoken_text(mk("し。", "ja"), lambda: False) == "", "kana leaked"))
    results.append(("G6:06_drop_en_hello_unclear", asr_engine._spoken_text(mk("Hello.", "en"), lambda: False) == "", "en hello leaked"))
    results.append(("G6:07_drop_bgm_event", asr_engine._spoken_text(mk("你好", "zh", "bgm"), lambda: True) == "", "bgm leaked"))
    results.append(("G6:08_drop_nospeech", asr_engine._spoken_text(mk("嗯", "nospeech"), lambda: True) == "", "nospeech leaked"))
    results.append(("G6:09_keep_clear_zh", asr_engine._spoken_text(mk("今天天气怎么样", "zh"), lambda: True) == "今天天气怎么样", "clear zh dropped"))
    results.append(("G6:10_keep_clear_en", asr_engine._spoken_text(mk("Hello", "en"), lambda: True) == "Hello", "clear en dropped"))

    # 6.11-6.28: Real SenseVoice Small int8 + Silero VAD end-to-end WAV tests!
    voice = LocalVoice()
    try:
        await voice.prepare()
        real_cases = [
            ("acknowledge.wav", ("好", "收到", "明白", "知道", "嗯")),
            ("good-morning.wav", ("早", "安", "上好")),
            ("good-afternoon.wav", ("下午", "午好")),
            ("good-evening.wav", ("晚上", "晚好")),
            ("good-night.wav", ("晚安", "安")),
            ("hello.wav", ("你好", "好", "在", "莫斯", "MOSS")),
            ("done.wav", ("完", "好", "成", "已")),
            ("saved-draft.wav", ("存", "草稿", "好", "已")),
            ("confirm-draft.wav", ("草稿", "保存", "确认", "准备")),
            ("file-organized.wav", ("文件", "归", "理", "对话")),
            ("note-shown.wav", ("便签", "记", "好", "已", "显")),
            ("welcome.wav", ("不客气", "客气", "欢迎", "好")),
        ]

        rng = np.random.default_rng(550)
        latencies: list[float] = []

        # Test all 12 real recorded WAVs at normal 0 dB
        for idx, (fname, expected_any) in enumerate(real_cases, 11):
            wav_path = ROOT / "voice" / "lines" / fname
            sig = _to_16k_mono_pcm16(wav_path)
            t0 = perf_counter()
            txt = await voice.transcribe(_encode_wav_16k(sig))
            ms = (perf_counter() - t0) * 1000
            latencies.append(ms)
            ok = bool(txt and any(tok in txt for tok in expected_any))
            results.append((f"G6:{idx:02d}_real_{wav_path.stem}", ok, f"{fname} ({ms:.0f}ms) -> {txt!r}, expected any of {expected_any}"))

        # 6.23: Quiet laptop mic (-18 dB) on confirm-draft.wav
        sig_q18 = _to_16k_mono_pcm16(ROOT / "voice" / "lines" / "confirm-draft.wav") * 0.125
        t0 = perf_counter()
        txt_q18 = await voice.transcribe(_encode_wav_16k(sig_q18))
        latencies.append((perf_counter() - t0) * 1000)
        results.append(("G6:23_quiet_minus18db", bool(txt_q18 and any(k in txt_q18 for k in ("草稿", "保存", "准备"))), f"-18dB -> {txt_q18!r}"))

        # 6.24: Ultra-quiet laptop mic (-24 dB) on file-organized.wav (tests our new soft AGC!)
        sig_q24 = _to_16k_mono_pcm16(ROOT / "voice" / "lines" / "file-organized.wav") * 0.063
        t0 = perf_counter()
        txt_q24 = await voice.transcribe(_encode_wav_16k(sig_q24))
        latencies.append((perf_counter() - t0) * 1000)
        results.append(("G6:24_quiet_minus24db", bool(txt_q24 and any(k in txt_q24 for k in ("文件", "归", "对话", "位置"))), f"-24dB -> {txt_q24!r}"))

        # 6.25: Leading 1.5s + trailing 1.0s silence + -30dB fan noise around good-morning.wav (tests Silero trim!)
        sig_gm = _to_16k_mono_pcm16(ROOT / "voice" / "lines" / "good-morning.wav")
        padded = np.concatenate([np.zeros(24000, dtype=np.float32), sig_gm, np.zeros(16000, dtype=np.float32)])
        noisy = np.clip(padded + rng.normal(0.0, 0.008, len(padded)).astype(np.float32), -0.99, 0.99)
        t0 = perf_counter()
        txt_noisy = await voice.transcribe(_encode_wav_16k(noisy))
        latencies.append((perf_counter() - t0) * 1000)
        results.append(("G6:25_padded_fan_noise", bool(txt_noisy and any(k in txt_noisy for k in ("早", "安", "上好"))), f"padded+noise -> {txt_noisy!r}"))

        # 6.26: Pure steady fan noise (-32dB) -> MUST return "" (0% hallucination)
        fan_only = rng.normal(0.0, 0.006, 16000 * 2).astype(np.float32)
        txt_fan = await voice.transcribe(_encode_wav_16k(fan_only))
        results.append(("G6:26_fan_zero_hallucination", txt_fan == "", f"fan hallucinated: {txt_fan!r}"))

        # 6.27: Impulse keyboard click in silence -> MUST return "" (0% hallucination)
        clicks = np.zeros(16000 * 2, dtype=np.float32)
        clicks[8000:8120] = rng.normal(0.0, 0.25, 120).astype(np.float32)
        txt_click = await voice.transcribe(_encode_wav_16k(clicks))
        results.append(("G6:27_click_zero_hallucination", txt_click == "", f"click hallucinated: {txt_click!r}"))

        # 6.28: Streaming >30s rolling ring-buffer overflow retains TRAILING speech!
        sid = "asr-ring-overflow-test"
        silence_2s = (np.zeros(16000 * 2, dtype="<i2")).tobytes()
        for _ in range(16):  # 32s of leading silence (> 30s cap!)
            await voice.stream_chunk(sid, silence_2s)
        tail_pcm = np.clip(np.round(sig_gm * 32767.0), -32768, 32767).astype("<i2").tobytes()
        await voice.stream_chunk(sid, tail_pcm)
        t0 = perf_counter()
        txt_ring = await voice.stream_commit(sid, preview=False)
        latencies.append((perf_counter() - t0) * 1000)
        results.append(("G6:28_stream_32s_ring_tail", bool(txt_ring and any(k in txt_ring for k in ("早", "安", "上好"))), f"ring tail -> {txt_ring!r}"))

        stats["real_wavs_tested"] = len(latencies)
        stats["real_wav_avg_ms"] = round(sum(latencies) / max(1, len(latencies)), 1)
        stats["real_wav_max_ms"] = round(max(latencies) if latencies else 0.0, 1)
    finally:
        await voice.close()

    assert len(results) == 28, f"Expected 28 G6 cases, got {len(results)}"
    return results, stats


def _group_7_smart_turn_and_mic_selector() -> list[tuple[str, bool, str]]:
    results: list[tuple[str, bool, str]] = []

    # 7.1-7.4: Smart-Turn v3.2 monotonic curve & real ONNX latency
    s_hi = suggest_silence_ms(0.85)
    s_mid = suggest_silence_ms(0.55)
    s_hold = suggest_silence_ms(0.45)
    s_low = suggest_silence_ms(0.20)
    results.append(("G7:01_st_fast_hi", s_hi <= 320, f"s_hi={s_hi}"))
    results.append(("G7:02_st_monotonic", s_hi < s_mid < s_hold < s_low, f"curve={[s_hi, s_mid, s_hold, s_low]}"))

    sig = _to_16k_mono_pcm16(ROOT / "voice" / "lines" / "good-morning.wav")
    st_res = predict_turn_completion(sig)
    results.append(("G7:03_st_available", bool(st_res.get("available")), f"st={st_res}"))
    results.append(("G7:04_st_fast_infer", float(st_res.get("inference_ms", 999)) < 250.0, f"infer_ms={st_res.get('inference_ms')}"))

    # 7.5-7.16: 12 Node ESM tests for mic-selector.js ranking & Chinese virtual mic filtering
    js_script = r"""
import { extractDefaultSuffix, rankMicDevices, buildCandidateConstraints, scoreMicDevice } from "./fui/public/js/mic-selector.js";

const checks = [];
const add = (name, ok, detail = "") => checks.push({ name, ok: Boolean(ok), detail });

// Real Windows 11 Simplified Chinese fixture (the exact bug caught live!)
const win11Zh = [
  { kind: "audioinput", deviceId: "default", label: "默认值 - 麦克风阵列 (Realtek(R) Audio)" },
  { kind: "audioinput", deviceId: "communications", label: "通信 - AI Noise-cancelling Input (ASUS Utility)" },
  { kind: "audioinput", deviceId: "netease-v", label: "麦克风阵列 (网易虚拟音频设备)" },
  { kind: "audioinput", deviceId: "realtek-hw", label: "麦克风阵列 (Realtek(R) Audio)" },
  { kind: "audioinput", deviceId: "asus-ai", label: "AI Noise-cancelling Input (ASUS Utility)" },
];
add("G7:05_win11_default_suffix", extractDefaultSuffix(win11Zh) === "麦克风阵列 (realtek(r) audio)", extractDefaultSuffix(win11Zh));
const r1 = rankMicDevices(win11Zh);
add("G7:06_realtek_beats_netease", r1[0].id === "realtek-hw" && r1[0].isSystemDefault === true, JSON.stringify(r1[0]));
add("G7:07_netease_marked_virtual", r1.find(d => d.id === "netease-v")?.virtual === true, JSON.stringify(r1));
const c1 = buildCandidateConstraints({ preferredId: "", devices: win11Zh });
add("G7:08_virtual_skipped_in_cands", !c1.some(c => c.deviceId === "netease-v") && c1[0].deviceId === "realtek-hw", JSON.stringify(c1.map(x => x.deviceId)));

// Virtual mic variants (Chinese & English)
for (const [idx, lbl] of [
  ["G7:09_virt_stereomix", "立体声混音 (Realtek Audio)"],
  ["G7:10_virt_vbaudio", "CABLE Output (VB-Audio Virtual Cable)"],
  ["G7:11_virt_obs", "OBS Virtual Audio"],
  ["G7:12_virt_zh_mic", "虚拟麦克风 (某直播助手)"],
  ["G7:13_virt_neilu", "声卡内录通道"],
]) {
  const sc = scoreMicDevice({ deviceId: "v1", label: lbl });
  add(idx, sc.virtual === true && sc.score < 0, JSON.stringify(sc));
}

// Dedicated USB mic beats built-in array & Bluetooth HF
const usbMix = [
  { kind: "audioinput", deviceId: "default", label: "Default - Microphone Array (Realtek)" },
  { kind: "audioinput", deviceId: "bt-hf", label: "AirPods Hands-Free AG Audio" },
  { kind: "audioinput", deviceId: "arr", label: "Microphone Array (Realtek)" },
  { kind: "audioinput", deviceId: "usb", label: "Blue Yeti USB Microphone" },
];
const r2 = rankMicDevices(usbMix);
add("G7:14_usb_beats_array", r2[0].id === "usb" && r2[0].tier === "dedicated", JSON.stringify(r2[0]));
add("G7:15_bt_hf_penalized", r2.at(-1).id === "bt-hf" && r2.at(-1).score < 0, JSON.stringify(r2.at(-1)));
const c2 = buildCandidateConstraints({ preferredId: "arr", devices: usbMix });
add("G7:16_pinned_honored", c2[0].deviceId === "arr" && c2[0].preferred === true, JSON.stringify(c2[0]));

console.log(JSON.stringify(checks));
"""
    proc = subprocess.run(
        ["node", "--input-type=module", "-"],
        input=js_script,
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    js_checks = json.loads(proc.stdout.strip().splitlines()[-1])
    for item in js_checks:
        results.append((item["name"], bool(item["ok"]), str(item.get("detail") or "")))

    assert len(results) == 16, f"Expected 16 G7 cases, got {len(results)}"
    return results


async def main() -> None:
    t0 = perf_counter()
    groups = [
        ("G1_core_hotwords", _group_1_core_hotwords()),
        ("G2_bilibili_vision", _group_2_bilibili_vision()),
        ("G3_media_homophones", _group_3_media_homophones()),
        ("G4_spoken_itn_hw", _group_4_spoken_itn_hardware()),
        ("G5_zero_fp_guards", _group_5_zero_false_positives()),
    ]
    g6_res, acoustic_stats = await _group_6_acoustic_and_real_sensevoice()
    groups.append(("G6_acoustic_sensevoice", g6_res))
    groups.append(("G7_smart_turn_and_mic", _group_7_smart_turn_and_mic_selector()))

    total = 0
    passed = 0
    failures: list[tuple[str, str]] = []
    summary: dict[str, str] = {}
    for gname, rows in groups:
        g_pass = sum(1 for _, ok, _ in rows if ok)
        g_tot = len(rows)
        total += g_tot
        passed += g_pass
        summary[gname] = f"{g_pass}/{g_tot}"
        print(f"  [{gname:<22}] {g_pass}/{g_tot}")
        for name, ok, detail in rows:
            if not ok:
                failures.append((name, detail))

    elapsed = perf_counter() - t0
    if failures:
        print("\nFAILURES:")
        for name, detail in failures[:20]:
            print(f"  [FAIL] {name}: {detail}")
        raise SystemExit(f"ASR_COMPREHENSIVE_200 FAILED: {passed}/{total} ({len(failures)} failures)")

    print(
        f"ASR_COMPREHENSIVE_200: {passed}/{total} passed ({elapsed:.2f}s) "
        f"acoustic={json.dumps(acoustic_stats)} -> {json.dumps(summary)}"
    )


if __name__ == "__main__":
    asyncio.run(main())
