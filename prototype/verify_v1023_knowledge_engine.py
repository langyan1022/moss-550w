"""Offline verification for Stage A of the personal knowledge engine."""

from __future__ import annotations

import asyncio
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
import zlib

import numpy as np
from aiohttp import web
from aiohttp.test_utils import make_mocked_request
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from brain.handler_memory_cognitive import _h_ingest_knowledge
from brain.registry import INGEST_KNOWLEDGE
from brain.router import select_tools_for_turn
from doc_extract import chunk_document_text, extract_document_bytes, extract_document_path, extract_document_text
from sag_embedding import embed_text_neural
from sag_knowledge import SAGKnowledgeBase
from testkit import local_test_transport
from sag_sources import (
    add_knowledge_folder,
    get_sag_sources_overview,
    ingest_url_to_sag,
    list_knowledge_folders,
    reindex_neural_vectors,
    remove_knowledge_folder,
    sync_knowledge_folder,
)

_PUBLIC_URL = "https://93.184.216.34/knowledge"
_PDF_LINES = ("baselinekey Copper beacon on the first page.", "baselinekey Silver mirror on the second page.")


def _make_pdf(path: Path) -> None:
    with PdfWriter() as writer:
        name = NameObject
        for line in _PDF_LINES:
            page = writer.add_blank_page(width=300, height=200)
            page[name("/Resources")] = DictionaryObject({
                name("/Font"): DictionaryObject({
                    name("/F1"): DictionaryObject({
                        name("/Type"): name("/Font"),
                        name("/Subtype"): name("/Type1"),
                        name("/BaseFont"): name("/Helvetica"),
                    }),
                }),
            })
            stream = DecodedStreamObject()
            encoded = line.encode("ascii").hex()
            stream.set_data(f"BT /F1 12 Tf 20 100 Td [<{encoded}>] TJ ET".encode("ascii"))
            page[name("/Contents")] = writer._add_object(stream)
        writer.write(path)


def test_document_extraction(root: Path) -> Path:
    pdf_path = root / "two-pages.pdf"
    _make_pdf(pdf_path)
    extracted = extract_document_path(pdf_path)
    assert extracted["meta"]["extracted"] and extracted["meta"]["pages"] == 2, extracted
    text = extract_document_text(pdf_path)
    for page, line in enumerate(_PDF_LINES, 1):
        assert f"[第 {page} 页]\n{line}" in text, text
    fallback_stream = zlib.compress(b"BT (Recovered by FlateDecode) Tj ET")
    fallback_raw = b"%PDF-1.4\nstream\n" + fallback_stream + b"\nendstream\n"
    with patch("pypdf.PdfReader", side_effect=ValueError("PDF reader unavailable")):
        fallback = extract_document_bytes("fallback.pdf", fallback_raw)
    assert fallback["text"] == "Recovered by FlateDecode" and fallback["meta"]["extracted"], fallback

    long_file = root / "long.txt"
    long_file.write_text("A" * 20_000 + "finalmarker", encoding="utf-8")
    assert "finalmarker" not in extract_document_text(long_file)
    assert extract_document_text(long_file, max_chars=120_000).endswith("finalmarker")
    print("  [OK] real pypdf page markers, FlateDecode fallback and extraction limits")
    return pdf_path


def test_structure_aware_chunking() -> None:
    long_paragraph = "".join(f"Segment {i:02d} contains a distinct reference. " for i in range(9))
    text = (
        "# Overview\nOpening paragraph.\n\nIndependent second paragraph.\n\n"
        f"[第 3 页]\n## Background\n{long_paragraph}\n\n"
        "[第 4 页]\n### Appendix\nLast page evidence."
    )
    chunks = chunk_document_text(text, title="Sample", chunk_size=85, overlap=18)
    assert [chunk["chunk_idx"] for chunk in chunks] == list(range(len(chunks))), chunks
    assert all(chunk["text"].strip() and len(chunk["text"]) <= 85 for chunk in chunks), chunks
    assert chunks[0]["heading"] == "Overview" and chunks[0]["page"] is None, chunks
    assert chunks[-1]["heading"] == "Appendix" and chunks[-1]["page"] == 4, chunks
    assert "Last page evidence" in chunks[-1]["text"], chunks[-1]
    page_three = [chunk["text"] for chunk in chunks if chunk["page"] == 3]
    assert len(page_three) > 1 and all(
        chunk["heading"] == "Background" for chunk in chunks if chunk["page"] == 3
    ), chunks
    assert all(first[-18:] == second[:18] for first, second in zip(page_three, page_three[1:])), page_three
    capped = chunk_document_text(text, chunk_size=85, overlap=18, max_chunks=2)
    assert capped == chunks[:2], capped
    assert chunk_document_text(" \n\t\n\n") == []
    print("  [OK] heading, paragraph, page, overlap and chunk cap")


def _source_rows(sag: SAGKnowledgeBase, source_ref: str) -> list[tuple]:
    return sag.db.execute(
        "SELECT id, source, title, content, pointer_ref FROM sag_events WHERE source_ref=? ORDER BY id",
        (source_ref,),
    ).fetchall()


def _index_vector(sag: SAGKnowledgeBase, event_id: int) -> None:
    vector = np.zeros(512, dtype=np.float32)
    vector[0] = 1.0
    assert sag._vec_ready, "sqlite-vec is required for verification"
    with sag.db:
        sag.db.execute(
            "INSERT INTO sag_vec_events(event_id, owner_code, embedding) VALUES (?, ?, ?)",
            (event_id, "MOSS", vector.tobytes()),
        )


def _assert_auxiliary_rows_purged(sag: SAGKnowledgeBase, event_ids: set[int]) -> None:
    for table in ("sag_events_fts", "sag_event_entities", "sag_vec_events"):
        rows = sag.db.execute(f"SELECT event_id FROM {table}").fetchall()
        assert event_ids.isdisjoint(row[0] for row in rows), (table, event_ids, rows)


def test_folder_lifecycle(sag: SAGKnowledgeBase, root: Path, pdf_path: Path) -> None:
    folder = root / "library"
    folder.mkdir()
    nested = folder / "nested"
    nested.mkdir()
    markdown = folder / "project.md"
    markdown.write_text("# Guidance\nBaselinekey obsoleteword is the original guidance.", encoding="utf-8")
    (folder / "notes.txt").write_text("baselinekey Local notes about the project.", encoding="utf-8")
    mounted_pdf = nested / pdf_path.name
    mounted_pdf.write_bytes(pdf_path.read_bytes())
    for dirname in (".hidden", "node_modules"):
        ignored = folder / dirname
        ignored.mkdir()
        (ignored / "ignored.txt").write_text("This file should be ignored.", encoding="utf-8")
    (folder / ".hidden.txt").write_text("This hidden file should be ignored.", encoding="utf-8")

    mount = add_knowledge_folder(sag.db, str(folder), label="Working library")
    fid = mount["id"]
    assert mount["path"] == str(folder.resolve()) and mount["label"] == "Working library", mount
    assert list_knowledge_folders(sag.db, owner_code="OP19") == []
    sensitive_dir = root / ".ssh"
    sensitive_dir.mkdir()
    for invalid_path in (folder.anchor, str(folder / "missing"), str(sensitive_dir)):
        try:
            add_knowledge_folder(sag.db, invalid_path)
        except ValueError:
            pass
        else:
            raise AssertionError(f"unexpected allowed folder: {invalid_path}")

    initial = sync_knowledge_folder(sag, fid)
    assert not initial["errors"] and initial["added_files"] == 3, initial
    assert initial["folder"]["file_count"] == 3 and initial["folder"]["last_synced_at"], initial
    assert initial["chunks_ingested"] == initial["folder"]["chunk_count"], initial

    md_ref, pdf_ref = str(markdown.resolve()), str(mounted_pdf.resolve())
    old_md = _source_rows(sag, md_ref)
    pdf_rows = _source_rows(sag, pdf_ref)
    assert len(old_md) == 1 and old_md[0][1] == "doc" and "Guidance" in old_md[0][2], old_md
    assert len(pdf_rows) == 2 and all(
        str(page) in row[4] and line in row[3]
        for page, (row, line) in enumerate(zip(pdf_rows, _PDF_LINES), 1)
    ), pdf_rows
    initial_ids = {row[0] for row in sag.db.execute("SELECT id FROM sag_events")}
    for event_id in initial_ids:
        _index_vector(sag, event_id)

    sag.upsert_event(content="Unmanaged, eligible knowledge for cold pruning.", source="doc", importance=1.8)
    assert sag.prune_cold_events(max_events=1, owner_code="MOSS") == 0
    assert sag.prune_cold_events(max_events=0, owner_code="MOSS") == 1
    assert {row[0] for row in sag.db.execute("SELECT id FROM sag_events")} == initial_ids

    unchanged = sync_knowledge_folder(sag, fid)
    assert unchanged["skipped_files"] == 3 and unchanged["chunks_ingested"] == 0, unchanged
    assert unchanged["added_files"] == unchanged["updated_files"] == unchanged["removed_files"] == 0, unchanged
    stamp = markdown.stat()
    os.utime(markdown, ns=(stamp.st_atime_ns, stamp.st_mtime_ns + 2_000_000_000))
    timestamp_only = sync_knowledge_folder(sag, fid)
    assert timestamp_only["skipped_files"] == 3 and timestamp_only["chunks_ingested"] == 0, timestamp_only
    assert _source_rows(sag, md_ref) == old_md

    markdown.write_text("# Guidance\nBaselinekey replacementword supersedes the previous record.", encoding="utf-8")
    modified = sync_knowledge_folder(sag, fid)
    assert not modified["errors"] and modified["updated_files"] == 1 and modified["skipped_files"] == 2, modified
    fresh_md = _source_rows(sag, md_ref)
    assert len(fresh_md) == 1 and "replacementword" in fresh_md[0][3], fresh_md
    assert fresh_md[0][0] != old_md[0][0] and "obsoleteword" not in fresh_md[0][3], fresh_md
    _assert_auxiliary_rows_purged(sag, {old_md[0][0]})

    capped = sync_knowledge_folder(sag, fid, max_files=1)
    assert capped["removed_files"] == 0 and capped["folder"]["file_count"] == 3, capped
    before = sag.search("baselinekey", limit=12, hops=0, touch=False)["direct"]
    mounted_pdf.unlink()
    deleted = sync_knowledge_folder(sag, fid)
    assert deleted["removed_files"] == 1 and deleted["folder"]["file_count"] == 2, deleted
    after = sag.search("baselinekey", limit=12, hops=0, touch=False)["direct"]
    assert len(after) < len(before) and not _source_rows(sag, pdf_ref), (before, after)
    _assert_auxiliary_rows_purged(sag, {row[0] for row in pdf_rows})

    remaining_ids = {row[0] for row in sag.db.execute("SELECT id FROM sag_events")}
    remove_knowledge_folder(sag, fid)
    assert not list_knowledge_folders(sag.db)
    assert sag.db.execute("SELECT COUNT(*) FROM sag_folder_files").fetchone()[0] == 0
    assert sag.db.execute("SELECT COUNT(*) FROM sag_events").fetchone()[0] == 0
    _assert_auxiliary_rows_purged(sag, remaining_ids)
    print("  [OK] mounted folder SHA-256 lifecycle, cold-prune retention and index cleanup")


def _article(url: str, marker: str = "freshclip") -> dict:
    return {
        "title": "Clipped article",
        "url": url,
        "text": "\n\n".join(f"## Topic {i}\n{marker} Public article paragraph about local knowledge." for i in range(5)),
    }


async def test_url_clipping(sag: SAGKnowledgeBase) -> None:
    fetch = AsyncMock(return_value=_article(_PUBLIC_URL, "oldclip"))
    first = await ingest_url_to_sag(sag, _PUBLIC_URL, fetch_fn=fetch)
    assert first["ok"] and first["title"] == "Clipped article" and first["chunks"] > 1, first
    first_ids = set(first["event_ids"])
    assert len(first_ids) == first["chunks"] == len(_source_rows(sag, _PUBLIC_URL)), first

    fetch.return_value = _article(_PUBLIC_URL)
    second = await ingest_url_to_sag(sag, _PUBLIC_URL + "#read-more", title="Renamed", fetch_fn=fetch)
    assert second["ok"] and second["url"] == _PUBLIC_URL and second["title"] == "Renamed", second
    rows = _source_rows(sag, _PUBLIC_URL)
    assert len(rows) == second["chunks"] and all(
        row[1] == "web" and "freshclip" in row[3] and "oldclip" not in row[3] for row in rows
    ), rows
    assert first_ids.isdisjoint(row[0] for row in rows), rows
    _assert_auxiliary_rows_purged(sag, first_ids)

    fetch.reset_mock()
    for invalid in ("http://127.0.0.1/private", "file:///example.txt"):
        blocked = await ingest_url_to_sag(sag, invalid, fetch_fn=fetch)
        assert not blocked["ok"] and not blocked["event_ids"] and blocked.get("error"), blocked
    fetch.assert_not_awaited()
    print("  [OK] URL clipping, replacement and SSRF rejection before fetch")


def test_neural_reindex(sag: SAGKnowledgeBase) -> None:
    overview = get_sag_sources_overview(sag)
    if overview["neural_available"]:
        live = embed_text_neural("Local knowledge engine verification")
        assert live is not None and live.shape == (512,), overview
        print("  [OK] live CPU BGE 512d inference")
    else:
        skipped = reindex_neural_vectors(sag)
        assert skipped["skipped"] and skipped["reindexed"] == 0, skipped
        print("  [SKIP] live CPU BGE unavailable, verified graceful skip")

    legacy = sag.upsert_event(content="Legacy semantic event", source="doc")
    missing = sag.upsert_event(content="Missing vector event", source="doc")
    outsider = sag.upsert_event(content="Private operator event", source="doc", owner_code="OP19")
    with sag.db:
        sag.db.execute("DELETE FROM sag_vec_events")
        sag.db.execute("UPDATE sag_events SET embed_model='local-sag-256d'")
        sag.db.execute("UPDATE sag_events SET embed_model='bge-small-zh-v1.5' WHERE id=?", (missing["id"],))
    _index_vector(sag, legacy["id"])
    vector = np.zeros(512, dtype=np.float32)
    vector[1] = 1.0
    with (
        patch("sag_sources._get_bge_embedder", return_value=(object(), object())),
        patch("sag_knowledge._resolve_bge_dir", return_value=Path(".")),
        patch("sag_knowledge.embed_text_neural", return_value=vector),
    ):
        result = reindex_neural_vectors(sag)
        assert result["reindexed"] == 2 and not result["skipped"], result
        assert reindex_neural_vectors(sag)["reindexed"] == 0
        overview = get_sag_sources_overview(sag)
    assert overview["total_events"] == overview["vec_indexed_count"] == 2, overview
    assert overview["neural_available"] and "bge-small-zh-v1.5" in overview["neural_model"], overview
    assert sag.db.execute("SELECT id, embed_model FROM sag_events ORDER BY id").fetchall() == [
        (legacy["id"], "bge-small-zh-v1.5"),
        (missing["id"], "bge-small-zh-v1.5"),
        (outsider["id"], "local-sag-256d"),
    ]
    assert sag.db.execute("SELECT event_id, embedding FROM sag_vec_events ORDER BY event_id").fetchall() == [
        (legacy["id"], vector.tobytes()),
        (missing["id"], vector.tobytes()),
    ]
    print("  [OK] 512d reindex repairs missing and legacy vectors with owner isolation")


def test_neural_search(sag: SAGKnowledgeBase) -> None:
    exact_vector = np.zeros(512, dtype=np.float32)
    exact_vector[0] = 1.0
    near_vector = np.zeros_like(exact_vector)
    near_vector[:2] = (0.8, 0.6)
    query = "xyzquork"
    with patch("sag_knowledge.embed_text_neural", return_value=exact_vector):
        exact = sag.upsert_event(content="Exact semantic counterpart", source="doc", owner_code="OP19")
        hits = sag.search(query, owner_code="OP19", hops=0, touch=False)["direct"]
        assert [(hit["id"], hit["neural_sim"]) for hit in hits] == [(exact["id"], 1.0)], hits
        # Fill both vector partitions with closer but ineligible candidates than the two near matches.
        for idx in range(33):
            sag.upsert_event(content=f"Host private catalogue entry {idx}", source="doc")
            sag.upsert_event(
                content=f"Expired operator entry {idx}", source="doc", owner_code="OP19",
                valid_from="2000-01-01", valid_to="2001-01-01",
            )
    with patch("sag_knowledge.embed_text_neural", return_value=near_vector):
        public = sag.upsert_event(content="Public catalogue result", source="web")
        own = sag.upsert_event(content="Current operator result", source="doc", owner_code="OP19")
    with patch("sag_knowledge.embed_text_neural", return_value=exact_vector):
        hits = sag.search(query, owner_code="OP19", limit=8, hops=0, touch=False)["direct"]
        assert {hit["id"]: hit["neural_sim"] for hit in hits} == {
            exact["id"]: 1.0, own["id"]: 0.8, public["id"]: 0.8,
        }, hits
        private_hits = sag.search(
            query, owner_code="OP19", include_public=False, limit=8, hops=0, touch=False,
        )["direct"]
        assert {hit["id"] for hit in private_hits} == {exact["id"], own["id"]}, private_hits
    print("  [OK] exact cosine match and eligibility before vector top-k")


async def _request(
    app: web.Application, method: str, path: str, *, body: dict | None = None, cookie: str = "",
    remote: str = "127.0.0.1",
):
    headers = {"Host": "localhost:0", "Origin": "http://localhost:0"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    if cookie:
        headers["Cookie"] = f"moss_auth={cookie}"
    request = make_mocked_request(method, path, headers=headers, app=app, transport=local_test_transport(remote))
    request._read_bytes = json.dumps(body).encode("utf-8") if body is not None else b""
    return await app._handle(request)


async def test_ingest_tool(sag: SAGKnowledgeBase, root: Path) -> None:
    schema = INGEST_KNOWLEDGE["input_schema"]
    assert {"url", "folder_path", "content", "file_path", "sync_all"} <= schema["properties"].keys(), schema
    assert not {"url", "folder_path", "content", "file_path"} & set(schema["required"]), schema
    for request in ("把这个网页收进知识库", "挂载这个目录到知识库", "同步知识库"):
        selected = select_tools_for_turn("local", request, plain_prose=True)
        assert "ingest_knowledge" in {tool["name"] for tool in selected}, (request, selected)

    ctx = SimpleNamespace(moss=SimpleNamespace(sag=sag), turn_owner="MOSS", is_host_owner=True)
    article_url = _PUBLIC_URL + "-handler"
    url_reply = await _h_ingest_knowledge(ctx, {"url": article_url})
    assert "Clipped article" in url_reply and len(_source_rows(sag, article_url)) > 1, url_reply
    handler_folder = root / "handler-library"
    handler_folder.mkdir()
    (handler_folder / "notes.txt").write_text("A mounted library via the knowledge handler.", encoding="utf-8")
    folder_reply = await _h_ingest_knowledge(ctx, {"folder_path": str(handler_folder)})
    folders = list_knowledge_folders(sag.db)
    assert folders and folders[0]["id"] and folders[0]["file_count"] == 1, folder_reply
    handler_file = handler_folder / "notes.txt"
    handler_file.write_text("Revised content synced through the knowledge handler.", encoding="utf-8")
    sync_reply = await _h_ingest_knowledge(ctx, {"sync_all": True})
    rows = _source_rows(sag, str(handler_file.resolve()))
    assert len(rows) == 1 and "Revised content" in rows[0][3], sync_reply

    legacy_file = root / "manual.txt"
    legacy_ref = f"{legacy_file.name}#1"
    sag.upsert_event(content="A pre-upgrade file chunk.", source="file", source_ref=legacy_ref)
    legacy_file.write_text("A file loaded by the legacy handler.", encoding="utf-8")
    await _h_ingest_knowledge(ctx, {"file_path": str(legacy_file)})
    assert not _source_rows(sag, legacy_ref), legacy_ref
    legacy_file.write_text("Replacement content for the legacy handler.", encoding="utf-8")
    await _h_ingest_knowledge(ctx, {"file_path": str(legacy_file)})
    rows = _source_rows(sag, str(legacy_file.resolve()))
    assert len(rows) == 1 and "Replacement content" in rows[0][3], rows
    assert "E#" in await _h_ingest_knowledge(ctx, {"content": "A legacy inline knowledge entry."})
    assert "E#" in await _h_ingest_knowledge(ctx, {"text": "An inline entry using the text alias."})
    print("  [OK] ingest tool URL, folder, sync-all, file, text and natural routing")


async def test_http(app: web.Application, sag: SAGKnowledgeBase, root: Path) -> None:
    guest_session = await _request(app, "POST", "/api/auth/verify", body={"code": "OP19"})
    assert guest_session.status == 200
    guest_cookie = guest_session.cookies["moss_auth"].value
    owner_session = await _request(app, "POST", "/api/auth/verify", body={"code": "MOSS"})
    assert owner_session.status == 200
    owner_cookie = owner_session.cookies["moss_auth"].value

    api = "/api/brain/sag"
    http_folder = root / "http-library"
    http_folder.mkdir()
    (http_folder / "notes.txt").write_text("A separate library for the HTTP routes.", encoding="utf-8")
    remote_url = _PUBLIC_URL + "-route"
    route_cases = [
        ("GET", api + "/sources", None),
        ("POST", api + "/folders", {"path": str(http_folder), "label": "HTTP library", "recursive": False}),
        ("POST", api + "/folders/{id}/sync", None),
        ("POST", api + "/folders/sync-all", None),
        ("DELETE", api + "/folders/{id}", None),
        ("POST", api + "/clip-url", {"url": remote_url, "title": "Web route article"}),
        ("POST", api + "/reindex", None),
    ]
    before = get_sag_sources_overview(sag)
    assert {
        "folders", "total_events", "total_entities", "vec_indexed_count",
        "neural_available", "neural_model", "sources_breakdown", "recent_docs",
    } <= before.keys(), before
    for method, path, body in route_cases:
        denied = await _request(app, method, path.format(id=1), body=body, cookie=guest_cookie)
        assert denied.status == 403, (method, path, denied.status, denied.text)
    unauthenticated = await _request(app, "GET", api + "/sources", remote="198.51.100.8")
    assert unauthenticated.status == 401, unauthenticated.status
    assert get_sag_sources_overview(sag) == before

    mounted_id = None
    for method, path, body in route_cases:
        response = await _request(app, method, path.format(id=mounted_id), body=body, cookie=owner_cookie)
        assert response.status == 200, (method, path, response.status, response.text)
        if path.endswith("/folders"):
            mounted = json.loads(response.text)["folder"]
            assert mounted["file_count"] == 1 and mounted["label"] == "HTTP library", mounted
            mounted_id = mounted["id"]
    assert not list_knowledge_folders(sag.db)
    assert len(_source_rows(sag, remote_url)) > 1
    print("  [OK] seven HTTP owner gates, bodyless sync/reindex and rejected unauthenticated access")


async def main() -> None:
    from core import Moss
    from serve import application

    with TemporaryDirectory(prefix="moss-v1023-") as tmp:
        root = Path(tmp)
        pdf_path = test_document_extraction(root)
        test_structure_aware_chunking()
        with closing(sqlite3.connect(":memory:", check_same_thread=False)) as db:
            sag = SAGKnowledgeBase(db)
            test_neural_reindex(sag)
            test_neural_search(sag)
        with (
            closing(sqlite3.connect(":memory:", check_same_thread=False)) as db,
            patch("sag_knowledge.embed_text_neural", return_value=None),
        ):
            sag = SAGKnowledgeBase(db)
            test_folder_lifecycle(sag, root, pdf_path)
            await test_url_clipping(sag)
        with patch("sag_sources.web_tools.fetch_web_page", side_effect=_article):
            data = root / "app-data"
            moss = Moss(data, "http://127.0.0.1:0/v1", "mock-local", prefer_cloud=False)
            try:
                await test_ingest_tool(moss.sag, root)
                for folder in list_knowledge_folders(moss.sag.db):
                    remove_knowledge_folder(moss.sag, folder["id"])
                app = application(moss, lambda: "standby", data, 0, "verify-v1023", asyncio.Event())
                app.freeze()
                await test_http(app, moss.sag, root)
            finally:
                await moss.close()
    print("V1023_KNOWLEDGE_ENGINE_OK")


if __name__ == "__main__":
    asyncio.run(main())
