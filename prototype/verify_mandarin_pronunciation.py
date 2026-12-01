"""Verify desktop Chinese pronunciation at the subtitle planner and TTS worker boundary, without a GPU."""
import argparse
import asyncio
import base64
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from unittest.mock import AsyncMock, patch

from voice import pronunciation
from voice_output import MossSpeech, RECORDED_LINES


ROOT = Path(__file__).resolve().parent
SAMPLE = "银行行长重新核对了账目。听音乐让她很快乐。参差不齐，自怨自艾。"
EXPECTED = "银HANG2HANG2ZHANG3CHONG2新核对了账目。听音YUE4让她很快LE4。CEN1CI1不齐，自怨自YI4。"
CONTRAST = "请尊重新员工，先重新排班，再执行业务。"
TOKEN = re.compile(r"[A-Z]+[1-5]|.", re.DOTALL)


def check_template(expected, spoken):
    """Require every specified hint, while allowing other Han positions to receive dictionary hints."""
    wanted, actual = TOKEN.findall(expected), TOKEN.findall(spoken)
    assert len(wanted) == len(actual), (expected, spoken)
    for source, value in zip(wanted, actual):
        if source != value:
            assert re.fullmatch(r"[\u3400-\u9fff]", source) and re.fullmatch(r"[A-Z]+[1-5]", value), (expected, spoken)


async def verify_corpus(path, folder):
    """Check the payload actually received through MossSpeech's UTF-8 worker protocol."""
    cases = json.loads(path.read_text(encoding="utf-8"))["cases"]
    worker_log = folder / "corpus-worker.jsonl"
    fixture = """
import base64, io, json, sys, wave
from pathlib import Path
pcm = io.BytesIO()
with wave.open(pcm, 'wb') as wav:
    wav.setparams((1, 2, 16000, 0, 'NONE', ''))
    wav.writeframes(bytes(320))
audio = base64.b64encode(pcm.getvalue()).decode('ascii')
with Path(sys.argv[1]).open('w', encoding='utf-8') as log:
    for line in sys.stdin:
        request = json.loads(line)
        lines = request['lines_text']
        print(json.dumps(lines, ensure_ascii=False), file=log, flush=True)
        print(json.dumps(dict(code=0, request_id=request['request_id'], info=dict(mode='single'),
                              audios_b64=[audio] * len(lines))), flush=True)
"""
    speech = MossSpeech(folder / "corpus")
    speech.worker = await asyncio.create_subprocess_exec(
        sys.executable, "-X", "utf8", "-u", "-c", fixture, str(worker_log),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    try:
        # The fixture replaces inference only. Keep render(), framing and reply validation real.
        with patch.object(speech, "_start", AsyncMock()):
            for case in cases:
                assert (await speech.render(case["text"], lambda: False))[:4] == b"RIFF"
    finally:
        await speech.close()
    received = [json.loads(line) for line in worker_log.read_text(encoding="utf-8").splitlines()]
    assert len(received) == len(cases), "Every distinct corpus sentence must reach the test worker"
    rows = []
    for case, (spoken,) in zip(cases, received):
        original = case["text"]
        tokens = TOKEN.findall(spoken)
        assert len(tokens) == len(original), (case["id"], spoken)
        for target in case["targets"]:
            assert original.count(target["span"]) == 1
            position = original.index(target["span"]) + target["index"]
            selected = tokens[position]
            rows.append({"case": case["id"], "span": target["span"], "selected": selected})
            assert selected == target["pinyin"].upper(), (case["id"], target, spoken)
    return rows


def check_word_boundaries(speech):
    # A rejected cross-word match may keep the original Han glyph or use its
    # correct hint. Require the actual lexical match in the same sentence too.
    paired = [
        ("注重新闻之后重新审核。", "重", "ZHONG4", "重新审核", 0, "CHONG2"),
        ("尊重新员工，但也要重新排班。", "重", "ZHONG4", "重新排班", 0, "CHONG2"),
        ("推行业务规范，关注行业发展。", "行", "XING2", "行业发展", 0, "HANG2"),
        ("执行业务时也关心银行业务。", "行", "XING2", "银行", 1, "HANG2"),
        ("系统运行业务时会记录行业变化。", "行", "XING2", "行业变化", 0, "HANG2"),
        ("央行走访企业，工作人员向前行走。", "行", "HANG2", "行走。", 0, "XING2"),
        ("农行走访门店，员工习惯户外行走。", "行", "HANG2", "行走。", 0, "XING2"),
        ("先算出差值，然后准备出差。", "差", "CHA1", "出差。", 1, "CHAI1"),
        ("要指出差距，还要安排出差。", "差", "CHA1", "出差。", 1, "CHAI1"),
        ("检测量子态之后，测量桌面宽度。", "量", "LIANG4", "测量桌面", 1, "LIANG2"),
        ("要加强调整力度，及时调整计划。", "调", "TIAO2", "调整计划", 0, "TIAO2"),
    ]
    for text, first, first_reading, later, offset, required in paired:
        spoken = speech._spoken(text, "reply")
        tokens = TOKEN.findall(spoken)
        assert len(tokens) == len(text), (text, spoken)
        assert tokens[text.index(first)] in (first, first_reading), (text, spoken)
        assert tokens[text.index(later) + offset] == required, (text, spoken)
    return len(paired)


def plan_captions(text):
    script = """
import fs from 'node:fs';
const source = fs.readFileSync('static/speech-delivery.js').toString('base64');
const { speechSegments } = await import('data:text/javascript;base64,' + source);
console.log(JSON.stringify(speechSegments(process.argv[1], 'reply')));
"""
    run = subprocess.run(["node", "--input-type=module", "-e", script, text], cwd=ROOT,
                         capture_output=True, encoding="utf-8", check=True)
    return json.loads(run.stdout)


async def check_recordings_and_numbers(speech, folder, fixture_wave):
    for (category, text), filename in RECORDED_LINES.items():
        assert speech._spoken(text, category) == text
        cached = await speech.render(text, lambda: False, category=category, cached_only=True)
        assert cached == (ROOT / "voice/lines" / filename).read_bytes(), (category, text)
    statuses = {
        "系统音量为 50%。": "系统音量为百分之五十。",
        "电量 61%（使用电池）。": "电量百分之六十一（使用电池）。",
        "电量 72%（已接电）。系统音量为 51%，当前未静音。": "电量百分之七十二（已接电）。系统音量为百分之五十一，当前未静音。",
    }
    for original, legacy in statuses.items():
        assert speech._spoken(original, "reply") == legacy
        cache_file, _ = speech._status_cache_path(("reply", legacy, 100))
        assert cache_file and cache_file.is_relative_to(folder)
        cache_file.parent.mkdir(parents=True, exist_ok=True)
        cache_file.write_bytes(fixture_wave)
        assert await speech.render(original, lambda: False, cached_only=True) == fixture_wave
    clock = "2026年11月21日，星期六，17点36分48秒。"
    assert speech._spoken(clock, "reply") == "二零二六年十一月二十一日，星期六，十七点三十六分四十八秒。"
    overrides = folder / "recording-overrides.json"
    overrides.write_text(json.dumps([{"term": "你好", "spoken": "定制问候"},
                                     {"term": "50%", "spoken": "一半"},
                                     {"term": "17点36分48秒", "spoken": "约定时刻"}], ensure_ascii=False), encoding="utf-8")
    with patch.object(pronunciation, "LEXICON", overrides):
        assert speech._spoken("你好。", "reply") == "定制问候。"
        assert await speech.render("你好。", lambda: False, cached_only=True) is None
        assert "一半" in speech._spoken("系统音量为 50%。", "reply")
        assert await speech.render("系统音量为 50%。", lambda: False, cached_only=True) is None
        assert speech._spoken(clock, "reply").endswith("约定时刻。")
    return {"recordings": len(RECORDED_LINES), "status_cache_hits": len(statuses), "user_overrides": 3}


async def verify(folder, corpus):
    speech = MossSpeech(folder)
    custom = folder / "user-pronunciations.json"
    custom.write_text("[]", encoding="utf-8")
    requests = []
    # An existing WAV serves only as a binary transport fixture. No acoustic scoring uses it.
    fixture_wave = (ROOT / "voice/lines/hello.wav").read_bytes()

    async def worker(request, cancel, disconnected, timeout, cancel_event=None):
        lines = request["lines_text"]
        requests.append(lines)
        return {"code": 0, "info": {"mode": "single" if len(lines) == 1 else "batch"},
                "audios_b64": [base64.b64encode(fixture_wave).decode("ascii")] * len(lines)}

    chunks = ["银行行长重新核对了账目。", "听音乐让她很快乐。"]
    expected_chunks = ["银HANG2HANG2ZHANG3CHONG2新核对了账目。", "听音YUE4让她很快LE4。"]
    caption = plan_captions(SAMPLE)
    assert caption == [{"caption": SAMPLE, "spoken": SAMPLE}]
    long_plan = plan_captions(SAMPLE * 9)
    assert len(long_plan) > 1 and "".join(part["caption"] for part in long_plan) == SAMPLE * 9
    assert all(part["spoken"] == part["caption"] for part in long_plan)
    cases = {
        "长长见识；长长的路。": "ZHANG3ZHANG5见识；长长的路。",
        "音乐快乐，我穿长大衣。": "音YUE4快LE4，我穿长大衣。",
        "这个好学生买东西，我说的好学是哪种？": "这个好学生买东XI5，我说的好学是哪种？",
        "往东西边看，东西相隔甚远。": "往东西边看，东西相隔甚远。",
        "银行2家，温度为18℃。": "银HANG2 两家，温度为十八摄氏度。",
        "强调调整；出差时出了差错，能看出差异。": "强DIAO4TIAO2整；出CHAI1时出了CHA1错，能看出CHA1异。",
        "不出差错，满足多重要求。": "不出CHA1错，满足多CHONG2要求。",
        "记得去认真地面对，为了结案找到了结论。": "记得去认真地面对，为了结案找到了结论。",
        "奔向户外行走，践行长期规划。": "奔向户外XING2走，践行长期规划。",
        "`银行`；https://example.invalid/银行，银行。": "`银行`；https://example.invalid/银行，银HANG2。",
    }
    try:
        with patch.object(pronunciation, "LEXICON", custom), patch.object(speech, "_start", AsyncMock()), \
                patch.object(speech, "_worker_reply", worker):
            for text, wanted in cases.items():
                check_template(wanted, speech._spoken(text, "reply"))
            protected = "`银行`；https://example.invalid/银行，银行。"
            assert speech._spoken(protected, "reply") == cases[protected]
            ambiguous = "好学、东西、了解、便宜、大意。"
            assert speech._spoken(ambiguous, "reply") == ambiguous
            cache_checks = await check_recordings_and_numbers(speech, folder, fixture_wave)
            for text, checks in [
                ("我穿长大衣。", [("长", "CHANG2")]),
                ("记得去认真地面对，为了结案。", [("得", "DE5"), ("地", "DE5"), ("了", "LE5")]),
                ("这是一个好学生。", [("好", "HAO3")]),
            ]:
                units = TOKEN.findall(speech._spoken(text, "reply"))
                assert len(units) == len(text)
                for char, reading in checks:
                    assert units[text.index(char)] in (char, reading), (text, units)
            compound_count = check_word_boundaries(speech)
            joined = [{"term": "甲", "spoken": "GPU"}, {"term": "乙", "spoken": "2家"}]
            assert pronunciation.apply_pronunciations("甲行走。银行乙。", joined, model="omnivoice") == "GPU XING2走。银HANG2 2家。"
            assert pronunciation.apply_pronunciations(SAMPLE, model="index") == SAMPLE
            corpus_rows = await verify_corpus(corpus, folder) if corpus else []
            assert await speech.render(SAMPLE, lambda: False) == fixture_wave
            assert await speech.render(SAMPLE, lambda: False) == fixture_wave
            assert len(requests) == 1 and len(requests[0]) == 1
            check_template(EXPECTED, requests[0][0])
            waves, mode = await speech.render_batch(chunks, lambda: False)
            assert mode == "batch" and waves == [fixture_wave, fixture_wave] and len(requests[-1]) == len(expected_chunks)
            for expected, actual in zip(expected_chunks, requests[-1]):
                check_template(expected, actual)
            assert (await speech.render_batch(chunks[::-1], lambda: False))[1] == "cached"
            assert len(requests) == 2 and chunks == ["银行行长重新核对了账目。", "听音乐让她很快乐。"]
            overrides = [{"term": "行长", "spoken": "音乐"}, {"term": "银行", "spoken": "定制"},
                         {"term": "银行", "spoken": "我的银行", "model": "omnivoice"}]
            pronunciation.save_entries(overrides)
            assert await speech.render(SAMPLE, lambda: False) == fixture_wave
            assert len(requests) == 3 and requests[-1][0].startswith("我的银行音乐")
            check_template(EXPECTED.replace("银HANG2HANG2ZHANG3", "我的银行音乐"), requests[-1][0])
            assert pronunciation.apply_pronunciations("银行行长", overrides[:1], model="omnivoice") == "银HANG2音乐"
            defaults = folder / "defaults.json"
            with patch.object(pronunciation, "MANDARIN_LEXICON", defaults):
                def publish(reading, stamp):
                    rows = [{"term": "示例", "spoken": reading}] if reading else []
                    defaults.write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
                    os.utime(defaults, ns=(stamp, stamp))

                stamp = custom.stat().st_mtime_ns
                publish("甲", stamp)
                await speech.render("示例", lambda: False)
                publish("乙", stamp + 1_000_000_000)
                await speech.render("示例", lambda: False)
                publish("乙乙", stamp + 1_000_000_000)
                await speech.render("示例", lambda: False)
                publish("", stamp + 1_000_000_000)
                await speech.render("示例", lambda: False)
                assert requests[-4:] == [["甲"], ["乙"], ["乙乙"], ["示例"]]

            shipped = pronunciation.MANDARIN_LEXICON.read_text(encoding="utf-8")
            previous = [row for row in json.loads(shipped) if row["term"] != "尊重"]
            # An identity override reproduces the pre-correction model input even when
            # the general dictionary can already supply the right tone.
            previous.append({"term": "尊重", "spoken": "尊重"})
            contrast_lexicon = folder / "contrast.json"
            contrast_lexicon.write_text(json.dumps(previous, ensure_ascii=False), encoding="utf-8")
            with patch.object(pronunciation, "MANDARIN_LEXICON", contrast_lexicon):
                before = len(requests)
                await speech.render(CONTRAST, lambda: False)
                contrast_lexicon.write_text(shipped, encoding="utf-8")
                await speech.render(CONTRAST, lambda: False)
                await speech.render(CONTRAST, lambda: False)
                assert len(requests) == before + 2, "The revised prompt must regenerate once, then use its cache."
                old_tokens = TOKEN.findall(requests[before][0])
                tokens = TOKEN.findall(requests[before + 1][0])
                assert len(old_tokens) == len(tokens) == len(CONTRAST)
                first = CONTRAST.index("尊重") + 1
                second = CONTRAST.index("重新排班")
                action = CONTRAST.index("执行") + 1
                assert old_tokens[first] == "重" and old_tokens[second] == "CHONG2"
                assert tokens[first] == "ZHONG4" and tokens[second] == "CHONG2", requests[-1]
                assert tokens[action] in ("行", "XING2"), requests[-1]
                contrast = {"text": CONTRAST, "old_worker_text": requests[before][0],
                            "new_worker_text": requests[before + 1][0], "cache_regenerations": 1}
    finally:
        await speech.close()
    return {"passed": True, "captions": caption, "long_caption_segments": len(long_plan), "worker_text": requests,
            "boundary_cases": len(cases), "compound_cases": compound_count, "custom_marker_boundaries": True,
            "recordings_and_numbers": cache_checks, "hot_reload_checked": True,
            "audible_contrast_fixture": contrast, "corpus_hints": corpus_rows}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--corpus", type=Path, help="Independent Mandarin target corpus (optional)")
    parser.add_argument("--output", type=Path, help="Optional JSON result file")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="desktop-pronunciation-") as temp:
        result = asyncio.run(verify(Path(temp), args.corpus))
    output = json.dumps(result, ensure_ascii=False, indent=2)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(output + "\n", encoding="utf-8")
    print(f"Verified {result['boundary_cases']} boundary cases, {result['compound_cases']} compound cases "
          f"and {len(result['corpus_hints'])} corpus hints.")
