"""Mounted folders, web clips, and vector maintenance for SQLite SAG."""

from __future__ import annotations

import asyncio
from contextlib import contextmanager, nullcontext
import csv
import hashlib
import inspect
import os
from pathlib import Path
import sqlite3
import stat
from xml.etree.ElementTree import ParseError
import zipfile

from cognitive_utils import is_sensitive_fs_path, normalize_owner_code
from doc_extract import MAX_FILE_BYTES, SUPPORTED_DOC_EXTS, chunk_document_text, extract_document_bytes
from sag_embedding import NEURAL_MODEL, _get_bge_embedder, _now_iso
import web_tools


_SKIP_DIRS = frozenset({".git", "node_modules", ".venv", "venv", "__pycache__", "target", "dist", "build", "runs"})
_WINDOWS_SYSTEM_DIRS = frozenset({"windows", "program files", "program files (x86)", "programdata", "system volume information", "$recycle.bin"})
_POSIX_SYSTEM_DIRS = frozenset({"etc", "proc", "sys", "dev", "root", "boot", "usr", "bin", "sbin", "lib", "lib64"})
_SYNC_COUNTS = ("added_files", "updated_files", "removed_files", "skipped_files", "chunks_ingested", "pending_files")


def ensure_sag_source_tables(db) -> None:
    db.execute("""
        CREATE TABLE IF NOT EXISTS sag_knowledge_folders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            path TEXT NOT NULL,
            label TEXT NOT NULL DEFAULT '',
            recursive INTEGER NOT NULL DEFAULT 1,
            owner_code TEXT NOT NULL DEFAULT 'MOSS',
            last_synced_at TEXT,
            file_count INTEGER NOT NULL DEFAULT 0,
            chunk_count INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            UNIQUE(owner_code, path)
        )
    """)
    db.execute("""
        CREATE TABLE IF NOT EXISTS sag_folder_files (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            folder_id INTEGER NOT NULL,
            rel_path TEXT NOT NULL,
            abs_path TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            mtime REAL NOT NULL,
            mtime_ns INTEGER,
            size_bytes INTEGER NOT NULL,
            chunk_count INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL,
            UNIQUE(folder_id, rel_path)
        )
    """)
    if "mtime_ns" not in {row[1] for row in db.execute("PRAGMA table_info(sag_folder_files)")}:
        db.execute("ALTER TABLE sag_folder_files ADD COLUMN mtime_ns INTEGER")
    db.execute("CREATE INDEX IF NOT EXISTS idx_sag_folder_files_path ON sag_folder_files(abs_path)")


def _rows(db, query: str, params: tuple) -> list[dict]:
    cursor = db.execute(query, params)
    names = [col[0] for col in cursor.description]
    return [dict(zip(names, row)) for row in cursor]


def _validate_folder(path: Path) -> None:
    system_dirs = _WINDOWS_SYSTEM_DIRS if os.name == "nt" else _POSIX_SYSTEM_DIRS
    if (len(path.parts) < 2 or path.parts[1].casefold() in system_dirs
            or is_sensitive_fs_path(path, block_token_substr=True)):
        raise ValueError("禁止挂载文件系统根目录、系统目录或敏感凭据目录。")


def add_knowledge_folder(
    db, folder_path: str, *, label: str = "", recursive: bool = True, owner_code: str = "MOSS", db_lock=None,
) -> dict:
    raw = str(folder_path or "").strip()
    if not raw:
        raise ValueError("需要本机知识文件夹路径。")
    raw_path = Path(raw).expanduser().absolute()
    _validate_folder(raw_path)
    try:
        path = raw_path.resolve()
    except RuntimeError as exc:
        raise ValueError(f"无法解析知识文件夹路径：{raw_path}") from exc
    _validate_folder(path)
    if not path.is_dir():
        raise ValueError(f"找不到知识文件夹：{path}")
    owner = normalize_owner_code(owner_code)
    with (db_lock or nullcontext()), (nullcontext() if db.in_transaction else db):
        db.execute("""
            INSERT INTO sag_knowledge_folders(path, label, recursive, owner_code, created_at)
            VALUES (?, ?, ?, ?, ?) ON CONFLICT(owner_code, path) DO NOTHING
        """, (str(path), str(label or "").strip(), int(bool(recursive)), owner, _now_iso()))
        return _rows(db, "SELECT * FROM sag_knowledge_folders WHERE owner_code=? AND path=?", (owner, str(path)))[0]


def list_knowledge_folders(db, *, owner_code: str = "MOSS") -> list[dict]:
    return _rows(db, "SELECT * FROM sag_knowledge_folders WHERE owner_code=? ORDER BY id", (normalize_owner_code(owner_code),))


def _get_folder(db, folder_id: int, owner: str) -> dict:
    rows = _rows(db, "SELECT * FROM sag_knowledge_folders WHERE id=? AND owner_code=?", (int(folder_id), owner))
    if not rows:
        raise KeyError(f"未找到知识文件夹 #{folder_id}。")
    return rows[0]


@contextmanager
def _source_write(sag):
    with sag._lock:
        sag.db.execute("SAVEPOINT sag_source_write")
        try:
            yield
        except BaseException:
            sag.db.execute("ROLLBACK TO sag_source_write")
            raise
        finally:
            sag.db.execute("RELEASE sag_source_write")


def _file_mount_ids(db, path: str, owner: str) -> list[int]:
    return [row[0] for row in db.execute("""
        SELECT f.folder_id FROM sag_folder_files f JOIN sag_knowledge_folders d ON d.id=f.folder_id
        WHERE f.abs_path=? AND d.owner_code=?
    """, (path, owner))]


def _set_tracked_chunk_count(db, folder_ids: list[int], path: str, count: int) -> None:
    db.executemany("UPDATE sag_folder_files SET chunk_count=? WHERE folder_id=? AND abs_path=?",
                   ((count, folder_id, path) for folder_id in folder_ids))
    db.executemany("""
        UPDATE sag_knowledge_folders SET chunk_count=(
            SELECT COALESCE(SUM(chunk_count), 0) FROM sag_folder_files WHERE folder_id=sag_knowledge_folders.id
        ) WHERE id=?
    """, ((folder_id,) for folder_id in folder_ids))


def _replace_document_chunks(
    sag, chunks: list[dict], *, title: str, source: str, source_ref: str, owner_code: str, legacy_filename: str = "",
) -> list[dict]:
    events = []
    with _source_write(sag):
        mounts = _file_mount_ids(sag.db, source_ref, normalize_owner_code(owner_code)) if source in {"file", "doc"} else []
        if mounts:
            source = "doc"
        sag.purge_by_source_ref(source_ref, owner_code=owner_code)
        if legacy_filename:
            sag._purge_legacy_file_chunks(legacy_filename, owner_code=owner_code)
        for chunk in chunks:
            idx, heading, page = chunk["chunk_idx"], chunk["heading"], chunk["page"]
            pointer = f"page:{page}#chunk:{idx + 1}" if page is not None else f"chunk:{idx + 1}"
            context = f"第 {page} 页 · " if page is not None else ""
            chunk_title = f"{context}{title} #{idx + 1}"
            if heading and heading != title:
                chunk_title = f"{context}{heading} · {title} #{idx + 1}"
            events.append(sag.upsert_event(
                content=chunk["text"], title=chunk_title, source=source, source_ref=source_ref,
                pointer_ref=pointer, owner_code=owner_code, chunk_idx=idx,
            ))
        if mounts:
            _set_tracked_chunk_count(sag.db, mounts, source_ref, len(events))
    return events


def _tracked_files(db, folder_id: int) -> list[dict]:
    return _rows(db, "SELECT * FROM sag_folder_files WHERE folder_id=? ORDER BY rel_path", (folder_id,))


def remove_knowledge_folder(sag, folder_id: int, *, purge_events: bool = True, owner_code: str = "MOSS") -> dict:
    owner = normalize_owner_code(owner_code)
    db = sag.db
    with sag._folder_sync_lock, _source_write(sag):
        folder = _get_folder(db, folder_id, owner)
        tracked = _tracked_files(db, folder["id"])
        db.execute("DELETE FROM sag_folder_files WHERE folder_id=?", (folder["id"],))
        purged = 0
        if purge_events:
            for file in tracked:
                if not _file_mount_ids(db, file["abs_path"], owner):
                    purged += sag.purge_by_source_ref(file["abs_path"], owner_code=owner)
        db.execute("DELETE FROM sag_knowledge_folders WHERE id=?", (folder["id"],))
    return {"folder": folder, "removed_files": len(tracked), "purged_events": purged}


def _link_or_reparse(file_stat) -> bool:
    return stat.S_ISLNK(file_stat.st_mode) or bool(
        getattr(file_stat, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def _folder_documents(root: Path, recursive: bool, errors: list[dict]):
    def report_error(exc: OSError) -> None:
        errors.append({"path": str(exc.filename or root), "error": str(exc)})

    for directory, dirs, files in os.walk(root, onerror=report_error):
        base = Path(directory)
        allowed = []
        if recursive:
            for name in sorted(dirs, key=str.casefold):
                path = base / name
                if name.startswith(".") or name.casefold() in _SKIP_DIRS or is_sensitive_fs_path(path):
                    continue
                try:
                    if not _link_or_reparse(path.lstat()):
                        allowed.append(name)
                except OSError as exc:
                    report_error(exc)
        dirs[:] = allowed
        for name in sorted(files, key=str.casefold):
            path = base / name
            if not name.startswith(".") and path.suffix.lower() in SUPPORTED_DOC_EXTS and not is_sensitive_fs_path(path, block_token_substr=True):
                yield path


def _folder_root(folder: dict) -> Path:
    root = Path(folder["path"])
    current = root.lstat()
    if _link_or_reparse(current) or not stat.S_ISDIR(current.st_mode) or root.resolve() != root:
        raise OSError("知识文件夹不可用或已更换位置。")
    return root


def _usable_document(info) -> bool:
    return not _link_or_reparse(info) and stat.S_ISREG(info.st_mode) and info.st_size <= MAX_FILE_BYTES


def knowledge_folder_fingerprint(folder: dict) -> tuple[tuple[str, int, int], ...]:
    """Snapshot the stat metadata for documents that folder sync can import."""
    root = _folder_root(folder)
    errors: list[dict] = []
    entries = []
    for path in _folder_documents(root, bool(folder["recursive"]), errors):
        info = path.lstat()
        if _usable_document(info):
            entries.append((path.relative_to(root).as_posix(), info.st_mtime_ns, info.st_size))
    if errors:
        raise OSError(errors[0]["error"])
    return tuple(sorted(entries))


def indexed_folder_fingerprint(db, folder_id: int) -> tuple[tuple[str, int | None, int], ...]:
    return tuple(tuple(row) for row in db.execute("""
        SELECT rel_path, mtime_ns, size_bytes FROM sag_folder_files WHERE folder_id=? ORDER BY rel_path
    """, (folder_id,)))


def _file_snapshot(info) -> tuple[int, int, int, int]:
    return info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size


def _read_folder_document(path: Path, info) -> bytes:
    try:
        resolved = path.resolve(strict=True)
    except RuntimeError as exc:
        raise OSError("无法解析文件路径。") from exc
    if resolved != path:
        raise OSError("文件在同步过程中更换位置。")
    with path.open("rb") as stream:
        opened = os.fstat(stream.fileno())
        if _file_snapshot(opened) != _file_snapshot(info):
            raise OSError("文件在同步过程中发生变化。")
        raw = stream.read(MAX_FILE_BYTES + 1)
    latest = path.lstat()
    if (_link_or_reparse(latest) or _file_snapshot(latest) != _file_snapshot(info)
            or len(raw) != info.st_size):
        raise OSError("文件在同步过程中发生变化。")
    return raw


def _save_folder_file(db, folder_id: int, rel: str, path: Path, digest: str, info, chunk_count: int) -> None:
    db.execute("""
        INSERT INTO sag_folder_files(folder_id, rel_path, abs_path, sha256, mtime, mtime_ns, size_bytes, chunk_count, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(folder_id, rel_path) DO UPDATE SET abs_path=excluded.abs_path, sha256=excluded.sha256,
            mtime=excluded.mtime, mtime_ns=excluded.mtime_ns, size_bytes=excluded.size_bytes,
            chunk_count=excluded.chunk_count, updated_at=excluded.updated_at
    """, (folder_id, rel, str(path), digest, info.st_mtime, info.st_mtime_ns, info.st_size, chunk_count, _now_iso()))


def sync_knowledge_folder(
    sag, folder_id: int, *, max_files: int = 200, max_chunks_per_file: int = 40, owner_code: str = "MOSS",
) -> dict:
    """Hash at most max_files new or changed files, and track unchanged and deleted files."""
    owner = normalize_owner_code(owner_code)
    db = sag.db
    counts = dict.fromkeys(_SYNC_COUNTS, 0)
    errors: list[dict] = []
    with sag._folder_sync_lock:
        with sag._lock:
            folder = _get_folder(db, folder_id, owner)
            tracked = {f["rel_path"]: f for f in _tracked_files(db, folder["id"])}
        try:
            root = _folder_root(folder)
        except (OSError, RuntimeError) as exc:
            errors.append({"path": folder["path"], "error": str(exc)})
            return {"folder": folder, **counts, "errors": errors}
        remaining = max(0, int(max_files))
        seen = set()
        for path in _folder_documents(root, bool(folder["recursive"]), errors):
            rel = path.relative_to(root).as_posix()
            seen.add(rel)
            old = tracked.get(rel)
            try:
                info = path.lstat()
                if not _usable_document(info):
                    continue
                if old and old["size_bytes"] == info.st_size:
                    old_mtime_ns = old["mtime_ns"]
                    if old_mtime_ns == info.st_mtime_ns or (old_mtime_ns is None and old["mtime"] == info.st_mtime):
                        if old_mtime_ns is None:
                            with _source_write(sag):
                                _save_folder_file(db, folder["id"], rel, path, old["sha256"], info, old["chunk_count"])
                        counts["skipped_files"] += 1
                        continue
                if remaining <= 0:
                    counts["pending_files"] += 1
                    continue
                remaining -= 1
                raw = _read_folder_document(path, info)
                digest = hashlib.sha256(raw).hexdigest()
                if old and old["sha256"] == digest:
                    with _source_write(sag):
                        _save_folder_file(db, folder["id"], rel, path, digest, info, old["chunk_count"])
                    counts["skipped_files"] += 1
                    continue
                extracted = extract_document_bytes(path.name, raw, max_chars=120000)
                content = extracted["text"] if extracted["meta"].get("extracted", True) else ""
                chunks = chunk_document_text(content, title=path.name, max_chunks=max_chunks_per_file)
                with _source_write(sag):
                    events = _replace_document_chunks(sag, chunks, title=path.name, source="doc", source_ref=str(path), owner_code=owner)
                    _save_folder_file(db, folder["id"], rel, path, digest, info, len(events))
                counts["updated_files" if old else "added_files"] += 1
                counts["chunks_ingested"] += len(events)
            except (OSError, ValueError, sqlite3.Error, zipfile.BadZipFile, ParseError, csv.Error) as exc:
                errors.append({"path": str(path), "error": str(exc)})

        with _source_write(sag):
            for rel in tracked.keys() - seen:
                path = Path(tracked[rel]["abs_path"])
                try:
                    path.lstat()
                except (FileNotFoundError, NotADirectoryError):
                    sag.purge_by_source_ref(str(path), owner_code=owner)
                    db.execute("DELETE FROM sag_folder_files WHERE id=?", (tracked[rel]["id"],))
                    _set_tracked_chunk_count(db, _file_mount_ids(db, str(path), owner), str(path), 0)
                    counts["removed_files"] += 1
                except OSError as exc:
                    errors.append({"path": str(path), "error": str(exc)})
            totals = db.execute("SELECT COUNT(*), COALESCE(SUM(chunk_count), 0) FROM sag_folder_files WHERE folder_id=?", (folder["id"],)).fetchone()
            db.execute("UPDATE sag_knowledge_folders SET last_synced_at=?, file_count=?, chunk_count=? WHERE id=?", (_now_iso(), *totals, folder["id"]))
            folder = _get_folder(db, folder["id"], owner)
    return {"folder": folder, **counts, "errors": errors}


def sync_all_knowledge_folders(sag, *, owner_code: str = "MOSS") -> dict:
    with sag._lock:
        mounted = list_knowledge_folders(sag.db, owner_code=owner_code)
    results = []
    errors = []
    for folder in mounted:
        try:
            result = sync_knowledge_folder(sag, folder["id"], owner_code=owner_code)
        except KeyError as exc:
            errors.append({"path": folder["path"], "error": str(exc)})
            continue
        results.append(result)
        errors.extend(result["errors"])
    return {"folders": results, **{key: sum(r[key] for r in results) for key in _SYNC_COUNTS}, "errors": errors}


async def ingest_url_to_sag(sag, url: str, *, title: str = "", owner_code: str = "MOSS", fetch_fn=None) -> dict:
    normalized = str(url or "").strip()
    try:
        normalized = web_tools.normalize_public_url(normalized)
        if fetch_fn is not None:
            await web_tools.validate_public_url(normalized)
        result = (fetch_fn or web_tools.fetch_web_page)(normalized)
        article = await result if inspect.isawaitable(result) else result
        if not isinstance(article, dict):
            raise ValueError("网页正文抓取结果无效。")
        if article.get("ok") is False:
            raise ValueError(article.get("error") or "网页正文抓取失败。")
        clip_title = str(title or article.get("title") or normalized).strip()
        body = str(article.get("text") or article.get("body") or "")
        chunks = chunk_document_text(body, title=clip_title)
        if not chunks:
            raise ValueError("网页未提取到可入库的正文。")
        params = dict(title=clip_title, source="web", source_ref=normalized, owner_code=owner_code)
        try:
            events = await asyncio.to_thread(_replace_document_chunks, sag, chunks, **params)
        except sqlite3.ProgrammingError as exc:
            if not str(exc).startswith("SQLite objects created in a thread"):
                raise
            # Standalone callers can supply SQLite's default same-thread connection.
            events = _replace_document_chunks(sag, chunks, **params)
    except (OSError, ValueError) as exc:
        return {"ok": False, "url": normalized, "title": title, "chunks": 0, "event_ids": [], "error": str(exc)}
    return {"ok": True, "url": normalized, "title": clip_title, "chunks": len(events), "event_ids": [event["id"] for event in events]}


def _neural_available(sag) -> bool:
    if not sag._vec_ready:
        return False
    session, tokenizer = _get_bge_embedder()
    return session is not None and tokenizer is not None


def get_sag_sources_overview(sag, *, owner_code: str = "MOSS") -> dict:
    owner = normalize_owner_code(owner_code)
    neural_available = _neural_available(sag)
    db = sag.db
    with sag._lock:
        counts = dict(db.execute("SELECT source, COUNT(*) FROM sag_events WHERE owner_code=? GROUP BY source", (owner,)))
        entities = db.execute("""
            SELECT COUNT(DISTINCT e.entity_id) FROM sag_event_entities e JOIN sag_events s ON s.id=e.event_id
            WHERE s.owner_code=?
        """, (owner,)).fetchone()[0]
        indexed = db.execute("SELECT COUNT(*) FROM sag_vec_events WHERE owner_code=?", (owner,)).fetchone()[0] if sag._vec_ready else 0
        recent = _rows(db, """
            SELECT MAX(id) AS id, source, source_ref, title, updated_at FROM sag_events
            WHERE owner_code=? AND source IN ('doc', 'file', 'web')
            GROUP BY source, COALESCE(NULLIF(source_ref, ''), id) ORDER BY id DESC LIMIT 12
        """, (owner,))
        folders = list_knowledge_folders(db, owner_code=owner)
    return {"folders": folders, "total_events": sum(counts.values()), "total_entities": entities,
            "vec_indexed_count": indexed, "neural_available": neural_available, "neural_model": NEURAL_MODEL,
            "sources_breakdown": counts, "recent_docs": recent}


def reindex_neural_vectors(sag, *, owner_code: str = "MOSS", limit: int = 500) -> dict:
    available = _neural_available(sag)
    limit = max(0, int(limit))
    count = sag.backfill_neural_vectors(limit=limit, owner_code=owner_code, include_inactive=True) if available and limit else 0
    return {"ok": True, "skipped": not available, "reindexed": count, "neural_available": available, "neural_model": NEURAL_MODEL}
