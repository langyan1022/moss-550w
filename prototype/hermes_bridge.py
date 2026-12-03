"""Owner-scoped configuration and proposals for an OpenAI-compatible Hermes sidecar."""

from __future__ import annotations

import asyncio
from contextlib import closing, contextmanager, nullcontext
from datetime import datetime, timezone
from ipaddress import ip_address
import json
import math
from pathlib import Path
import re
import socket
import sqlite3
from threading import RLock
from time import perf_counter
from urllib.parse import urlsplit

import aiohttp
import yaml
from yarl import URL

from cognitive_utils import TOOL_DISPLAY_NAMES, normalize_owner_code, redact_secrets
from hermes_interop import parse_agentskills_markdown, render_agentskills_markdown, sync_skills_mirror
from online_music_security import is_truly_public_ip, make_pinned_connector
from secret_store import protect_secret, unprotect_secret


DEFAULT_CONFIG = {
    "enabled": False,
    "base_url": "http://127.0.0.1:8642",
    "model": "hermes-agent",
    "api_key_enc": "",
    "timeout_s": 90.0,
    "write_approval_required": True,
    "auto_ingest_sag": True,
}
_BOOLEAN_FIELDS = ("enabled", "write_approval_required", "auto_ingest_sag")
_CONFIG_COLUMNS = ", ".join(DEFAULT_CONFIG)
_PROPOSAL_FIELDS = ("id", "owner_code", "name", "description", "markdown", "status",
                    "created_at", "reviewed_at", "custom_skill_id")
_PROPOSAL_COLUMNS = ", ".join(_PROPOSAL_FIELDS)
_SECRET_SCOPE = "MOSS-550W\0hermes-bridge"
_LOOPBACK = {"127.0.0.1", "::1", "localhost"}
_LOCK = RLock()
_MAX_RESPONSE_BYTES = 256 * 1024
_MAX_SKILL_CHARS = 24 * 1024
_MAX_FRONTMATTER_CHARS = 8192
_MAX_YAML_TOKENS = 1024
_MAX_PROPOSALS = 16
_FENCE = re.compile(r"^[ \t]{0,3}(`{3,})([^`\r\n]*)\r?$", re.MULTILINE)
_AGENT_SKILL_NAME = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")


def init_schema(db, *, db_lock=None) -> None:
    with db_lock or _LOCK:
        db.execute("""
            CREATE TABLE IF NOT EXISTS hermes_bridge_config (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                enabled INTEGER NOT NULL,
                base_url TEXT NOT NULL,
                model TEXT NOT NULL,
                api_key_enc TEXT NOT NULL,
                timeout_s REAL NOT NULL,
                write_approval_required INTEGER NOT NULL,
                auto_ingest_sag INTEGER NOT NULL
            )
        """)
        db.execute("""
            CREATE TABLE IF NOT EXISTS hermes_skill_proposals (
                id INTEGER PRIMARY KEY,
                owner_code TEXT NOT NULL,
                name TEXT NOT NULL,
                description TEXT NOT NULL,
                markdown TEXT NOT NULL,
                status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
                created_at TEXT NOT NULL,
                reviewed_at TEXT,
                custom_skill_id INTEGER
            )
        """)
        db.execute("""
            CREATE INDEX IF NOT EXISTS hermes_proposals_owner_status
            ON hermes_skill_proposals(owner_code, status, id)
        """)


@contextmanager
def _transaction(db):
    """Serialize read/modify/write across independent connections to session.sqlite3."""
    if not db.in_transaction:
        with db:
            db.execute("BEGIN IMMEDIATE")
            yield
        return
    db.execute("SAVEPOINT hermes_bridge_write")
    try:
        yield
    except BaseException:
        db.execute("ROLLBACK TO hermes_bridge_write")
        raise
    finally:
        db.execute("RELEASE hermes_bridge_write")


def _read_config(db) -> dict:
    row = db.execute(f"SELECT {_CONFIG_COLUMNS} FROM hermes_bridge_config WHERE id=1").fetchone()
    config = dict(zip(DEFAULT_CONFIG, row)) if row else DEFAULT_CONFIG.copy()
    for field in _BOOLEAN_FIELDS:
        config[field] = bool(config[field])
    return config


def get_config(db, *, db_lock=None) -> dict:
    """Return internal config with ciphertext only."""
    lock = db_lock or _LOCK
    with lock:
        init_schema(db, db_lock=lock)
        return _read_config(db)


def _api_key(config) -> str:
    return unprotect_secret(config.get("api_key_enc", ""), entropy=_SECRET_SCOPE)


def _redact(text, key: str) -> str:
    value = str(text or "")
    if key:
        value = value.replace(key, "[REDACTED]")
    return redact_secrets(value)


def public_config(config) -> dict:
    key = _api_key(config)
    public = {field: config.get(field, default) for field, default in DEFAULT_CONFIG.items()
              if field != "api_key_enc"}
    public["base_url"] = _redact(public["base_url"], key)
    public["model"] = _redact(public["model"], key)
    return {**public, "has_api_key": bool(config.get("api_key_enc"))}


def _normalize_url(value) -> str:
    if not isinstance(value, str):
        raise ValueError("Hermes base_url must be a URL string.")
    raw = value.strip()
    if not raw or len(raw) > 2048 or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        raise ValueError("Hermes base_url is invalid.")
    try:
        parts = urlsplit(raw)
        port = parts.port
        url = URL(raw)
        host = url.raw_host
    except (ValueError, UnicodeError):
        raise ValueError("Hermes base_url is invalid.") from None
    if (not host or "\\" in raw or "%" in host or parts.username is not None
            or parts.password is not None or "?" in raw or "#" in raw or port == 0):
        raise ValueError("Hermes base_url cannot include credentials, a query, or a fragment.")
    if url.scheme == "http" and host in _LOOPBACK and port is not None:
        return f"http://{url.raw_authority}{url.raw_path}".rstrip("/")
    if url.scheme == "https" and host not in _LOOPBACK:
        return str(url).rstrip("/")
    raise ValueError("Hermes requires a loopback HTTP URL with a port or a public HTTPS URL.")


async def _resolve_address(base_url: str) -> tuple[str, str]:
    url = URL(base_url)
    host = url.raw_host
    if url.scheme == "http":
        return host, host
    try:
        addresses = [ip_address(host)]
    except ValueError:
        loop = asyncio.get_running_loop()
        infos = await loop.getaddrinfo(host, url.port, type=socket.SOCK_STREAM, proto=socket.IPPROTO_TCP)
        addresses = [ip_address(info[4][0]) for info in infos]
    if not addresses:
        raise OSError("Hermes hostname has no IP addresses.")
    if not all(is_truly_public_ip(address) for address in addresses):
        raise ValueError("Hermes HTTPS must resolve only to public IP addresses.")
    return host, str(addresses[0])


class _LocalhostResolver(aiohttp.abc.AbstractResolver):
    """Resolve the permitted localhost spelling without reaching DNS."""

    async def resolve(self, host: str, port: int = 0, family: int = socket.AF_UNSPEC):
        if host != "localhost":
            raise OSError("Hermes tried to resolve an unexpected host.")
        return [
            {"hostname": host, "host": ip, "port": port, "family": family,
             "proto": socket.IPPROTO_TCP, "flags": socket.AI_NUMERICHOST}
            for ip, family in (("127.0.0.1", socket.AF_INET), ("::1", socket.AF_INET6))
        ]

    async def close(self) -> None:
        pass


def _session(host: str, ip: str, key: str, timeout: float) -> aiohttp.ClientSession:
    connector = (aiohttp.TCPConnector(resolver=_LocalhostResolver()) if host == "localhost"
                 else make_pinned_connector(host, ip))
    headers = {"Authorization": f"Bearer {key}"} if key else {}
    return aiohttp.ClientSession(
        connector=connector, headers=headers, timeout=aiohttp.ClientTimeout(total=timeout),
        trust_env=False, cookie_jar=aiohttp.DummyCookieJar(),
    )


def _timeout(value) -> float:
    if isinstance(value, bool):
        raise ValueError("Hermes timeout_s must be a finite number.")
    try:
        seconds = float(value)
    except (TypeError, ValueError, OverflowError):
        raise ValueError("Hermes timeout_s must be a finite number.") from None
    if not math.isfinite(seconds):
        raise ValueError("Hermes timeout_s must be a finite number.")
    return max(5.0, min(300.0, seconds))


async def save_config(db, patch, *, db_lock=None) -> dict:
    if not isinstance(patch, dict):
        raise ValueError("Hermes configuration must be an object.")
    updates = {}
    for field in (*_BOOLEAN_FIELDS, "clear_api_key"):
        if field in patch and not isinstance(patch[field], bool):
            raise ValueError(f"Hermes {field} must be a boolean.")
        if field in patch and field != "clear_api_key":
            updates[field] = patch[field]
    if "timeout_s" in patch:
        updates["timeout_s"] = _timeout(patch["timeout_s"])
    if "model" in patch:
        model = patch["model"]
        if not isinstance(model, str) or not (0 < len(model.strip()) <= 200):
            raise ValueError("Hermes model must be a nonempty string of at most 200 characters.")
        updates["model"] = model.strip()
    if "base_url" in patch:
        url = _normalize_url(patch["base_url"])
        try:
            async with asyncio.timeout(3):
                await _resolve_address(url)
        except TimeoutError:
            raise ValueError("Hermes URL resolution timed out.") from None
        except OSError:
            raise ValueError("Hermes hostname could not be resolved.") from None
        updates["base_url"] = url
    if "api_key" in patch:
        key = patch["api_key"]
        if not isinstance(key, str) or len(key) > 4096 or any(not 32 <= ord(ch) < 127 for ch in key):
            raise ValueError("Hermes api_key must contain only printable ASCII characters.")
        updates["api_key_enc"] = protect_secret(key, entropy=_SECRET_SCOPE, description="MOSS Hermes")
    if patch.get("clear_api_key"):
        updates["api_key_enc"] = ""

    lock = db_lock or _LOCK
    with lock:
        init_schema(db, db_lock=lock)
        with _transaction(db):
            previous = _read_config(db)
            if "base_url" in updates and "api_key_enc" not in updates:
                if URL(updates["base_url"]).origin() != URL(previous["base_url"]).origin():
                    updates["api_key_enc"] = ""
            config = {**previous, **updates}
            keys = {_api_key(previous), _api_key(config)} - {""}
            if any(key in config[field] for key in keys for field in ("base_url", "model")):
                raise ValueError("Keep Hermes credentials in the api_key field.")
            placeholders = ", ".join("?" for _ in DEFAULT_CONFIG)
            db.execute(
                f"INSERT OR REPLACE INTO hermes_bridge_config(id, {_CONFIG_COLUMNS}) VALUES (1, {placeholders})",
                tuple(config[field] for field in DEFAULT_CONFIG),
            )
    return public_config(config)


async def _response_json(response) -> dict:
    try:
        await response.content.readexactly(_MAX_RESPONSE_BYTES + 1)
    except asyncio.IncompleteReadError as exc:
        data = exc.partial
    else:
        raise ValueError("Hermes response exceeded the size limit.")
    value = json.loads(data)
    if not isinstance(value, dict):
        raise ValueError("Hermes must return a JSON object.")
    return value


async def probe_hermes_health(config) -> dict:
    """Cover DNS and both health endpoints with one three-second deadline."""
    start = perf_counter()
    key = _api_key(config)
    view = {
        "configured": bool(config.get("base_url") and config.get("model")),
        "enabled": bool(config.get("enabled")),
        "reachable": False,
        "base_url": _redact(config.get("base_url"), key),
        "models": [],
        "latency_ms": 0,
        "error": None,
    }
    try:
        if not view["configured"]:
            view["error"] = "Hermes is not configured."
            return view
        if config.get("api_key_enc") and not key:
            view["error"] = "The saved Hermes API key could not be decrypted."
            return view
        base = _normalize_url(config["base_url"])
        async with asyncio.timeout(3):
            host, ip = await _resolve_address(base)
            async with _session(host, ip, key, 3) as session:
                async with session.get(f"{base}/v1/models", allow_redirects=False) as response:
                    if 200 <= response.status < 300:
                        try:
                            entries = (await _response_json(response)).get("data")
                            if isinstance(entries, list):
                                view["models"] = [
                                    _redact(entry["id"], key) for entry in entries
                                    if isinstance(entry, dict) and isinstance(entry.get("id"), str)
                                ]
                                view["reachable"] = True
                                return view
                        except (ValueError, UnicodeError, RecursionError):
                            pass
                async with session.get(f"{base}/health", allow_redirects=False) as response:
                    view["reachable"] = 200 <= response.status < 300
                    if not view["reachable"]:
                        view["error"] = f"Hermes health returned HTTP {response.status}."
    except TimeoutError:
        view["error"] = "Hermes health probe timed out."
    except (aiohttp.ClientError, OSError):
        view["error"] = "Hermes could not be reached."
    except ValueError:
        view["error"] = "Hermes has an invalid or nonpublic address."
    finally:
        view["latency_ms"] = round((perf_counter() - start) * 1000, 1)
    return view


def _completion_text(payload) -> str:
    try:
        text = payload["choices"][0]["message"]["content"]
    except (KeyError, TypeError, IndexError):
        text = None
    if not isinstance(text, str) or not text.strip():
        raise ValueError("Hermes did not return assistant text.")
    return text


def _error(status: str, error: str) -> dict:
    return {"ok": False, "status": status, "error": error}


def _clean_skill(value, key: str):
    if isinstance(value, str):
        return _redact(value, key)
    if isinstance(value, dict):
        return {_redact(field, key): _clean_skill(item, key) for field, item in value.items()}
    if isinstance(value, list):
        return [_clean_skill(item, key) for item in value]
    return value


def _validate_skill_yaml(markdown: str) -> None:
    lines = markdown.removeprefix("\ufeff").splitlines()
    if not lines or lines[0].strip() != "---":
        raise ValueError("A Hermes skill must start with YAML frontmatter.")
    end = next((index for index, line in enumerate(lines[1:], 1) if line.rstrip(" ") == "---"), 0)
    if not end:
        raise ValueError("Hermes skill frontmatter is missing its closing delimiter.")
    header = "\n".join(lines[1:end])
    if len(header) > _MAX_FRONTMATTER_CHARS:
        raise ValueError("Hermes skill frontmatter is too large.")
    try:
        for index, token in enumerate(yaml.scan(header)):
            # Merges through repeated aliases can expand before the interop parser validates metadata.
            if index >= _MAX_YAML_TOKENS or isinstance(token, yaml.tokens.AliasToken):
                raise ValueError("Hermes skill frontmatter uses aliases or is too complex.")
    except yaml.YAMLError:
        raise ValueError("Invalid Hermes skill frontmatter.") from None


def _parse_skill(markdown: str, key: str = "") -> dict:
    _validate_skill_yaml(markdown)
    skill = _clean_skill(parse_agentskills_markdown(markdown), key)
    name = skill.get("name")
    prompt = skill.get("prompt")
    description = skill.get("description")
    if (not isinstance(name, str) or len(name) > 64 or not _AGENT_SKILL_NAME.fullmatch(name)
            or not isinstance(prompt, str) or not prompt.strip()
            or not isinstance(description, str) or not description.strip() or len(description) > 1024):
        raise ValueError("Invalid Agent Skills name, description, or instructions.")
    return skill


def _extract_proposals(text: str, key: str) -> tuple[str, list[tuple[str, dict]]]:
    opening = None
    candidates = {}
    summary = []
    last_end = 0
    inspected = 0
    for fence in _FENCE.finditer(text):
        ticks, label = fence.groups()
        if opening is None:
            opening = fence
            continue
        if label.strip() or len(ticks) < len(opening[1]):
            continue
        if opening[2].strip().casefold() in {"skill", "markdown"}:
            markdown = text[opening.end():fence.start()].strip()
            if markdown.startswith("---"):
                summary.append(text[last_end:opening.start()])
                last_end = fence.end()
                if inspected < _MAX_PROPOSALS and len(markdown) <= _MAX_SKILL_CHARS:
                    inspected += 1
                    try:
                        skill = _parse_skill(markdown, key)
                        # Canonical Markdown preserves redaction of decoded YAML values.
                        canonical = render_agentskills_markdown(skill)
                        _validate_skill_yaml(canonical)
                        candidates.setdefault(canonical, skill)
                    except (ValueError, TypeError, RecursionError):
                        pass
        opening = None
    return "".join([*summary, text[last_end:]]).strip(), list(candidates.items())


def _proposal(row) -> dict:
    return dict(zip(_PROPOSAL_FIELDS, row))


def _find_proposal(db, proposal_id, owner: str) -> dict:
    row = db.execute(
        f"SELECT {_PROPOSAL_COLUMNS} FROM hermes_skill_proposals WHERE id=? AND owner_code=?",
        (proposal_id, owner),
    ).fetchone()
    if row is None:
        raise KeyError("Hermes skill proposal not found.")
    return _proposal(row)


def list_skill_proposals(db, owner_code="MOSS", *, db_lock=None, status=None) -> list[dict]:
    owner = normalize_owner_code(owner_code)
    lock = db_lock or _LOCK
    with lock:
        init_schema(db, db_lock=lock)
        if status is None:
            rows = db.execute(
                f"SELECT {_PROPOSAL_COLUMNS} FROM hermes_skill_proposals WHERE owner_code=? ORDER BY id DESC",
                (owner,),
            ).fetchall()
        else:
            rows = db.execute(
                f"SELECT {_PROPOSAL_COLUMNS} FROM hermes_skill_proposals WHERE owner_code=? AND status=? ORDER BY id DESC",
                (owner, status),
            ).fetchall()
    return [_proposal(row) for row in rows]


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _store_proposals(db, proposals, owner: str, *, db_lock) -> list[dict]:
    lock = db_lock or _LOCK
    with lock:
        init_schema(db, db_lock=lock)
        with _transaction(db):
            result = []
            for markdown, skill in proposals:
                cursor = db.execute(
                    """INSERT INTO hermes_skill_proposals(owner_code, name, description, markdown, status, created_at)
                       VALUES (?, ?, ?, ?, 'pending', ?)""",
                    (owner, skill["name"], skill["description"], markdown, _now()),
                )
                result.append(_find_proposal(db, cursor.lastrowid, owner))
    return result


def _activate_skill(db, proposal: dict) -> int:
    skill = _parse_skill(proposal["markdown"])
    names = skill.get("required_tools")
    if not isinstance(names, list):
        allowed_tools = skill.get("allowed-tools")
        names = allowed_tools.split() if isinstance(allowed_tools, str) else []
    tools = list(dict.fromkeys(name for name in names if isinstance(name, str) and name in TOOL_DISPLAY_NAMES))
    steps = skill.get("steps")
    if not isinstance(steps, list):
        steps = []
    if db.execute("SELECT id FROM custom_skills WHERE slug=?", (skill["name"],)).fetchone():
        raise ValueError("An existing MOSS skill already uses this name.")
    cursor = db.execute(
        """INSERT INTO custom_skills(slug, name, description, prompt, category, created_at,
                                     required_tools_json, steps_json)
           VALUES (?, ?, ?, ?, 'custom', ?, ?, ?)""",
        (skill["name"], skill["name"], skill["description"], skill["prompt"], _now(),
         json.dumps(tools, ensure_ascii=False), json.dumps(steps[:12], ensure_ascii=False)),
    )
    return cursor.lastrowid


def approve_skill_proposal(db, proposal_id, background_jobs, data_dir, owner_code="MOSS", *, db_lock=None) -> dict:
    """Activate a pending skill once, then sync the owner's Markdown mirror."""
    owner = normalize_owner_code(owner_code)
    lock = db_lock or getattr(background_jobs, "_db_lock", _LOCK)
    with lock:
        init_schema(db, db_lock=lock)
        with _transaction(db):
            proposal = _find_proposal(db, proposal_id, owner)
            if proposal["status"] == "rejected":
                raise ValueError("A rejected Hermes proposal cannot be approved.")
            if proposal["status"] == "pending":
                skill_id = _activate_skill(db, proposal)
                db.execute(
                    "UPDATE hermes_skill_proposals SET status='approved', reviewed_at=?, custom_skill_id=? WHERE id=?",
                    (_now(), skill_id, proposal_id),
                )
                proposal = _find_proposal(db, proposal_id, owner)
        skills = background_jobs.list_skills()
        if not any(skill["id"] == proposal["custom_skill_id"] for skill in skills):
            raise ValueError("The approved Hermes skill has been deleted.")
        try:
            mirror = sync_skills_mirror(Path(data_dir), skills, owner_code=owner)
        except (OSError, ValueError, TypeError, RuntimeError):
            return {
                "ok": True, "status": "approved", "proposal": proposal, "mirror": None,
                "mirror_error": "The skill was approved, but its mirror could not be refreshed.",
            }
    return {"ok": True, "status": "approved", "proposal": proposal, "mirror": mirror}


def reject_skill_proposal(db, proposal_id, owner_code="MOSS", *, db_lock=None) -> dict:
    owner = normalize_owner_code(owner_code)
    lock = db_lock or _LOCK
    with lock:
        init_schema(db, db_lock=lock)
        with _transaction(db):
            proposal = _find_proposal(db, proposal_id, owner)
            if proposal["status"] == "approved":
                raise ValueError("An approved Hermes proposal cannot be rejected.")
            if proposal["status"] == "pending":
                db.execute(
                    "UPDATE hermes_skill_proposals SET status='rejected', reviewed_at=? WHERE id=?",
                    (_now(), proposal_id),
                )
                proposal = _find_proposal(db, proposal_id, owner)
    return {"ok": True, "status": "rejected", "proposal": proposal}


def _persist_proposals(proposals, *, owner, config, db, db_lock, data_dir, background_jobs):
    if db is None and data_dir is None:
        raise ValueError("Hermes proposals require a session database.")
    connection = (nullcontext(db) if db is not None
                  else closing(sqlite3.connect(Path(data_dir) / "session.sqlite3", timeout=5)))
    with connection as session_db:
        rows = _store_proposals(session_db, proposals, owner, db_lock=db_lock)
        if not config.get("write_approval_required", True) and background_jobs is not None and data_dir is not None:
            for index, row in enumerate(rows):
                try:
                    result = approve_skill_proposal(
                        session_db, row["id"], background_jobs, data_dir, owner, db_lock=db_lock,
                    )
                    rows[index] = result["proposal"]
                    if result.get("mirror_error"):
                        rows[index]["review_error"] = result["mirror_error"]
                except (ValueError, RuntimeError):
                    lock = db_lock or _LOCK
                    with lock:
                        rows[index] = _find_proposal(session_db, row["id"], owner)
                    rows[index]["review_error"] = "Automatic skill activation or mirror sync failed."
    return rows


async def delegate_to_hermes(
    prompt, *, config, context_summary="", skill_hint="", owner_code="MOSS",
    data_dir=None, db=None, db_lock=None, background_jobs=None,
) -> dict:
    """Delegate one redacted request and persist any SKILL.md proposals."""
    if not config.get("enabled") or not config.get("base_url") or not config.get("model"):
        return _error("unconfigured", "Hermes is disabled or not configured.")
    if not isinstance(prompt, str) or not prompt.strip():
        return _error("error", "Hermes requires a nonempty prompt.")
    key = _api_key(config)
    if config.get("api_key_enc") and not key:
        return _error("unconfigured", "The saved Hermes API key could not be decrypted.")

    context = f"Context summary:\n{context_summary}\n\n" if context_summary else ""
    hint = f"Skill hint:\n{skill_hint}\n\n" if skill_hint else ""
    model = _redact(config["model"], key)
    body = {"model": model, "messages": [{"role": "user", "content": _redact(context + hint + prompt, key)}]}
    try:
        base = _normalize_url(config["base_url"])
        timeout = _timeout(config.get("timeout_s", DEFAULT_CONFIG["timeout_s"]))
        async with asyncio.timeout(timeout):
            host, ip = await _resolve_address(base)
            async with _session(host, ip, key, timeout) as session:
                async with session.post(f"{base}/v1/chat/completions", json=body, allow_redirects=False) as response:
                    if not 200 <= response.status < 300:
                        return {**_error("error", f"Hermes returned HTTP {response.status}."), "http_status": response.status}
                    text = _redact(_completion_text(await _response_json(response)), key)
    except TimeoutError:
        return _error("unreachable", "Hermes request timed out.")
    except (aiohttp.ClientError, OSError):
        return _error("unreachable", "Hermes could not be reached.")
    except (ValueError, UnicodeError, RecursionError):
        return _error("error", "Hermes has an invalid address or returned invalid data.")

    summary, proposals = _extract_proposals(text, key)
    rows = []
    if proposals:
        try:
            rows = _persist_proposals(
                proposals, owner=normalize_owner_code(owner_code), config=config, db=db, db_lock=db_lock,
                data_dir=data_dir, background_jobs=background_jobs,
            )
        except (ValueError, OSError, sqlite3.Error):
            return _error("error", "Hermes replied, but its skill proposals could not be stored.")
    return {"ok": True, "status": "ok", "text": text, "summary": summary, "proposals": rows, "model": model}
