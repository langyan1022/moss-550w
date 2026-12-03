"""Offline regression checks for Chinese music routing and the inline SAG manager."""

from __future__ import annotations

import asyncio
from html.parser import HTMLParser
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from urllib.parse import parse_qs, urlsplit

from brain.handler_iot_media import _h_play_song
from core import Moss
from core_media_mixin import _MossMediaMixin
from gate_static_audit import FILE_LINE_LIMITS, FUI_PUBLIC, ROOT, run_cmd
from online_music import OnlineMusicHub


_OFFLINE_MEDIA = (
    "本机/NAS 媒体源当前离线。",
    {"items": [], "selected": None, "autoplay": False, "unavailable_sources": ["fixture-nas"]},
)


class _MusicMoss(_MossMediaMixin):
    DEFAULT_OWNER = "MOSS"
    closing = False

    def __init__(self, data: Path):
        self.row: dict = {}
        self.context: dict | None = None
        self.audius_title = "雨の中のガーデナー"
        self.radio_urls: list[str] = []
        self.media = SimpleNamespace(execute=AsyncMock(return_value=_OFFLINE_MEDIA))
        self.music_prefs = SimpleNamespace(blocked_ids=lambda **_: set(), favorite_ids=lambda **_: set())
        self.online_music = OnlineMusicHub(data, fetcher=self._fetch_music)
        self.bilibili = SimpleNamespace(
            is_isolated=self.online_music.is_isolated,
            search_videos=AsyncMock(side_effect=self._find_video),
        )

    async def _fetch_music(self, url: str) -> dict | list:
        host = urlsplit(url).hostname
        if host == "api.audius.co":
            return {"data": [{"id": "track", "title": self.audius_title, "user": {"name": "Fixture Artist"},
                              "is_streamable": True, "duration": 190}]}
        if host == "archive.org":
            return {"response": {"docs": []}}
        if host and host.endswith(".radio-browser.info"):
            self.radio_urls.append(url)
            stations = [
                ("Popular English FM", "english", "en", "US", 100),
                ("普通话音乐台", "mandarin", "zh", "CN", 10),
            ]
            return [
                {"stationuuid": code, "name": name, "language": language, "languagecodes": code,
                 "countrycode": country, "votes": votes, "url_resolved": f"https://93.184.216.34/{code}",
                 "codec": "MP3", "lastcheckok": 1}
                for name, language, code, country, votes in stations
            ]
        raise AssertionError(f"Unexpected provider URL {url}")

    async def _find_video(self, query: str, *, limit: int) -> dict:
        title = "周杰伦 晴天" if "晴天" in query else "经典华语中文歌曲"
        return {"items": [{"kind": "video", "provider": "bilibili", "source_kind": "online",
                           "media_id": "bili_fixture", "title": title}]}

    def _media_context(self, _chat_id):
        return self.context

    def _get(self, _turn_id):
        return self.row

    def _update(self, row, **changes):
        row.update(changes)

    async def request_song(self, text: str, *, followup: bool = False, **args) -> tuple[str, dict]:
        self.row = {"id": "language-test", "chat_id": "test-chat", "owner_code": "MOSS", "user": text}
        prior = {"kind": "audio", "title": "Previously playing", "provider": "audius"}
        self.context = {"items": [prior], "selected": prior} if followup else None
        self.bilibili.search_videos.reset_mock()
        ctx = SimpleNamespace(
            moss=self, turn=self.row, text=text, colloquial_text=text, named=None,
            earlier={"holo_tools": ["play_song"], "media": self.context} if followup else None,
            song_requested=not followup, offered_song=False, current_row=lambda: self.row,
        )
        reply = await _h_play_song(ctx, args)
        assert self.row.get("media_in_flight") is False, self.row
        return reply, self.row["media"]


def _assert_video(reply: str, view: dict, title: str) -> None:
    assert view["play_mode"] == "video" and view["autoplay"] is True, view
    assert view["selected"]["title"] == title and view["selected"]["provider"] == "bilibili", view
    assert title in reply, reply


async def test_music_resources() -> None:
    with TemporaryDirectory(prefix="moss-v1023-resources-") as tmp, patch.dict(os.environ):
        os.environ.pop("MOSS_ISOLATED_FUI", None)
        os.environ.pop("MOSS_OFFLINE_ONLY", None)
        data = Path(tmp)
        os.environ["MOSS_MEDIA_DB"] = str(data / "media.sqlite3")
        moss = _MusicMoss(data)

        reply, view = await moss.request_song("有没有中文的", followup=True, title="中文")
        _assert_video(reply, view, "经典华语中文歌曲")
        query = moss.bilibili.search_videos.await_args.args[0]
        assert re.search(r"中文|华语|国语", query) and "完整版" in query, query

        moss.audius_title = "Morning Piano"
        for source in ("auto", "online"):
            reply, view = await moss.request_song("放首周杰伦的晴天", title="晴天", artist="周杰伦", source=source)
            _assert_video(reply, view, "周杰伦 晴天")
            query = moss.bilibili.search_videos.await_args.args[0]
            assert all(word in query for word in ("周杰伦", "晴天", "完整版")), query

        _, view = await moss.request_song("放首周杰伦的晴天", title="晴天", artist="周杰伦", play=False)
        assert view["selected"]["provider"] == "bilibili" and not view["autoplay"], view

        reply, view = await moss.request_song("来首国风歌", category="国风")
        _assert_video(reply, view, "经典华语中文歌曲")
        assert "国风" in moss.bilibili.search_videos.await_args.args[0]

        _, view = await moss.request_song("有没有中文的", followup=True, title="中文", source="audius")
        assert view["selected"]["provider"] == "audius" and view["play_mode"] == "track", view
        moss.bilibili.search_videos.assert_not_awaited()

        moss.audius_title = "华语音乐精选"
        _, view = await moss.request_song("有没有中文的", followup=True, title="中文")
        assert view["selected"]["title"] == "华语音乐精选", view
        moss.bilibili.search_videos.assert_not_awaited()

        moss.audius_title = "Shape of You"
        _, view = await moss.request_song("play Shape of You", title="Shape of You")
        assert view["items"][0]["title"] == "Shape of You" and view["items"][0]["provider"] == "audius", view
        moss.bilibili.search_videos.assert_not_awaited()

        with patch.object(moss.bilibili, "search_videos", new=AsyncMock(return_value={"items": []})):
            reply, view = await moss.request_song("有没有中文的", followup=True, title="中文")
            moss.bilibili.search_videos.assert_awaited_once()
            assert view["selected"]["provider"] == "audius" and view["play_mode"] == "track", view
            assert "Shape of You" in reply, reply

        local = {"kind": "audio", "title": "晴天", "artist": "周杰伦", "source_kind": "nas"}
        moss.media.execute.return_value = "正在播放晴天。", {
            "items": [local], "selected": local, "autoplay": True, "play_mode": "track",
        }
        _, view = await moss.request_song("放首周杰伦的晴天", title="晴天", artist="周杰伦")
        assert view["selected"] == local and view["play_mode"] == "track", view
        moss.bilibili.search_videos.assert_not_awaited()
        moss.media.execute.return_value = _OFFLINE_MEDIA

        _, view = await moss.request_song("有没有中文的", followup=True, title="中文", source="local")
        assert not view["items"] and moss.media.execute.await_args.args[0].get("online") is False, view
        moss.bilibili.search_videos.assert_not_awaited()

        _, view = await moss.request_song("打开国语电台", title="国语电台")
        assert view["selected"]["title"] == "普通话音乐台" and view["selected"]["live"], view
        radio_query = parse_qs(urlsplit(moss.radio_urls[0]).query)
        assert radio_query.get("language") in (["chinese"], ["mandarin"]), radio_query
        moss.bilibili.search_videos.assert_not_awaited()

        app = Moss(data / "direct", "http://127.0.0.1:19999", "test-model")
        try:
            with (
                patch.object(app, "online_music", moss.online_music),
                patch.object(app, "bilibili", moss.bilibili),
                patch.object(app.media, "execute", moss.media.execute),
                patch.object(app, "model_client", side_effect=AssertionError("Direct music turn called the model")),
            ):
                turn_id = await app.message("来首国风歌")
                await asyncio.wait_for(app.job, timeout=5)
                turn = app._get(turn_id)
                assert turn["status"] == "replied" and turn["source"] == "media", turn
                _assert_video(turn["reply"], turn["media"], "经典华语中文歌曲")
        finally:
            await app.close()

        os.environ["MOSS_ISOLATED_FUI"] = "1"
        _, view = await moss.request_song("有没有中文的", followup=True, title="中文")
        assert view == _OFFLINE_MEDIA[1], view
        moss.bilibili.search_videos.assert_not_awaited()

    print("  [OK] Chinese music fallback, local/provider priority, RadioBrowser and isolation")


class _SagMarkup(HTMLParser):
    def __init__(self):
        super().__init__()
        self.sections: list[dict] = []
        self.ids: dict[str, list[tuple[str, bool, bool]]] = {}
        self.sag_dialogs: list[dict] = []

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        in_sag = any(section.get("data-brain-pane") == "sag" for section in self.sections)
        in_sources = any(section.get("id") == "brain-sag-sources-box" for section in self.sections)
        if tag == "section":
            self.sections.append(attributes)
        if tag == "dialog" and in_sag:
            self.sag_dialogs.append(attributes)
        if element_id := attributes.get("id"):
            self.ids.setdefault(element_id, []).append((tag, in_sag, in_sources))

    def handle_endtag(self, tag):
        if tag == "section":
            self.sections.pop()


def test_sag_ui_contract() -> None:
    markup = _SagMarkup()
    markup.feed((FUI_PUBLIC / "index.html").read_text(encoding="utf-8"))
    required_tags = {
        "sources-box": "section", "bge-badge": "span", "sync-all": "button", "reindex": "button",
        "folder-input": "input", "folder-add": "button", "url-input": "input", "url-clip": "button",
        "sources-status": "div", "folders-list": "div",
    }
    assert not markup.sag_dialogs, markup.sag_dialogs
    for suffix, tag in required_tags.items():
        element_id = f"brain-sag-{suffix}"
        matches = markup.ids.get(element_id, [])
        assert matches == [(tag, True, suffix != "sources-box")], (element_id, matches)

    leaf = (FUI_PUBLIC / "js/brain/sag-sources-view.js").read_text(encoding="utf-8")
    deck = (FUI_PUBLIC / "js/brain-deck.js").read_text(encoding="utf-8")
    assert not re.search(r"\bdocument\s*\.\s*getElementById\b", leaf)
    assert re.search(r"import\s*\{[^}]*\bcreateSagSourcesView\b[^}]*\}\s*from\s*['\"]\./brain/sag-sources-view\.js['\"]", deck)
    assert re.search(r"\bcreateSagSourcesView\s*\(", deck)

    for path in ("fui/public/js/brain-deck.js", "fui/public/styles/console-neural.css", "online_music.py", "media_chat.py"):
        assert len((ROOT / path).read_text(encoding="utf-8").splitlines()) <= FILE_LINE_LIMITS[path], path

    css = (FUI_PUBLIC / "styles/console-neural.css").read_text(encoding="utf-8")
    sag_rules = [body for selector, body in re.findall(r"([^{}]+)\{([^{}]*)\}", css) if ".moss-sag-sources" in selector]
    assert sag_rules, "SAG source manager has no styling"
    assert not re.search(r"(?:box-shadow|text-shadow|backdrop-filter)\s*:|\bblur\(", "\n".join(sag_rules))
    vendor = (FUI_PUBLIC / "vendor/fui.css").read_text(encoding="utf-8")
    tokens = set(re.findall(r"(--[\w-]+)\s*:", vendor))
    used_tokens = set(re.findall(r"var\((--[\w-]+)", "\n".join(sag_rules)))
    assert used_tokens and used_tokens <= tokens, used_tokens - tokens

    script = r"""
import { deepEqual } from 'node:assert/strict';
import { sagApi } from './fui/public/js/api.js';

const calls = [];
globalThis.fetch = async (url, opts) => {
  calls.push([opts?.method || 'GET', url, opts?.body ? JSON.parse(opts.body) : null]);
  return { ok: true, json: async () => ({ ok: true }) };
};

await sagApi.sagSources();
await sagApi.sagAddFolder('F:/notes');
await sagApi.sagSyncFolder(27);
await sagApi.sagSyncAllFolders();
await sagApi.sagRemoveFolder(27);
await sagApi.sagClipUrl('https://example.com/guide');
await sagApi.sagReindex();

const base = '/api/brain/sag';
deepEqual(calls, [
  ['GET', `${base}/sources`, null],
  ['POST', `${base}/folders`, {path: 'F:/notes', label: '', recursive: true}],
  ['POST', `${base}/folders/27/sync`, null],
  ['POST', `${base}/folders/sync-all`, null],
  ['DELETE', `${base}/folders/27`, null],
  ['POST', `${base}/clip-url`, {url: 'https://example.com/guide', title: ''}],
  ['POST', `${base}/reindex`, null],
]);
"""
    run_cmd(["node", "--input-type=module", "-e", script], label="v10.23 SAG API contracts")
    print("  [OK] SAG DOM placement, factory, seven API routes, CSS tokens and line limits")


async def main() -> None:
    await test_music_resources()
    test_sag_ui_contract()
    print("V1023_RESOURCES_AND_UI_OK")


if __name__ == "__main__":
    asyncio.run(main())
