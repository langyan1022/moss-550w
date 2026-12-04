"""Keep recent run artifacts and report the storage reclaimed by pruning."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import stat

from cognitive_utils import redact_secrets


def _is_reparse_point(metadata: os.stat_result) -> bool:
    return bool(getattr(metadata, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def _is_directory(metadata: os.stat_result) -> bool:
    return stat.S_ISDIR(metadata.st_mode) and not _is_reparse_point(metadata)


def _run_entries(root: Path) -> list[tuple[Path, os.stat_result]]:
    entries = []
    try:
        if not _is_directory(root.lstat()):
            return entries
    except FileNotFoundError:
        return entries

    for path in root.iterdir():
        try:
            metadata = path.lstat()
        except OSError:
            continue
        if _is_directory(metadata):
            entries.append((path, metadata))
    return sorted(entries, key=lambda entry: (-entry[1].st_mtime_ns, entry[0].name))


def _dir_size_bytes(root: Path) -> int:
    total = 0
    pending = [root]
    while pending:
        directory = pending.pop()
        try:
            if not _is_directory(directory.lstat()):
                continue
            with os.scandir(directory) as entries:
                for entry in entries:
                    try:
                        metadata = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if _is_directory(metadata):
                        pending.append(Path(entry.path))
                    elif stat.S_ISREG(metadata.st_mode) and not _is_reparse_point(metadata):
                        total += metadata.st_size
        except OSError:
            continue
    return total


def _remove_run(path: Path, original: os.stat_result, size: int) -> tuple[bool, int]:
    try:
        current = path.lstat()
        if _is_directory(current) and os.path.samestat(original, current):
            shutil.rmtree(path, ignore_errors=True)
        path.lstat()
    except FileNotFoundError:
        return True, 0
    except OSError:
        return False, size
    return False, _dir_size_bytes(path)


def prune_runs_dir(
    runs_dir: str | Path,
    *,
    keep: int = 24,
    dry_run: bool = False,
    protected_prefixes: tuple[str, ...] = (),
) -> dict:
    """Prune stale runs, or report the projected changes for a dry run."""
    if keep < 0:
        raise ValueError("keep must be non-negative")

    kept = freed_bytes = remaining_bytes = 0
    deleted_names = []
    slots = keep
    for path, metadata in _run_entries(Path(runs_dir)):
        size = _dir_size_bytes(path)
        protected = path.name.startswith(protected_prefixes)
        if protected or slots:
            if not protected:
                slots -= 1
            kept += 1
            remaining_bytes += size
            continue

        deleted, remaining = (True, 0) if dry_run else _remove_run(path, metadata, size)
        if deleted:
            deleted_names.append(redact_secrets(path.name))
        else:
            kept += 1
        remaining_bytes += remaining
        freed_bytes += max(0, size - remaining)

    return {
        "ok": True,
        "runs_dir": redact_secrets(str(runs_dir)),
        "keep": keep,
        "dry_run": dry_run,
        "kept": kept,
        "deleted": len(deleted_names),
        "deleted_names": deleted_names,
        "freed_bytes": freed_bytes,
        "remaining_bytes": remaining_bytes,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dir", type=Path, default=Path(__file__).resolve().parent / "runs")
    parser.add_argument("--keep", type=int, default=24)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    if args.keep < 0:
        parser.error("--keep must be non-negative")
    print(json.dumps(prune_runs_dir(args.dir, keep=args.keep, dry_run=args.dry_run), indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
