"""Poll mounted knowledge folders without reading unchanged document contents."""

from __future__ import annotations

import logging
import sqlite3
from threading import Event, Lock, Thread, TIMEOUT_MAX

from cognitive_utils import normalize_owner_code
from sag_embedding import _now_iso
import sag_sources


_LOG = logging.getLogger(__name__)
_CHANGES = ("added_files", "updated_files", "removed_files")


class KnowledgeFolderWatcher:
    """Track mounted folders for one owner. Background scans use SAG's shared SQLite connection."""

    def __init__(self, sag, *, interval_s: float = 60.0, owner_code: str = "MOSS"):
        self._sag = sag
        self._interval_s = float(interval_s)
        if not 0 < self._interval_s <= TIMEOUT_MAX:
            raise ValueError("Knowledge folder poll interval must be positive and finite.")
        self._owner = normalize_owner_code(owner_code)
        self._scan_lock = Lock()
        self._state_lock = Lock()
        self._stop = Event()
        self._thread: Thread | None = None
        self._fingerprints: dict[int, tuple[tuple[str, int, int], ...]] = {}
        self._last_scan_at: str | None = None
        self._synced_folders = 0
        self._total_changes = 0

    def scan_once(self) -> dict:
        """Synchronize changed folders and return the counts for this scan."""
        counts = dict.fromkeys(sag_sources._SYNC_COUNTS, 0)
        errors = []
        synced = 0
        with self._scan_lock:
            with self._sag._lock:
                folders = sag_sources.list_knowledge_folders(self._sag.db, owner_code=self._owner)
            mounted_ids = {folder["id"] for folder in folders}
            for removed_id in self._fingerprints.keys() - mounted_ids:
                self._fingerprints.pop(removed_id)
            for folder in folders:
                folder_id = folder["id"]
                try:
                    fingerprint = sag_sources.knowledge_folder_fingerprint(folder)
                    previous = self._fingerprints.get(folder_id)
                    if previous is None:
                        with self._sag._lock:
                            previous = sag_sources.indexed_folder_fingerprint(self._sag.db, folder_id)
                    if fingerprint == previous:
                        self._fingerprints[folder_id] = fingerprint
                        continue
                    result = sag_sources.sync_knowledge_folder(self._sag, folder_id, owner_code=self._owner)
                except (OSError, RuntimeError, KeyError, sqlite3.Error) as exc:
                    self._fingerprints.pop(folder_id, None)
                    errors.append({"path": folder["path"], "error": str(exc)})
                    continue
                for name in counts:
                    counts[name] += result[name]
                errors.extend(result["errors"])
                if not result["errors"]:
                    synced += 1
                if result["errors"] or result["pending_files"]:
                    self._fingerprints.pop(folder_id, None)
                else:
                    self._fingerprints[folder_id] = fingerprint
            with self._state_lock:
                self._last_scan_at = _now_iso()
                self._synced_folders += synced
                self._total_changes += sum(counts[name] for name in _CHANGES)
        return {"ok": not errors, "scanned_folders": len(folders), "synced_folders": synced, **counts, "errors": errors}

    def status(self) -> dict:
        """Return live state and cumulative counts since the watcher was created."""
        with self._state_lock:
            return {
                "running": self._thread is not None and self._thread.is_alive(),
                "interval_s": self._interval_s,
                "last_scan_at": self._last_scan_at,
                "synced_folders": self._synced_folders,
                "total_changes": self._total_changes,
            }

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                self.scan_once()
            except Exception:
                _LOG.exception("Knowledge folder scan failed")
            self._stop.wait(self._interval_s)

    def start(self) -> None:
        with self._state_lock:
            if self._thread is None or not self._thread.is_alive():
                self._stop.clear()
                self._thread = Thread(target=self._run, name="sag-folder-watcher", daemon=True)
                self._thread.start()

    def stop(self) -> None:
        with self._state_lock:
            self._stop.set()
            thread = self._thread
        if thread is not None:
            thread.join()
