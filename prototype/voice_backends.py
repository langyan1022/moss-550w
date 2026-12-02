"""Pluggable VRAM-mutually-exclusive speech backend registry & pronunciation adapter.

Pure leaf service module (zero imports from ``brain.*``, ``core``, or ``serve``).
Manages:
  - ``omnivoice`` (default primary local GPU engine — 100% behavior parity),
  - ``auto`` (smart hybrid router: short daily replies -> streaming_local when configured,
    long text / narration / recitation / media -> omnivoice with strict GPU mutex),
  - ``streaming_local`` (pluggable local/LAN/HTTPS streaming HTTP TTS slot such as CosyVoice / Qwen3-TTS),
  - ``cloud_tts`` (optional Token Plan ``qwen-audio-3.0-tts-plus`` cloud TTS).
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import importlib.util
import inspect
from ipaddress import IPv4Address, IPv4Network, IPv6Address, IPv6Network, ip_address
import json
import os
from pathlib import Path
import re
import socket
import tempfile
from time import perf_counter
from typing import Any, Callable
from urllib.parse import urlsplit

import aiohttp

from cognitive_utils import is_truly_public_ip, redact_secrets
import model_catalog
from voice.pronunciation import PINYIN, apply_pronunciations, inspect_pronunciations
from voice.spoken_numbers import TOKENS as NUMBER_TOKENS, spoken_numbers


DEFAULT_BACKEND_ID = "omnivoice"
DEFAULT_CLOUD_TTS_MODEL = "qwen-audio-3.0-tts-plus"
DEFAULT_REALTIME_LIVE_MODEL = "qwen-audio-3.0-realtime-plus"
AUTO_SHORT_REPLY_MAX_CHARS = 90
DNS_VALIDATE_TIMEOUT_SECONDS = 3.0

VALID_BACKEND_IDS: tuple[str, ...] = ("omnivoice", "auto", "streaming_local", "cloud_tts")
VALID_PROBE_BACKEND_IDS: tuple[str, ...] = ("omnivoice", "auto", "streaming_local", "cloud_tts", "realtime_live", "smart_turn")
LOCAL_GPU_BACKENDS: frozenset[str] = frozenset({"omnivoice", "streaming_local"})
AUTO_HIGH_FIDELITY_CATEGORIES: frozenset[str] = frozenset(
    {"reading", "recite", "narration", "media", "verse", "verse-warm"}
)

_RFC1918_NETS: tuple[IPv4Network, ...] = (
    IPv4Network("10.0.0.0/8"),
    IPv4Network("172.16.0.0/12"),
    IPv4Network("192.168.0.0/16"),
)
_CGNAT_NET = IPv4Network("100.64.0.0/10")
_LINK_LOCAL_V4 = IPv4Network("169.254.0.0/16")
_AWS_META_V6 = IPv6Network("fd00:ec2::/32")
_BLOCKED_META_HOSTS: frozenset[str] = frozenset(
    {
        "metadata",
        "metadata.google.internal",
        "metadata.goog",
        "instance-data",
        "instance-data.ec2.internal",
    }
)
_PINYIN_SEQ_RE = re.compile(rf"(?<![A-Za-z0-9_])(?:{PINYIN})+(?![A-Za-z0-9_])")
_PINYIN_ONE_RE = re.compile(PINYIN)


def _classify_ip(ip_val: IPv4Address | IPv6Address) -> str:
    """Classify an IP address for streaming TTS SSRF policy: loopback | lan | public | blocked."""
    if isinstance(ip_val, IPv6Address) and ip_val.ipv4_mapped is not None:
        ip_val = ip_val.ipv4_mapped
    if ip_val.is_loopback:
        return "loopback"
    if (
        ip_val.is_link_local
        or ip_val.is_multicast
        or ip_val.is_reserved
        or ip_val.is_unspecified
    ):
        return "blocked"
    if isinstance(ip_val, IPv4Address):
        if ip_val in _LINK_LOCAL_V4 or ip_val in _CGNAT_NET:
            return "blocked"
        if any(ip_val in net for net in _RFC1918_NETS):
            return "lan"
    else:
        if ip_val in _AWS_META_V6:
            return "blocked"
    if is_truly_public_ip(ip_val):
        return "public"
    return "blocked"


def validate_streaming_tts_url(
    url: str | None,
    *,
    resolver: Callable[[str], list[str]] | None = None,
) -> str:
    """Validate optional streaming TTS URL against SSRF / metadata / cleartext-public hazards.

    Allows:
      - empty string (clears configured slot),
      - ``http`` / ``https`` to ``localhost`` / loopback (``127.0.0.0/8``, ``::1``),
      - ``http`` / ``https`` to explicit RFC1918 LAN IPs (``10/8``, ``172.16/12``, ``192.168/16``),
      - ``https`` to verified truly public IPs/hosts (``is_truly_public_ip``).

    Rejects cloud metadata IPs (``169.254.169.254``, ``100.100.100.200``, ``fd00:ec2::254``),
    link-local / unspecified / multicast / reserved addresses, credentials in URL, and plaintext
    ``http://`` to public hosts.
    """
    raw = str(url or "").strip()
    if not raw:
        return ""
    if len(raw) > 512 or "\\" in raw or any(ord(ch) < 32 for ch in raw):
        raise ValueError("流式 TTS 地址包含非法字符或长度超限。")
    try:
        parsed = urlsplit(raw)
        port = parsed.port
    except ValueError as exc:
        raise ValueError("流式 TTS 地址格式无效。") from exc
    if parsed.scheme not in ("http", "https"):
        raise ValueError("流式 TTS 地址仅支持 http 或 https 协议。")
    if not parsed.hostname or parsed.username or parsed.password or parsed.fragment:
        raise ValueError("流式 TTS 地址不允许包含凭据或无效主机名。")
    if port is not None and not (1 <= port <= 65535):
        raise ValueError("流式 TTS 端口无效。")

    host = parsed.hostname.strip("[]").lower()
    if host in _BLOCKED_META_HOSTS or host.endswith(".internal"):
        raise ValueError("拦截受保护的元数据主机地址（SSRF 防护）。")

    if host == "localhost":
        return raw.rstrip("/")

    # IP literal check
    try:
        ip_val = ip_address(host)
    except ValueError:
        ip_val = None

    if ip_val is not None:
        kind = _classify_ip(ip_val)
        if kind == "blocked":
            raise ValueError("拦截云元数据或受限网段地址（SSRF 防护）。")
        if kind == "public" and parsed.scheme != "https":
            raise ValueError("公网流式 TTS 地址必须使用 HTTPS 协议。")
        return raw.rstrip("/")

    # Non-IP hostname: resolve all addresses and validate every single one (fail-closed)
    ips: list[str] = []
    if resolver is not None:
        ips = list(resolver(host) or [])
    else:
        try:
            infos = socket.getaddrinfo(host, port or (443 if parsed.scheme == "https" else 80), proto=socket.IPPROTO_TCP)
        except OSError:
            try:
                infos = socket.getaddrinfo(host, None)
            except OSError:
                infos = []
        for _, _, _, _, sockaddr in infos:
            addr_str = sockaddr[0].split("%", 1)[0]
            if addr_str not in ips:
                ips.append(addr_str)

    if not ips:
        raise ValueError("无法解析流式 TTS 主机地址，已拒绝连接。")

    kinds: set[str] = set()
    for addr_str in ips:
        try:
            resolved_ip = ip_address(addr_str)
        except ValueError as exc:
            raise ValueError("流式 TTS 主机解析返回无效 IP 地址。") from exc
        kind = _classify_ip(resolved_ip)
        if kind == "blocked":
            raise ValueError("流式 TTS 主机解析命中云元数据或受限地址（SSRF 防护）。")
        kinds.add(kind)

    if "public" in kinds and parsed.scheme != "https":
        raise ValueError("公网流式 TTS 地址必须使用 HTTPS 协议。")
    return raw.rstrip("/")


def _adapt_pinyin_for_streaming_local(spoken_fragment: str) -> str:
    """Convert OmniVoice inline uppercase pinyin hints (e.g. HANG2ZHANG3) to bracketed lowercase ([hang2][zhang3])."""
    return _PINYIN_SEQ_RE.sub(
        lambda m: "".join(f"[{tok.group(0).lower()}]" for tok in _PINYIN_ONE_RE.finditer(m.group(0))),
        spoken_fragment,
    )


def pronunciation_for_backend(
    text: str,
    backend_id: str = DEFAULT_BACKEND_ID,
    *,
    category: str = "reply",
    dictionary_exclusions: tuple[tuple[int, int], ...] | list[tuple[int, int]] | None = None,
) -> str:
    """Thin pronunciation adapter sharing MOSS's 144K Mandarin lexicon across speech backends."""
    cleaned = str(text or "").strip()
    if not cleaned:
        return ""
    if dictionary_exclusions is None:
        exclusions = [m.span() for m in NUMBER_TOKENS.finditer(cleaned)] if category != "media" else ()
    else:
        exclusions = dictionary_exclusions

    bid = str(backend_id or DEFAULT_BACKEND_ID).strip().lower()
    if bid in ("omnivoice", "auto"):
        spoken = apply_pronunciations(cleaned, model="omnivoice", dictionary_exclusions=exclusions)
        return spoken if category == "media" else spoken_numbers(spoken)

    if bid in ("streaming_local", "cosyvoice"):
        report = inspect_pronunciations(cleaned, model="omnivoice", dictionary_exclusions=exclusions)
        matches = report.get("matches") or []
        if not matches:
            adapted = cleaned
        else:
            parts: list[str] = []
            cursor = 0
            for item in matches:
                start, end = int(item["start"]), int(item["end"])
                if start < cursor:
                    continue
                parts.append(cleaned[cursor:start])
                frag = str(item.get("spoken") or "")
                if item.get("source") in ("context", "dictionary"):
                    frag = _adapt_pinyin_for_streaming_local(frag)
                parts.append(frag)
                cursor = end
            parts.append(cleaned[cursor:])
            adapted = "".join(parts)
        return adapted if category == "media" else spoken_numbers(adapted)

    # Cloud TTS (qwen-audio-3.0-tts-plus) & other natural-Mandarin engines:
    # Apply user lexicon overrides (qwen + global scope) & spoken numbers without raw uppercase pinyin tags.
    spoken = apply_pronunciations(cleaned, model="qwen", dictionary_exclusions=exclusions)
    return spoken if category == "media" else spoken_numbers(spoken)


def _cloud_aliyun_ready(profiles_fn: Callable[[], dict] | None = None) -> tuple[bool, str, str]:
    """Check whether Aliyun Token Plan credentials are configured (returns ready, base_url, api_key)."""
    try:
        fn = profiles_fn or model_catalog.profiles
        prof = (fn() or {}).get("aliyun")
    except Exception:
        return False, "", ""
    if prof is None:
        return False, "", ""
    secret_obj = getattr(prof, "secret", None)
    key = secret_obj.get_secret_value() if hasattr(secret_obj, "get_secret_value") else str(secret_obj or "")
    url = str(getattr(prof, "url", "") or "").strip()
    if not key or not url or not model_catalog.allowed("aliyun", url):
        return False, "", ""
    return True, url, key


def _is_valid_wav(data: bytes) -> bool:
    return isinstance(data, (bytes, bytearray)) and len(data) >= 45 and data[:4] == b"RIFF" and data[8:12] == b"WAVE"


def _resolve_smart_turn_model_path() -> Path | None:
    try:
        from voice.smart_turn import resolve_smart_turn_model

        return resolve_smart_turn_model()
    except Exception:
        pass
    env_path = os.environ.get("MOSS_SMART_TURN_MODEL", "").strip()
    studio = Path(os.environ.get("VOICESTUDIO_ROOT", r"E:\VoiceStudio"))
    root = Path(__file__).resolve().parent
    cands: list[Path] = []
    if env_path:
        cands.append(Path(env_path))
    cands.extend((
        studio / "models/smart-turn-v3/smart-turn-v3.2-cpu.onnx",
        studio / "models/smart-turn-v3/smart-turn-v3.1-cpu.onnx",
        root / "data/models/smart-turn-v3/smart-turn-v3.2-cpu.onnx",
    ))
    for path in cands:
        try:
            if path.is_file() and path.stat().st_size > 100_000:
                return path
        except OSError:
            continue
    return None


def get_smart_turn_status() -> dict[str, Any]:
    """Check Smart-Turn v3.2 CPU ONNX readiness without exposing local filesystem paths."""
    try:
        ort_ok = importlib.util.find_spec("onnxruntime") is not None
        if ort_ok: __import__("onnxruntime")  # A package can exist while its Windows DLL cannot load.
    except (ImportError, OSError):
        ort_ok = False
    model_path = _resolve_smart_turn_model_path()
    model_name = "smart-turn-v3.2-cpu"
    if model_path is not None:
        stem = model_path.stem.strip()
        if re.fullmatch(r"smart-turn-[A-Za-z0-9._-]{1,40}", stem):
            model_name = stem
    return {
        "ready": bool(ort_ok and model_path is not None),
        "model": model_name,
        "runtime": "onnxruntime" if ort_ok else "unavailable",
    }


def _probe_smart_turn_sync() -> dict[str, Any]:
    """Run a lightweight CPU ONNX inference check via voice.smart_turn (0 MiB GPU VRAM, zero path leak)."""
    st = get_smart_turn_status()
    model_name, runtime = st["model"], st["runtime"]
    if not st["ready"]:
        reason = (
            f"{model_name} 不可用（未安装 onnxruntime CPU 运行时）"
            if runtime != "onnxruntime"
            else f"{model_name} 模型未就绪（未检测到本地 ONNX 权重，0 MiB VRAM）"
        )
        return {"ok": False, "model": model_name, "runtime": runtime, "inference_ms": 0, "detail": reason}
    try:
        from voice.smart_turn import predict_turn_completion

        res = predict_turn_completion(bytes(3200))
    except Exception as exc:
        return {
            "ok": False,
            "model": model_name,
            "runtime": runtime,
            "inference_ms": 0,
            "detail": f"{model_name} CPU ONNX 推理失败 ({exc.__class__.__name__})",
        }
    if not isinstance(res, dict) or not res.get("available"):
        return {
            "ok": False,
            "model": model_name,
            "runtime": runtime,
            "inference_ms": 0,
            "detail": f"{model_name} ONNX 会话未就绪（0 MiB VRAM）",
        }
    raw_m = str(res.get("model") or model_name).strip()
    if re.fullmatch(r"smart-turn-[A-Za-z0-9._-]{1,40}", raw_m):
        model_name = raw_m
    infer_ms = max(0, int(round(float(res.get("inference_ms") or 0.0))))
    return {
        "ok": True,
        "model": model_name,
        "runtime": runtime,
        "inference_ms": infer_ms,
        "detail": f"{model_name} ONNX ready ({infer_ms}ms, 0 MiB VRAM)",
    }


class SpeechBackendRegistry:
    """Persistent, VRAM-mutually-exclusive speech backend registry (8GB GPU safe)."""

    def __init__(
        self,
        data_dir: Path | str,
        *,
        profiles_fn: Callable[[], dict] | None = None,
        url_resolver: Callable[[str], list[str]] | None = None,
    ) -> None:
        self.data_dir = Path(data_dir)
        self.config_path = self.data_dir / "voice-backend.json"
        self._profiles_fn = profiles_fn
        self._url_resolver = url_resolver
        self._lock = asyncio.Lock()
        self._active: str = DEFAULT_BACKEND_ID
        self._streaming_url: str = ""
        self._resident_gpu_backend: str | None = None
        self._release_callbacks: dict[str, Callable[[], Any]] = {}
        self._status_callbacks: dict[str, Callable[[], Any]] = {}
        self._cache_clear_callbacks: list[Callable[[], Any]] = []
        self._load_persisted()

    @property
    def active(self) -> str:
        return self._active

    @property
    def streaming_url(self) -> str:
        return self._streaming_url

    @property
    def resident_gpu_backend(self) -> str | None:
        return self._resident_gpu_backend

    def register_release_callback(self, backend_id: str, callback: Callable[[], Any]) -> None:
        """Register async or sync callback invoked to free VRAM/resources when leaving backend_id."""
        self._release_callbacks[str(backend_id)] = callback

    def register_status_callback(self, backend_id: str, callback: Callable[[], Any]) -> None:
        """Register lightweight sync/async status callback (must NOT load GPU weights)."""
        self._status_callbacks[str(backend_id)] = callback

    def register_cache_clear_callback(self, callback: Callable[[], Any]) -> None:
        """Register callback to purge in-memory TTS caches upon backend switch."""
        if callback not in self._cache_clear_callbacks:
            self._cache_clear_callbacks.append(callback)

    def mark_gpu_resident(self, backend_id: str | None) -> None:
        """Record which local GPU backend currently holds VRAM (at most one)."""
        if backend_id in LOCAL_GPU_BACKENDS:
            self._resident_gpu_backend = backend_id
        else:
            self._resident_gpu_backend = None

    def _load_persisted(self) -> None:
        if not self.config_path.is_file():
            return
        try:
            doc = json.loads(self.config_path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError):
            return
        if not isinstance(doc, dict):
            return
        raw_url = doc.get("streaming_url")
        if isinstance(raw_url, str) and raw_url.strip():
            try:
                self._streaming_url = validate_streaming_tts_url(raw_url, resolver=self._url_resolver)
            except ValueError:
                self._streaming_url = ""
        raw_active = str(doc.get("active") or DEFAULT_BACKEND_ID).strip().lower()
        if raw_active in VALID_BACKEND_IDS:
            if raw_active == "streaming_local" and not self._streaming_url:
                self._active = DEFAULT_BACKEND_ID
            else:
                self._active = raw_active

    def _persist(self) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        payload = {
            "active": self._active,
            "streaming_url": self._streaming_url,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=self.data_dir,
            prefix="voice-backend-",
            suffix=".tmp",
            delete=False,
        ) as tmp:
            staged = Path(tmp.name)
            json.dump(payload, tmp, ensure_ascii=False, indent=2)
            tmp.write("\n")
        try:
            os.replace(staged, self.config_path)
        finally:
            staged.unlink(missing_ok=True)

    async def _invoke_callback(self, cb: Callable[[], Any]) -> None:
        res = cb()
        if inspect.isawaitable(res):
            await res

    async def _release_backend(self, backend_id: str) -> None:
        cb = self._release_callbacks.get(backend_id)
        if cb is not None:
            await self._invoke_callback(cb)
        if self._resident_gpu_backend == backend_id:
            self._resident_gpu_backend = None

    async def _clear_caches(self) -> None:
        for cb in tuple(self._cache_clear_callbacks):
            await self._invoke_callback(cb)

    async def ensure_gpu_exclusive(self, target_backend: str) -> None:
        """Guarantee at most one GPU speech engine is loaded before rendering on target_backend."""
        target = str(target_backend or DEFAULT_BACKEND_ID).strip().lower()
        async with self._lock:
            prev = self._resident_gpu_backend
            if prev is not None and prev != target:
                await self._release_backend(prev)
            if target in LOCAL_GPU_BACKENDS:
                self._resident_gpu_backend = target
            else:
                self._resident_gpu_backend = None

    def resolve_backend_for(self, text: str, category: str = "reply") -> str:
        """Resolve concrete backend id for a render request (supports smart 'auto' routing)."""
        if self._active != "auto":
            return self._active
        clean = str(text or "").strip()
        cat = str(category or "reply").strip().lower()
        if (
            self._streaming_url
            and cat == "reply"
            and cat not in AUTO_HIGH_FIDELITY_CATEGORIES
            and 0 < len(clean) <= AUTO_SHORT_REPLY_MAX_CHARS
        ):
            return "streaming_local"
        return "omnivoice"

    async def switch_backend(
        self,
        *,
        active: str | None = None,
        streaming_url: str | None = None,
        has_streaming_url: bool = False,
    ) -> dict:
        """Validate configuration, enforce VRAM mutual exclusion, clear caches, and persist."""
        async with self._lock:
            new_url = self._streaming_url
            if has_streaming_url or streaming_url is not None:
                try:
                    new_url = await asyncio.wait_for(
                        asyncio.to_thread(
                            validate_streaming_tts_url,
                            streaming_url,
                            resolver=self._url_resolver,
                        ),
                        timeout=DNS_VALIDATE_TIMEOUT_SECONDS,
                    )
                except asyncio.TimeoutError as exc:
                    raise ValueError("流式本地 TTS 地址 DNS 解析超时。") from exc

            new_active = self._active
            if active is not None and str(active).strip() != "":
                cand = str(active).strip().lower()
                if cand not in VALID_BACKEND_IDS:
                    raise ValueError(f"不支持的语音后端：{cand}")
                new_active = cand

            if new_active == "streaming_local" and not new_url:
                raise ValueError("切换到流式本地 TTS 前请先配置合法的本地、局域网或 HTTPS 服务地址。")
            if new_active == "cloud_tts":
                cloud_ok, _, _ = _cloud_aliyun_ready(self._profiles_fn)
                if not cloud_ok:
                    raise ValueError("切换到云端 TTS 需要先在模型提供方中配置阿里云百炼凭据。")

            prev_active = self._active
            prev_url = self._streaming_url
            changed = (new_active != prev_active) or (new_url != prev_url)

            if changed:
                # Release any currently resident / previous GPU backend that is not kept exclusively active
                to_release: list[str] = []
                if self._resident_gpu_backend and self._resident_gpu_backend != new_active:
                    to_release.append(self._resident_gpu_backend)
                if prev_active in LOCAL_GPU_BACKENDS and prev_active != new_active and prev_active not in to_release:
                    to_release.append(prev_active)
                for bid in to_release:
                    await self._release_backend(bid)

                self._active = new_active
                self._streaming_url = new_url
                await self._clear_caches()
                await asyncio.to_thread(self._persist)

            return self.snapshot()

    def snapshot(
        self,
        *,
        realtime_info: dict | None = None,
        can_edit: bool | None = None,
    ) -> dict:
        """Return public non-secret backend registry status for GET/POST /api/voice/backends."""
        cloud_ok, cloud_url, _ = _cloud_aliyun_ready(self._profiles_fn)
        stream_configured = bool(self._streaming_url)
        backends = [
            {
                "id": "omnivoice",
                "label": "OmniVoice (本机高保真)",
                "mode": "local_gpu",
                "streaming": False,
                "available": True,
                "configured": True,
            },
            {
                "id": "auto",
                "label": "智能自动 (日常极速 / 朗诵高保真)",
                "mode": "hybrid_auto",
                "streaming": stream_configured,
                "available": True,
                "configured": True,
            },
            {
                "id": "streaming_local",
                "label": "流式本地 TTS (CosyVoice / Qwen3-TTS)",
                "mode": "local_stream_http",
                "streaming": True,
                "available": stream_configured,
                "configured": stream_configured,
            },
            {
                "id": "cloud_tts",
                "label": f"云端 Token Plan TTS ({DEFAULT_CLOUD_TTS_MODEL})",
                "mode": "cloud_http",
                "streaming": True,
                "available": cloud_ok,
                "configured": cloud_ok,
            },
        ]
        rt = dict(realtime_info) if isinstance(realtime_info, dict) else {
            "available": cloud_ok,
            "model": "qwen-audio-3.0-realtime-plus",
            "host": (urlsplit(cloud_url).hostname or "") if cloud_ok else "",
        }
        result: dict[str, Any] = {
            "active": self._active,
            "streaming_url": redact_secrets(self._streaming_url),
            "resident_gpu_backend": self._resident_gpu_backend,
            "backends": backends,
            "realtime_live": {
                "available": bool(rt.get("available")),
                "model": str(rt.get("model") or DEFAULT_REALTIME_LIVE_MODEL),
                "host": str(rt.get("host") or ""),
            },
            "smart_turn": get_smart_turn_status(),
        }
        if can_edit is not None:
            result["can_edit"] = bool(can_edit)
        return result

    def describe(
        self,
        *,
        realtime_info: dict | None = None,
        can_edit: bool | None = None,
    ) -> dict:
        """Alias for snapshot() returning non-secret backend registry & Smart-Turn status."""
        return self.snapshot(realtime_info=realtime_info, can_edit=can_edit)

    async def probe_backend(
        self,
        backend_id: str | None = None,
        *,
        streaming_url: str | None = None,
        http_client: aiohttp.ClientSession | None = None,
        timeout: float = 3.0,
        profiles_fn: Callable[[], dict] | None = None,
    ) -> dict[str, Any]:
        """Lightweight, non-destructive readiness & connectivity probe for any speech backend."""
        t0 = perf_counter()
        raw_bid = self._active if (backend_id is None or str(backend_id).strip() == "") else str(backend_id)
        bid = raw_bid.strip().lower()
        if bid not in VALID_PROBE_BACKEND_IDS:
            raise ValueError(f"不支持的语音引擎探针目标：{bid}")

        probe_timeout = max(0.1, min(3.0, float(timeout if timeout is not None else 3.0)))

        if bid == "auto":
            cand_url = self._streaming_url if streaming_url is None else streaming_url
            effective = "streaming_local" if str(cand_url or "").strip() else "omnivoice"
            sub = await self.probe_backend(
                effective,
                streaming_url=cand_url if effective == "streaming_local" else None,
                http_client=http_client,
                timeout=probe_timeout,
                profiles_fn=profiles_fn,
            )
            return {
                **sub,
                "backend": "auto",
                "resolved_backend": effective,
                "detail": f"auto -> {effective}: {sub['detail']}",
                "latency_ms": max(int(sub.get("latency_ms") or 0), int(round((perf_counter() - t0) * 1000))),
            }

        if bid == "omnivoice":
            warm = False
            worker_alive = False
            cb = self._status_callbacks.get("omnivoice")
            if cb is not None:
                try:
                    info = cb()
                    if inspect.isawaitable(info):
                        info = await info
                    if isinstance(info, dict):
                        warm = bool(info.get("warm"))
                        worker_alive = bool(info.get("worker_alive"))
                except Exception:
                    warm = False
                    worker_alive = False
            resident = self._resident_gpu_backend == "omnivoice"
            detail = (
                "OmniVoice 本地引擎就绪（热态常驻）"
                if (warm or resident or worker_alive)
                else "OmniVoice 本地引擎就绪（按需加载，当前未占显存）"
            )
            return {
                "ok": True,
                "backend": "omnivoice",
                "latency_ms": int(round((perf_counter() - t0) * 1000)),
                "detail": detail,
                "warm": bool(warm or resident or worker_alive),
                "resident_gpu_backend": self._resident_gpu_backend,
            }

        if bid in ("cloud_tts", "realtime_live"):
            pfn = profiles_fn or self._profiles_fn
            ready, base_url, _ = _cloud_aliyun_ready(pfn)
            host = (urlsplit(base_url).hostname or "") if ready else ""
            model_name = DEFAULT_CLOUD_TTS_MODEL if bid == "cloud_tts" else DEFAULT_REALTIME_LIVE_MODEL
            detail = (
                redact_secrets(f"已就绪 ({host} · {model_name})")
                if ready
                else "未配置阿里云百炼凭据，请先在模型提供方中配置。"
            )
            return {
                "ok": bool(ready),
                "backend": bid,
                "latency_ms": int(round((perf_counter() - t0) * 1000)),
                "detail": detail,
                "host": host,
                "model": model_name,
                "resident_gpu_backend": self._resident_gpu_backend,
            }

        if bid == "smart_turn":
            try:
                st_res = await asyncio.wait_for(asyncio.to_thread(_probe_smart_turn_sync), timeout=probe_timeout)
            except asyncio.TimeoutError:
                st_meta = get_smart_turn_status()
                return {
                    "ok": False,
                    "backend": "smart_turn",
                    "latency_ms": int(round((perf_counter() - t0) * 1000)),
                    "detail": f"{st_meta['model']} CPU ONNX 探针超时（>{probe_timeout:.1f}s）",
                    "model": st_meta["model"],
                    "runtime": st_meta["runtime"],
                    "resident_gpu_backend": self._resident_gpu_backend,
                }
            wall_ms = int(round((perf_counter() - t0) * 1000))
            infer_ms = int(st_res.get("inference_ms") or 0)
            detail = st_res["detail"]
            if st_res["ok"] and infer_ms <= 0:
                detail = f"{st_res['model']} ONNX ready ({wall_ms}ms, 0 MiB VRAM)"
            return {
                "ok": bool(st_res["ok"]),
                "backend": "smart_turn",
                "latency_ms": infer_ms if (st_res["ok"] and infer_ms > 0) else wall_ms,
                "detail": redact_secrets(detail),
                "model": st_res["model"],
                "runtime": st_res["runtime"],
                "resident_gpu_backend": self._resident_gpu_backend,
            }

        # streaming_local probe: async SSRF/DNS validation + no-redirect HTTP GET
        raw_url = self._streaming_url if streaming_url is None else streaming_url
        try:
            target_url = await asyncio.wait_for(
                asyncio.to_thread(validate_streaming_tts_url, raw_url, resolver=self._url_resolver),
                timeout=probe_timeout,
            )
        except asyncio.TimeoutError:
            return {
                "ok": False,
                "backend": "streaming_local",
                "latency_ms": int(round((perf_counter() - t0) * 1000)),
                "detail": "流式本地 TTS 地址 DNS 解析超时。",
                "resident_gpu_backend": self._resident_gpu_backend,
            }
        if not target_url:
            return {
                "ok": False,
                "backend": "streaming_local",
                "latency_ms": int(round((perf_counter() - t0) * 1000)),
                "detail": "尚未配置流式本地 TTS 服务地址。",
                "resident_gpu_backend": self._resident_gpu_backend,
            }

        parsed = urlsplit(target_url)
        health_url = f"{parsed.scheme}://{parsed.netloc}/health"
        probe_urls = [target_url]
        if parsed.path.rstrip("/") != "/health" and health_url not in probe_urls:
            probe_urls.append(health_url)

        async def _probe_http(session: aiohttp.ClientSession) -> tuple[bool, str]:
            last_status = 0
            last_err = ""
            for idx, candidate in enumerate(probe_urls):
                elapsed = perf_counter() - t0
                rem = max(0.1, probe_timeout - elapsed)
                async with session.get(
                    candidate,
                    allow_redirects=False,
                    timeout=aiohttp.ClientTimeout(total=rem),
                ) as resp:
                    if 200 <= resp.status < 300:
                        return True, f"流式本地 TTS 连通正常 (HTTP {resp.status})"
                    if 300 <= resp.status < 400:
                        return False, f"流式本地 TTS 返回重定向 HTTP {resp.status}（安全策略已拦截）"
                    last_status = resp.status
                    last_err = redact_secrets((await resp.text(errors="replace"))[:160].strip())
                    if idx == 0 and resp.status in (404, 405) and len(probe_urls) > 1:
                        continue
                    break
            suffix = f": {last_err}" if last_err else ""
            return False, redact_secrets(f"流式本地 TTS 返回 HTTP {last_status}{suffix}")

        try:
            if http_client is not None:
                ok, detail = await _probe_http(http_client)
            else:
                async with aiohttp.ClientSession(trust_env=False) as session:
                    ok, detail = await _probe_http(session)
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError) as exc:
            err_msg = redact_secrets(str(exc) or exc.__class__.__name__)
            ok, detail = False, f"流式本地 TTS 连接失败: {err_msg}"

        return {
            "ok": bool(ok),
            "backend": "streaming_local",
            "latency_ms": int(round((perf_counter() - t0) * 1000)),
            "detail": redact_secrets(detail),
            "resident_gpu_backend": self._resident_gpu_backend,
        }

    async def synthesize_streaming_local(
        self,
        text: str,
        *,
        category: str = "reply",
        speed: float = 1.0,
        emotion: str | None = None,
        style: str | None = None,
        timeout: float = 20.0,
        dns_timeout: float = DNS_VALIDATE_TIMEOUT_SECONDS,
        http_client: aiohttp.ClientSession | None = None,
    ) -> bytes:
        """POST adapted text to the configured streaming_local HTTP TTS server (SSRF-safe, no redirects)."""
        eff_dns_timeout = min(DNS_VALIDATE_TIMEOUT_SECONDS, max(0.05, float(dns_timeout)), max(0.05, float(timeout)))
        try:
            target_url = await asyncio.wait_for(
                asyncio.to_thread(
                    validate_streaming_tts_url,
                    self._streaming_url,
                    resolver=self._url_resolver,
                ),
                timeout=eff_dns_timeout,
            )
        except asyncio.TimeoutError as exc:
            raise RuntimeError("流式本地 TTS 地址 DNS 解析超时。") from exc
        if not target_url:
            raise RuntimeError("尚未配置流式本地 TTS 服务地址。")
        spoken = pronunciation_for_backend(text, "streaming_local", category=category)
        payload: dict[str, Any] = {"text": spoken, "category": category, "speed": float(speed), "format": "wav"}
        if isinstance(emotion, str) and emotion.strip():
            payload["emotion"] = emotion.strip()
        if isinstance(style, str) and style.strip():
            payload["style"] = style.strip()

        async def _post(session: aiohttp.ClientSession) -> bytes:
            async with session.post(
                target_url,
                json=payload,
                allow_redirects=False,
                timeout=aiohttp.ClientTimeout(total=timeout),
            ) as resp:
                if resp.status >= 400:
                    err_txt = redact_secrets((await resp.text(errors="replace"))[:200])
                    raise RuntimeError(f"流式本地 TTS 返回 HTTP {resp.status}: {err_txt}")
                data = await resp.read()
                if not _is_valid_wav(data):
                    raise RuntimeError("流式本地 TTS 未返回有效 WAV 音频。")
                return data

        if http_client is not None:
            return await _post(http_client)
        async with aiohttp.ClientSession(trust_env=False) as session:
            return await _post(session)

    async def synthesize_cloud_tts(
        self,
        text: str,
        *,
        category: str = "reply",
        voice: str = "Cherry",
        emotion: str | None = None,
        style: str | None = None,
        timeout: float = 20.0,
        http_client: aiohttp.ClientSession | None = None,
    ) -> bytes:
        """Synthesize via Aliyun Token Plan qwen-audio-3.0-tts-plus (zero hardcoded secrets)."""
        cloud_ok, base_url, api_key = _cloud_aliyun_ready(self._profiles_fn)
        if not cloud_ok:
            raise RuntimeError("云端 TTS 不可用：未配置阿里云百炼凭据。")
        spoken = pronunciation_for_backend(text, "cloud_tts", category=category)
        endpoint = base_url.rstrip("/") + "/audio/speech"
        headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}
        payload: dict[str, Any] = {
            "model": DEFAULT_CLOUD_TTS_MODEL,
            "voice": voice,
            "input": spoken,
            "response_format": "wav",
        }
        if isinstance(emotion, str) and emotion.strip():
            payload["emotion"] = emotion.strip()
        if isinstance(style, str) and style.strip():
            payload["style"] = style.strip()

        async def _post(session: aiohttp.ClientSession) -> bytes:
            async with session.post(
                endpoint,
                json=payload,
                headers=headers,
                allow_redirects=False,
                timeout=aiohttp.ClientTimeout(total=timeout),
            ) as resp:
                if resp.status >= 400:
                    err_txt = redact_secrets((await resp.text(errors="replace"))[:200])
                    raise RuntimeError(f"云端 TTS 返回 HTTP {resp.status}: {err_txt}")
                data = await resp.read()
                if not _is_valid_wav(data):
                    raise RuntimeError("云端 TTS 未返回有效 WAV 音频。")
                return data

        if http_client is not None:
            return await _post(http_client)
        async with aiohttp.ClientSession(trust_env=False) as session:
            return await _post(session)
