"""Redacted, owner-scoped Markdown mirrors for Hermes and Agent Skills clients."""

from __future__ import annotations

from hashlib import sha256
from html import escape
import json
import os
from pathlib import Path, PureWindowsPath
import re
from tempfile import NamedTemporaryFile
from threading import RLock

import yaml

from cognitive_utils import redact_secrets


AGENTSKILLS_FORMAT_VERSION = "1.0"
MEMORY_FILES = ("SOUL.md", "USER.md", "MEMORY.md", "BELIEFS.md")
_FORMAT_KEY = "moss-format"
_MISSING_FIELDS_KEY = "moss-missing-fields"
_FIELD_PREFIX = "moss-field-"
_MIRROR_LOCK = RLock()


def _safe_component(value: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[\w-]{1,64}", value):
        raise ValueError("Invalid mirror path component")
    return value


def _checked(root: Path, path: Path) -> Path:
    if not path.is_relative_to(root) or path.resolve() != path:
        raise ValueError("Mirror paths must stay inside the configured directory")
    return path


def _owner_dir(data_dir: Path, owner_code: str) -> Path:
    root = Path(data_dir).resolve()
    owner = _safe_component(owner_code.casefold())
    if PureWindowsPath(owner).is_reserved() or redact_secrets(owner) != owner:
        raise ValueError("Invalid mirror owner")
    return _checked(root, root / "hermes_interop" / owner)


def _file_info(name: str, content: bytes, *, updated: bool = False) -> dict:
    return {"name": name, "sha256": sha256(content).hexdigest(), "bytes": len(content), "updated": updated}


def _write_if_changed(root: Path, path: Path, content: bytes) -> dict:
    _checked(root, path)
    result = _file_info(path.relative_to(root).as_posix(), content)
    try:
        if sha256(path.read_bytes()).hexdigest() == result["sha256"]:
            return result
    except FileNotFoundError:
        pass
    path.parent.mkdir(parents=True, exist_ok=True)
    _checked(root, path)
    tmp = None
    try:
        with NamedTemporaryFile(dir=path.parent, prefix=".mirror-", delete=False) as stream:
            tmp = Path(stream.name)
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, _checked(root, path))
    finally:
        if tmp is not None:
            tmp.unlink(missing_ok=True)
    result["updated"] = True
    return result


def _summary(root: Path, files: list[dict]) -> dict:
    return {"dir": redact_secrets(str(root)), "files": files, "updated_count": sum(f["updated"] for f in files)}


def sync_memory_markdown_mirror(data_dir: Path, bundle: dict[str, str], *, owner_code: str = "MOSS") -> dict:
    """Atomically refresh the four memory files whose redacted content changed."""
    if any(name not in bundle for name in MEMORY_FILES):
        raise ValueError("Memory bundle must contain all four Markdown documents")
    with _MIRROR_LOCK:
        root = _owner_dir(data_dir, owner_code)
        files = [
            _write_if_changed(root, root / name, redact_secrets(bundle[name]).encode("utf-8"))
            for name in MEMORY_FILES
        ]
    return _summary(root, files)


def _redact(value):
    remaining = 10_000

    def visit(item, depth):
        nonlocal remaining
        remaining -= 1
        if remaining < 0 or depth > 24:
            raise ValueError("Skill metadata is too complex")
        if isinstance(item, str):
            return redact_secrets(item)
        if isinstance(item, dict):
            return {
                redact_secrets(str(key)): (
                    "[REDACTED]" if redact_secrets(f"{key}=mossprobe") != f"{key}=mossprobe"
                    else visit(value, depth + 1)
                )
                for key, value in item.items()
            }
        if isinstance(item, (list, tuple)):
            return [visit(value, depth + 1) for value in item]
        if item is None or isinstance(item, (bool, int, float)):
            return item
        raise ValueError("Skill metadata must contain JSON-compatible values")

    return visit(value, 0)


def sync_heartbeat_markdown_mirror(data_dir: Path, rules: list[dict], *, owner_code: str = "MOSS") -> dict:
    """Export declarative rules as a redacted OpenClaw-style checklist."""
    lines = ["# HEARTBEAT", ""]
    for rule in _redact(rules):
        name = escape(" ".join(rule["name"].split()), quote=False)
        name = name.translate({ord(char): "\\" + char for char in "\\`[]*_"})
        quiet = "respect quiet hours" if rule["quiet_respect"] else "ignore quiet hours"
        description = (f"{name} ({rule['slug']}) · {rule['kind']} · {rule['schedule_expr']} · "
                       f"cooldown {rule['cooldown_minutes']}m · {quiet}")
        doc = ""
        if rule["payload"]:
            doc = json.dumps(rule["payload"], ensure_ascii=False, sort_keys=True).replace("`", "\\u0060")
        if rule["enabled"]:
            lines.append(f"- [ ] {description}")
            if doc:
                lines.append(f"  - Options: `{doc}`")
        else:
            inactive = description + (f" · Options: {doc}" if doc else "")
            inactive = inactive.replace("--", "&#45;&#45;")
            lines.append(f"<!-- Disabled: {inactive} -->")
    content = redact_secrets("\n".join(lines).rstrip() + "\n").encode("utf-8")
    with _MIRROR_LOCK:
        root = _owner_dir(data_dir, owner_code)
        return _summary(root, [_write_if_changed(root, root / "HEARTBEAT.md", content)])


def _skill_name(skill: dict) -> str:
    source = str(skill.get("slug") or skill.get("name") or "skill").casefold()
    name = re.sub(r"[^a-z0-9]+", "-", source).strip("-")
    if name != source or len(name) > 64 or PureWindowsPath(name).is_reserved():
        digest = sha256(source.encode("utf-8")).hexdigest()[:12]
        name = f"{name[:51].rstrip('-') or 'skill'}-{digest}"
    return name


def render_agentskills_markdown(skill: dict) -> str:
    """Put MOSS extensions in the standard string-valued metadata mapping."""
    if skill.get("slug"):
        _safe_component(skill["slug"])
    if not isinstance(skill.get("prompt", ""), str):
        raise ValueError("Skill instructions must be Markdown text")
    clean = _redact(skill)
    name = _skill_name(clean)
    description = str(clean.get("description") or clean.get("name") or name).strip()[:1024] or name
    frontmatter = {"name": name, "description": description}
    metadata = {_FORMAT_KEY: AGENTSKILLS_FORMAT_VERSION}
    missing = [field for field in ("name", "description", "prompt") if field not in clean]
    if missing:
        metadata[_MISSING_FIELDS_KEY] = json.dumps(missing)
    for field, limit in (("license", None), ("compatibility", 500), ("allowed-tools", None)):
        value = clean.get(field)
        if isinstance(value, str) and value and (limit is None or len(value) <= limit):
            frontmatter[field] = value
    for field, value in clean.items():
        if field != "prompt" and (field not in frontmatter or value != frontmatter[field]):
            metadata[_FIELD_PREFIX + field] = json.dumps(value, ensure_ascii=False)
    frontmatter["metadata"] = metadata
    header = yaml.safe_dump(frontmatter, allow_unicode=True, sort_keys=False)
    return f"---\n{header}---\n{clean.get('prompt', '')}"


def _skill_document(text: str) -> tuple[dict, str]:
    lines = text.removeprefix("\ufeff").splitlines(keepends=True)
    if lines and lines[0].strip() == "---":
        for index, line in enumerate(lines[1:], 1):
            if line.rstrip("\r\n ") != "---":
                continue
            try:
                metadata = yaml.safe_load("".join(lines[1:index]))
            except yaml.YAMLError as exc:
                raise ValueError("Invalid SKILL.md frontmatter") from exc
            if isinstance(metadata, dict) and all(
                isinstance(metadata.get(field), str) and metadata[field].strip() for field in ("name", "description")
            ):
                return metadata, "".join(lines[index + 1:])
            break
    raise ValueError("SKILL.md requires YAML frontmatter with a name and description")


def parse_agentskills_markdown(md_text: str) -> dict:
    frontmatter, prompt = _skill_document(md_text)
    metadata = frontmatter.get("metadata")
    frontmatter["prompt"] = prompt
    if isinstance(metadata, dict) and metadata.get(_FORMAT_KEY) == AGENTSKILLS_FORMAT_VERSION:
        frontmatter.pop("metadata")
        frontmatter.update({
            key.removeprefix(_FIELD_PREFIX): json.loads(value)
            for key, value in metadata.items() if isinstance(key, str) and key.startswith(_FIELD_PREFIX)
        })
        for field in json.loads(metadata.get(_MISSING_FIELDS_KEY, "[]")):
            frontmatter.pop(field, None)
    return _redact(frontmatter)


def _inside(root: Path, path: Path) -> bool:
    try:
        _checked(root, path)
    except (ValueError, OSError, RuntimeError):
        return False
    return True


def _skill_files(root: Path):
    for directory, subdirs, files in os.walk(root):
        current = Path(directory)
        if "SKILL.md" in files:
            subdirs.clear()
            path = current / "SKILL.md"
            if _inside(root, path):
                yield path
            continue
        subdirs[:] = sorted(name for name in subdirs if not name.startswith(".") and _inside(root, current / name))


def _is_mirrored_skill(path: Path) -> bool:
    try:
        header, _ = _skill_document(path.read_bytes().decode("utf-8"))
    except (ValueError, OSError):
        return False
    metadata = header.get("metadata")
    return isinstance(metadata, dict) and metadata.get(_FORMAT_KEY) == AGENTSKILLS_FORMAT_VERSION


def sync_skills_mirror(data_dir: Path, skills: list[dict], *, owner_code: str = "MOSS") -> dict:
    """Sync MOSS skills and remove only stale SKILL.md files generated by this mirror."""
    documents = {}
    for skill in skills:
        text = render_agentskills_markdown(skill)
        document, _ = _skill_document(text)
        name = document["name"]
        if name in documents:
            raise ValueError("Duplicate Agent Skills mirror name")
        documents[name] = text.encode("utf-8")

    with _MIRROR_LOCK:
        owner_dir = _owner_dir(data_dir, owner_code)
        root = _checked(owner_dir, owner_dir / "skills")
        paths = {_checked(root, root / name / "SKILL.md"): data for name, data in documents.items()}
        if any(path.exists() and not _is_mirrored_skill(path) for path in paths):
            raise ValueError("An external SKILL.md already uses a mirror skill name")
        files = [_write_if_changed(root, path, data) for path, data in paths.items()]
        removed = 0
        for path in sorted(root.glob("*/SKILL.md")):
            if path.parent.name in documents or not _inside(root, path):
                continue
            if _is_mirrored_skill(path):
                _checked(root, path).unlink(missing_ok=True)
                removed += 1
    return {**_summary(root, files), "skill_count": len(files), "removed_count": removed}


def discover_external_agentskills(skills_dir: Path) -> list[dict]:
    """Read skill manifests without executing instructions or following directory links."""
    skills = []
    for path in _skill_files(Path(skills_dir).resolve()):
        try:
            skill = parse_agentskills_markdown(path.read_bytes().decode("utf-8"))
        except (ValueError, OSError, TypeError, RecursionError):
            continue
        skills.append({"slug": redact_secrets(path.parent.name), **skill})
    return skills


def memory_mirror_status(data_dir: Path, *, owner_code: str = "MOSS") -> dict:
    """Return redacted metadata from disk without creating files or exposing their text."""
    with _MIRROR_LOCK:
        root = _owner_dir(data_dir, owner_code)
        files = []
        lengths = {}
        for name in MEMORY_FILES:
            path = _checked(root, root / name)
            try:
                clean = redact_secrets(path.read_bytes().decode("utf-8"))
            except FileNotFoundError:
                continue
            files.append(_file_info(name, clean.encode("utf-8")))
            lengths[name] = len(clean)
        skills_dir = _checked(root, root / "skills")
        return {
            **_summary(root, files), "skill_count": len(discover_external_agentskills(skills_dir)),
            "agentskills_format_version": AGENTSKILLS_FORMAT_VERSION, "redacted_preview_lengths": lengths,
        }
