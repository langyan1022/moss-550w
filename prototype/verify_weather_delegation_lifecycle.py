"""Offline core regressions for named-city delegation and recovery after interruption."""
from __future__ import annotations

import argparse
import asyncio
from dataclasses import asdict
from datetime import datetime
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
from unittest.mock import patch
from uuid import uuid4

from testkit.domain_verifiers import WEATHER_SUITES, dispatch_domain_suite


async def run(result):
    result.parent.mkdir(parents=True, exist_ok=True)
    fixture = Path(tempfile.mkdtemp(prefix="desktop-weather-core-", dir=result.parent))
    os.environ.update(LOCALAPPDATA=str(fixture / "profile"), MOSS_MEDIA_DB=str(fixture / "music.sqlite3"),
                      MOSS_PROVIDER_DIR=str(fixture / "providers"), MOSS_KEV_ENABLED="0",
                      MOSS_MEM0_ENABLED="0", MOSS_WINDOWS_REMINDERS="0", MOSS_SPEECH_PREPARE="0")
    from core import Moss
    from desktop_weather_jobs import WeatherJobLimit, identify_forecast
    from brain.weather_flow import WEATHER_TEMPORARILY_UNAVAILABLE
    from testkit.weather_checks.browser_location import sample_forecast
    from weather_forecast import format_weather

    report = {"fixture":str(fixture),"input_checks":{},"lifecycle":{},"contacts":[]}
    def audit(event,args):
        if event=="socket.connect":
            raise RuntimeError("Network disabled")
    sys.addaudithook(audit)
    gates={}
    temporary_failure = set()
    timed_out = set()
    cancelled_fetches=set()
    async def fetch(city,period,place,**kw):
        started,release=gates.setdefault((city,period),(asyncio.Event(),asyncio.Event()))
        report["contacts"].append([city,period])
        started.set()
        try:
            await release.wait()
        except asyncio.CancelledError:
            cancelled_fetches.add((city,period))
            # Exercise a provider that delivers despite client cancellation.
        if city in temporary_failure:
            return WEATHER_TEMPORARILY_UNAVAILABLE, None
        if city in timed_out:
            raise TimeoutError("Fixture provider timeout")
        return format_weather(sample_forecast(),{"name":city,"latitude":35.68,"longitude":139.69},period,
                              kw.get("part_of_day"),kw.get("question",""))
    moss=Moss(fixture/"data","http://127.0.0.1:9/v1","unused")
    chat=moss.chat_id
    def row(tid):
        r=moss._get(tid)
        return {k:r.get(k) for k in ("id","chat_id","user","status","reply","error","weather_job","holo_tools")}
    async def submit(user,tid=None,*,owner=None,chat_id=chat):
        return await moss.message(user,chat_id=chat_id,owner_code=owner,background_weather=True,
                                  weather_request_id=tid or uuid4().hex)
    async def hold(city,period):
        events=gates.setdefault((city,period),(asyncio.Event(),asyncio.Event()))
        await asyncio.wait_for(events[0].wait(),3)
        return events[1]
    async def until(test):
        async with asyncio.timeout(4):
            while not test():
                await asyncio.sleep(.02)
    try:
        with patch("assistant_brain.fetch_weather",fetch):
            checks = {"查东京明天的天气":"东京","纽约明天下午的天气":"纽约","呼和浩特天气":"呼和浩特","上海今晚天气":None,
                      "东京和上海的天气":None,"朝阳明天的天气":None,"朝阳区明天的天气":None,"本地天气":None,
                      "不要查东京天气":None,"东京明天的天气，然后帮我定闹钟":None,"东京的天气预报翻译成英文":None,
                      "播放《天气预报》":None,"北京昨天的天气":None,"比较东京和上海的天气":None}
            for phrase,want in checks.items():
                value=identify_forecast(phrase,{})
                assert (value.city if value else None)==want,(phrase,value,want)
                report["input_checks"][phrase]=asdict(value) if value else None
            ambiguous = {"status": "replied", "weather_choices": {"choices": ["地点甲", "地点乙"]},
                         "weather_job": {"status": "completed", "city": "地点", "period": "tomorrow"}}
            assert identify_forecast("那后天呢？", ambiguous) is None
            report["input_checks"]["待消歧地点后的日期追问"] = None
            tid=uuid4().hex
            ids=await asyncio.gather(*(submit("查东京明天的天气",tid) for _ in range(3)))
            assert ids==[tid]*3
            wait1=await hold("东京","tomorrow")
            two=await submit("那后天呢？")
            wait2=await hold("东京","day_after_tomorrow")
            assert moss._active_turn(chat) is None
            # A fast foreground reply can complete while both queries continue.
            message=await submit("谢谢")
            await until(lambda:row(message)["status"]=="replied")
            wait2.set()
            await until(lambda:row(two)["status"]=="replied")
            wait1.set()
            await until(lambda:row(tid)["status"]=="replied")
            assert row(tid)["weather_job"]["late"] and row(two)["weather_job"]["late"]
            assert row(tid)["reply"]!=row(two)["reply"]
            history, _ = moss._history(moss._get(message))
            assert all("东京" not in item["content"] for item in history)
            report["lifecycle"]["two_independent_forecasts"]=[row(tid),row(two),row(message)]
            assert await submit("查东京明天的天气",tid)==tid
            try: await submit("上海明天的天气",tid)
            except ValueError: pass
            else: raise AssertionError("id collision was accepted")
            other=moss.active_chat_for("TEST-OTHER")
            old=await submit("北京明天的天气",owner="TEST-OTHER",chat_id=other)
            await hold("北京","tomorrow")
            try: await moss.cancel_weather(old,chat_id=other,owner_code="MOSS")
            except PermissionError: pass
            else: raise AssertionError("cross-owner cancellation")
            await moss.cancel_weather(old,chat_id=other,owner_code="TEST-OTHER")
            await until(lambda: ("北京","tomorrow") in cancelled_fetches)
            assert row(old)["weather_job"]["status"]=="cancelled" and not row(old)["reply"]
            report["lifecycle"]["cancelled_late"]=row(old)
            # Mirror the persisted turn deletion performed by owner administration.
            recycled=await submit("南京明天的天气",owner="TEST-OTHER",chat_id=other)
            old_gate=await hold("南京","tomorrow")
            with moss.db:
                moss.db.execute("DELETE FROM turns WHERE id=? AND chat_id=?",(recycled,other))
            new=await submit("天津明天的天气",recycled)
            new_gate=await hold("天津","tomorrow")
            old_gate.set()
            await until(lambda:(other,recycled) not in moss.weather_delegations.running)
            assert row(new)["weather_job"]["status"]=="pending"
            new_gate.set()
            await until(lambda:row(new)["weather_job"]["status"]=="completed")
            assert "天津" in row(new)["reply"]
            report["lifecycle"]["deleted_origin_did_not_overwrite_reused_id"]=row(new)
            temporary_failure.add("苏州")
            first_failure=await submit("苏州明天的天气")
            (await hold("苏州","tomorrow")).set()
            await until(lambda: row(first_failure)["status"]=="error")
            assert "再查一次" in row(first_failure)["error"] and moss._get(first_failure)["_weather_retry"]["city"]=="苏州"
            count=len(report["contacts"])
            no=await submit("不用重试")
            await until(lambda:row(no)["status"]=="replied")
            assert len(report["contacts"])==count and "不查" in row(no)["reply"]
            second_failure=await submit("苏州明天的天气")
            await until(lambda: row(second_failure)["status"]=="error")
            temporary_failure.remove("苏州")
            again=await submit("再查一次")
            await until(lambda:row(again)["status"]=="replied")
            assert "苏州" in row(again)["reply"] and report["contacts"][-1]==["苏州","tomorrow"]
            report["lifecycle"]["transient_failure_decline_and_retry"]=[row(first_failure),row(no),row(again)]
            timed_out.add("伦敦")
            timed = await submit("伦敦明天的天气")
            (await hold("伦敦","tomorrow")).set()
            await until(lambda: row(timed)["status"]=="error")
            assert "再查一次" in row(timed)["error"]
            report["lifecycle"]["provider_timeout"] = row(timed)
            # Four independent tasks may wait. Replaying an existing ID consumes no extra slot.
            pending = []
            for city in ("广州","深圳","成都","武汉"):
                pending.append(await submit(city+"明天的天气"))
                await hold(city,"tomorrow")
            assert await submit("广州明天的天气",pending[0]) == pending[0]
            try:
                await submit("长沙明天的天气")
            except WeatherJobLimit:
                pass
            else:
                raise AssertionError("A fifth simultaneous weather job was admitted")
            for item in pending:
                await moss.cancel_weather(item,chat_id=chat)
            await until(lambda: not moss.weather_delegations.running)
            assert all(row(item)["weather_job"]["status"]=="cancelled" for item in pending)
            report["lifecycle"]["capacity_and_release"] = len(pending)
            frozen=await submit("杭州明天的天气")
            await hold("杭州","tomorrow")
            assert row(frozen)["status"] == "delegated"
            with moss.db:
                moss.db.execute("DELETE FROM turns WHERE id=?",(frozen,))
            leaving=await submit("北京后天的天气")
            await hold("北京","day_after_tomorrow")
            await moss.close()
            moss=None
        path=fixture/"data/session.sqlite3"
        with sqlite3.connect(path) as db:
            assert db.execute("SELECT 1 FROM turns WHERE id=?",(frozen,)).fetchone() is None
            crashed,=db.execute("SELECT doc FROM turns WHERE id=?",(leaving,)).fetchone()
            doc=json.loads(crashed)
            assert doc["weather_job"]["status"]=="failed" and doc["status"]=="error"
            report["lifecycle"]["shutdown_status"]=doc["weather_job"]["status"]
            doc["status"]="delegated";doc["weather_job"]["status"]="pending"
            db.execute("UPDATE turns SET doc=? WHERE id=?",(json.dumps(doc,ensure_ascii=False),leaving))
        moss=Moss(fixture/"data","http://127.0.0.1:9/v1","unused")
        assert "上次" in row(leaving)["error"] and row(leaving)["weather_job"]["status"]=="failed"
        assert row(tid)["weather_job"]["status"]=="completed" and row(old)["weather_job"]["status"]=="cancelled"
        report["lifecycle"]["restart_and_recovery"]=row(leaving)
    finally:
        if moss is not None: await moss.close()
    report["passed"]=True

    result.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf-8")
    print(result, len(report["input_checks"]), list(report["lifecycle"]))

if __name__ == "__main__":
    dispatch_domain_suite(WEATHER_SUITES)
    parser = argparse.ArgumentParser(description=__doc__, epilog=f"Other checks: --suite {{{', '.join(WEATHER_SUITES)}}}")
    parser.add_argument("--output", type=Path, help="Output JSON file and parent directory for an isolated fixture")
    default_folder = Path(__file__).resolve().parent / "runs" / datetime.now().strftime("weather-lifecycle-%Y%m%d-%H%M%S-%f")
    args = parser.parse_args()
    asyncio.run(run((args.output or default_folder / "result.json").resolve()))
