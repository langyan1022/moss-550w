"""Offline isolated verification suite for MOSS v8.5 Slice E1:
  1. online_music.py <= 950L slimming + online_music_security.py leaf extraction,
     100% re-export identity parity, monkeypatch compatibility, SSRF/DNS-pinning/DPAPI/LRC/intent equivalence
  2. sag_knowledge.py <= 900L slimming + sag_embedding.py leaf extraction,
     100% re-export identity parity, local/neural embedding, entity extraction, RRF/hyperedge/auto_recall equivalence
  3. release_gate.py architecture enforcement: LEAF_NO_BRAIN_MODULES (14), FILE_LINE_LIMITS
     (online_music.py <= 1000, sag_knowledge.py <= 950), Stage 2 wiring, AST hygiene & zero brain/core/serve imports
"""

from __future__ import annotations

import ast
import asyncio
from datetime import datetime, timedelta, timezone
from ipaddress import ip_address
import os
from pathlib import Path
import socket
import sqlite3
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch

import numpy as np

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import online_music  # noqa: E402
import online_music_security  # noqa: E402
import release_gate  # noqa: E402
import sag_embedding  # noqa: E402
import sag_knowledge  # noqa: E402


def _check(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(f"CHECK FAILED: {msg}")


def _fake_dns(host, port, *args, **kwargs):
    low = (host or "").lower()
    if low in {"127.0.0.1", "localhost", "::1"}:
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port or 80))]
    if low.endswith(".internal") or low == "intranet":
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.42", port or 443))]
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port or 443))]


async def test_online_music_reexports_and_security() -> None:
    expected_symbols = (
        "DEFAULT_SOURCE_ORDER",
        "PROVIDER_LABELS",
        "PROVIDER_SHORT",
        "RADIO_HINT_RE",
        "ONLINE_EXPLICIT_RE",
        "MUSIC_DOMAIN_RE",
        "_ZH_TO_EN_HINTS",
        "parse_online_music_request",
        "_protect_secret",
        "_unprotect_secret",
        "_media_id",
        "_is_truly_public_ip",
        "_norm_host_idna",
        "_host_is_public",
        "_validate_public_url",
        "resolve_public_url",
        "_PinnedResolver",
        "make_pinned_connector",
        "_validate_navidrome_url",
        "_parse_lrc_text",
        "_translate_hints",
    )
    for sym in expected_symbols:
        _check(hasattr(online_music_security, sym), f"online_music_security missing {sym}")
        _check(hasattr(online_music, sym), f"online_music missing re-export {sym}")
        _check(getattr(online_music, sym) is getattr(online_music_security, sym), f"online_music.{sym} identity mismatch")

    _check(hasattr(online_music, "socket"), "online_music must retain socket import for monkeypatch compatibility")
    _check(hasattr(online_music, "OnlineMusicHub"), "online_music missing OnlineMusicHub")

    # 1. Intent parser & hint translation & LRC parsing
    req = online_music.parse_online_music_request("在 Audius 放一首钢琴曲")
    _check(req is not None and req["provider"] == "audius" and req["play"] is True, f"Unexpected parse: {req}")
    _check(online_music.parse_online_music_request("只查本地音乐") is None, "Local-only query must return None")
    _check("piano" in online_music._translate_hints("钢琴曲"), "Hint translation failed for 钢琴")
    _check("guzheng" in online_music._translate_hints("古筝独奏"), "Hint translation failed for 古筝")

    lrc_lines = online_music._parse_lrc_text("[ti:Demo]\n[00:01.25]第一行歌词\n[00:05.50]Second line\n")
    _check(len(lrc_lines) == 2 and lrc_lines[0]["text"] == "第一行歌词" and abs(lrc_lines[0]["time"] - 1.25) < 1e-3, f"Bad LRC: {lrc_lines}")

    # 2. DPAPI / secret round-trip, media_id determinism, Navidrome URL validation
    sealed = online_music._protect_secret("navidrome", "v85_top_secret!")
    _check(sealed and "v85_top_secret!" not in sealed, "Secret must be encrypted")
    _check(online_music._unprotect_secret("navidrome", sealed) == "v85_top_secret!", "Secret round-trip mismatch")
    _check(online_music._media_id("audius", "trk_1") == online_music_security._media_id("audius", "trk_1"), "media_id drift")
    _check(online_music._validate_navidrome_url("http://192.168.1.9:4533/") == "http://192.168.1.9:4533", "Navidrome URL norm failed")
    try:
        online_music._validate_navidrome_url("http://user:pw@192.168.1.9:4533")
    except ValueError:
        pass
    else:
        raise AssertionError("Navidrome URL with embedded credentials must be rejected")

    # 3. SSRF public-IP validation & DNS pinning via monkeypatched online_music.socket.getaddrinfo
    _check(online_music._is_truly_public_ip(ip_address("93.184.216.34")) is True, "Public IP rejected")
    _check(online_music._is_truly_public_ip(ip_address("100.64.0.1")) is False, "CGNAT IP allowed")
    _check(online_music._is_truly_public_ip(ip_address("169.254.169.254")) is False, "Metadata IP allowed")
    _check(online_music._norm_host_idna("[::1]") == "::1", "IPv6 normalization failed")

    with patch("online_music.socket.getaddrinfo", side_effect=_fake_dns):
        _check(online_music._host_is_public("api.audius.co") is True, "Public host rejected under monkeypatch")
        _check(online_music._host_is_public("db.internal") is False, "Internal host allowed under monkeypatch")
        _check(
            online_music._validate_public_url("https://api.audius.co/v1/tracks/1/stream", allow_http=False).startswith("https://"),
            "Valid public HTTPS URL rejected",
        )
        for bad_url in (
            "http://127.0.0.1/x.mp3",
            "https://10.0.0.1/x.mp3",
            "https://169.254.169.254/latest/meta-data",
            "https://db.internal/x.mp3",
            "http://api.audius.co/x.mp3",
        ):
            try:
                online_music._validate_public_url(bad_url, allow_http=False)
            except ValueError:
                pass
            else:
                raise AssertionError(f"SSRF guard failed to block {bad_url}")

        resolved_url, host, pinned_ip = await online_music.resolve_public_url("https://api.audius.co/stream", allow_http=False)
        _check(resolved_url == "https://api.audius.co/stream" and host == "api.audius.co" and pinned_ip == "93.184.216.34", f"Bad resolve: {(resolved_url, host, pinned_ip)}")

    resolver = online_music._PinnedResolver("api.audius.co", "93.184.216.34")
    pinned_rows = await resolver.resolve("api.audius.co", 443)
    _check(pinned_rows and pinned_rows[0]["host"] == "93.184.216.34" and pinned_rows[0]["port"] == 443, f"Bad pinned resolve: {pinned_rows}")
    try:
        await resolver.resolve("evil.example", 443)
    except OSError:
        pass
    else:
        raise AssertionError("_PinnedResolver must reject unpinned hostnames")
    await resolver.close()

    conn = online_music.make_pinned_connector("api.audius.co", "93.184.216.34")
    await conn.close()


def test_sag_reexports_and_retrieval() -> None:
    expected_symbols = (
        "VECTOR_DIM",
        "NEURAL_VECTOR_DIM",
        "CONCEPT_CLUSTERS",
        "STOP_BIGRAMS",
        "STOP_ENTITIES",
        "QUOTED_RE",
        "PERSON_RE",
        "PROJECT_RE",
        "_PROJECT_STOP_PREFIX",
        "ASCII_TERM_RE",
        "_BGE_LOCK",
        "_now_iso",
        "_norm_iso_ts",
        "_recency_boost",
        "_norm",
        "_char_ngrams",
        "_fts_tokens",
        "extract_entities",
        "embed_text_local",
        "_resolve_bge_dir",
        "_get_bge_embedder",
        "embed_text_neural",
    )
    for sym in expected_symbols:
        _check(hasattr(sag_embedding, sym), f"sag_embedding missing {sym}")
        _check(hasattr(sag_knowledge, sym), f"sag_knowledge missing re-export {sym}")
        _check(getattr(sag_knowledge, sym) is getattr(sag_embedding, sym), f"sag_knowledge.{sym} identity mismatch")

    _check(hasattr(sag_knowledge, "SAGKnowledgeBase"), "sag_knowledge missing SAGKnowledgeBase")

    # 1. Timestamp normalization, recency boost, ngrams, FTS tokens, entity extraction
    _check(sag_knowledge._norm_iso_ts("2026-12-01T10:00:00Z") == "2026-12-01T10:00:00+00:00", "UTC Z norm failed")
    _check(sag_knowledge._norm_iso_ts("2026-12-01T10:00:00") == "2026-12-01T10:00:00+00:00", "Naive ISO norm failed")
    now_iso = sag_knowledge._now_iso()
    old_iso = (datetime.now(timezone.utc) - timedelta(days=120)).isoformat(timespec="seconds")
    _check(
        sag_knowledge._recency_boost(now_iso, 1.4, 5) > sag_knowledge._recency_boost(old_iso, 0.6, 0),
        "Recency boost monotonicity failed",
    )
    grams = sag_knowledge._char_ngrams("星门项目部署方案 Python")
    _check("星门" in grams and "python" in grams, f"Unexpected ngrams: {grams[:10]}")
    fts = sag_knowledge._fts_tokens("星门项目部署方案 Python")
    _check("星门" in fts and "python" in fts, f"Unexpected FTS tokens: {fts}")

    ents = sag_knowledge.extract_entities("老王负责《星门计划》的星环项目，使用 Python 部署并喝不加糖美式")
    ent_names = {e[0] for e in ents}
    _check("老王" in ent_names and "星门计划" in ent_names and "星环项目" in ent_names, f"Missing entities: {ents}")

    # 2. Local 256-d embedding unit norm & semantic similarity + offline neural embedder guard
    v_coffee = sag_knowledge.embed_text_local("我平时喜欢喝不加糖纯美式咖啡")
    v_latte = sag_knowledge.embed_text_local("下午点一杯黑咖啡少冰拿铁")
    v_gpu = sag_knowledge.embed_text_local("RTX 3070 显卡显存与风扇温度监控")
    _check(v_coffee.shape == (sag_knowledge.VECTOR_DIM,) and v_coffee.dtype == np.float32, f"Bad shape/dtype: {v_coffee.shape}/{v_coffee.dtype}")
    _check(abs(float(np.linalg.norm(v_coffee)) - 1.0) < 1e-4, "Local embedding must be L2-normalized")
    _check(float(v_coffee @ v_latte) > float(v_coffee @ v_gpu), "Concept cluster similarity failed")

    prev_neural = os.environ.get("MOSS_SAG_NEURAL_EMBED")
    try:
        os.environ["MOSS_SAG_NEURAL_EMBED"] = "0"
        _check(sag_knowledge._resolve_bge_dir() is None, "MOSS_SAG_NEURAL_EMBED=0 must disable BGE dir resolution")
    finally:
        if prev_neural is None:
            os.environ.pop("MOSS_SAG_NEURAL_EMBED", None)
        else:
            os.environ["MOSS_SAG_NEURAL_EMBED"] = prev_neural

    # 3. Isolated :memory: SAGKnowledgeBase end-to-end search + hyperedge + auto_recall + status_snapshot
    db = sqlite3.connect(":memory:")
    try:
        sag = sag_knowledge.SAGKnowledgeBase(db)
        e1 = sag.upsert_event(
            title="星环项目负责人",
            content="老王负责星环项目的核心后端网关排期与发布评审。",
            source="note",
            source_ref="note:1",
            owner_code="MOSS",
        )
        e2 = sag.upsert_event(
            title="老王出差行程",
            content="老王下周二飞深圳出差，偏好靠窗座位，不喝含糖饮料。",
            source="note",
            source_ref="note:2",
            owner_code="MOSS",
        )
        res = sag.search("星环项目网关评审", limit=4, hops=1, owner_code="MOSS")
        _check(res["direct"] and res["direct"][0]["id"] == e1["id"], f"Direct SAG search miss: {res}")
        hyper_ids = {h["id"] for h in res["hyperedge"]}
        _check(e2["id"] in hyper_ids, f"Expected hyperedge hit E#{e2['id']}, got {res['hyperedge']}")
        _check("【SAG 直接命中知识】" in res["evidence_text"], "Missing search evidence header")
        _check("【SAG 动态超边多跳关联线索】" in res["evidence_text"], "Missing hyperedge evidence header")

        ar = sag.auto_recall("老王负责的星环项目有什么关联安排？", owner_code="MOSS")
        _check(bool(ar["items"]) and "【本机 SAG 知识与关联线索参考" in ar["evidence_text"], f"auto_recall failed: {ar}")

        snap_owner = sag.status_snapshot(owner_code="MOSS")
        snap_all = sag.status_snapshot(owner_code=None)
        _check(snap_owner["event_count"] == 2 and snap_all["event_count"] == 2, f"Snapshot count mismatch: {snap_owner} / {snap_all}")
        _check(snap_owner["entity_count"] >= 2 and snap_all["edge_count"] >= 2, f"Snapshot graph mismatch: {snap_owner}")
    finally:
        db.close()


def test_arch_limits_and_release_gate() -> None:
    # 1. Strict target line budgets & release_gate constants
    om_lines = len((ROOT / "online_music.py").read_text(encoding="utf-8").splitlines())
    sag_lines = len((ROOT / "sag_knowledge.py").read_text(encoding="utf-8").splitlines())
    _check(om_lines <= 950, f"online_music.py exceeds v8.5 950L target: {om_lines}L")
    _check(sag_lines <= 900, f"sag_knowledge.py exceeds v8.5 900L target: {sag_lines}L")

    _check(release_gate.FILE_LINE_LIMITS.get("online_music.py") == 1000, str(release_gate.FILE_LINE_LIMITS))
    _check(release_gate.FILE_LINE_LIMITS.get("sag_knowledge.py") == 950, str(release_gate.FILE_LINE_LIMITS))
    _check("online_music_security.py" in release_gate.LEAF_NO_BRAIN_MODULES, "online_music_security.py missing from LEAF_NO_BRAIN_MODULES")
    _check("sag_embedding.py" in release_gate.LEAF_NO_BRAIN_MODULES, "sag_embedding.py missing from LEAF_NO_BRAIN_MODULES")
    _check(len(release_gate.LEAF_NO_BRAIN_MODULES) >= 14, f"Expected >= 14 LEAF_NO_BRAIN_MODULES, got {len(release_gate.LEAF_NO_BRAIN_MODULES)}")

    gate_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check("verify_v85_av_and_arch.py" in gate_src, "release_gate.py Stage 2 missing verify_v85_av_and_arch.py")

    # 2. AST hygiene & zero brain/core/serve import audit on all 4 E1 modules
    forbidden_roots = {"brain", "core", "serve"}
    leaf_only = {"online_music_security.py", "sag_embedding.py"}
    for rel in ("online_music_security.py", "online_music.py", "sag_embedding.py", "sag_knowledge.py"):
        pf = ROOT / rel
        tree = ast.parse(pf.read_text(encoding="utf-8"), filename=str(pf))
        for node in ast.walk(tree):
            if isinstance(node, ast.ExceptHandler) and node.type is None:
                raise AssertionError(f"Bare except in {rel}:{node.lineno}")
            if rel in leaf_only:
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        root_pkg = alias.name.split(".", 1)[0]
                        _check(root_pkg not in forbidden_roots, f"Forbidden import {alias.name} in {rel}:{node.lineno}")
                elif isinstance(node, ast.ImportFrom):
                    root_pkg = (node.module or "").split(".", 1)[0]
                    _check(root_pkg not in forbidden_roots, f"Forbidden from-import {node.module} in {rel}:{node.lineno}")
        visitor = release_gate._AsyncSleepVisitor()
        visitor.visit(tree)
        _check(not visitor.hits, f"Blocking time.sleep in async def in {rel}: {visitor.hits}")

    # 3. Isolated temp-dir enforcement tests for new release_gate rules
    for rel, limit in (("online_music.py", 1000), ("sag_knowledge.py", 950)):
        with TemporaryDirectory(prefix="v85-gate-limit-") as td:
            r = Path(td)
            (r / rel).write_text("# line\n" * (limit + 1), encoding="utf-8")
            try:
                release_gate.audit_python_architecture(root=r, check_line_limits=True)
            except RuntimeError as exc:
                _check(f"{rel}:{limit + 1} exceeds line limit ({limit + 1} > {limit})" in str(exc), str(exc))
            else:
                raise AssertionError(f"Expected {rel} > {limit} gate failure")

    for leaf in ("online_music_security.py", "sag_embedding.py"):
        with TemporaryDirectory(prefix="v85-gate-leaf-") as td:
            r = Path(td)
            (r / leaf).write_text("from brain import router\n", encoding="utf-8")
            try:
                release_gate.audit_python_architecture(root=r, check_line_limits=False)
            except RuntimeError as exc:
                _check(f"{leaf}:1 forbidden import from 'brain'" in str(exc), str(exc))
            else:
                raise AssertionError(f"Expected {leaf} brain import rejection")


def main() -> None:
    asyncio.run(test_online_music_reexports_and_security())
    test_sag_reexports_and_retrieval()
    test_arch_limits_and_release_gate()
    print("V85_AV_AND_ARCH_OK")


if __name__ == "__main__":
    main()
