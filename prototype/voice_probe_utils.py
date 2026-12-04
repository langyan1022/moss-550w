"""Standalone Smart-Turn and streaming TTS readiness and validation helpers."""
from __future__ import annotations

import importlib.util
from ipaddress import IPv4Address, IPv4Network, IPv6Address, IPv6Network, ip_address
import os
from pathlib import Path
import re
import socket
from typing import Any, Callable
from urllib.parse import urlsplit

from cognitive_utils import is_truly_public_ip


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
    """Validate optional TTS URLs and all DNS results against the streaming SSRF policy."""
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
        if ort_ok:
            __import__("onnxruntime")  # Verify the Windows DLL loads.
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


def probe_smart_turn_sync(status: Callable[[], dict[str, Any]] = get_smart_turn_status) -> dict[str, Any]:
    """Run a lightweight CPU ONNX inference check via voice.smart_turn (0 MiB GPU VRAM, zero path leak)."""
    st = status()
    model_name, runtime = st["model"], st["runtime"]
    failed = {"ok": False, "model": model_name, "runtime": runtime, "inference_ms": 0}
    if not st["ready"]:
        reason = (
            f"{model_name} 不可用（未安装 onnxruntime CPU 运行时）"
            if runtime != "onnxruntime"
            else f"{model_name} 模型未就绪（未检测到本地 ONNX 权重，0 MiB VRAM）"
        )
        return {**failed, "detail": reason}
    try:
        from voice.smart_turn import predict_turn_completion

        res = predict_turn_completion(bytes(3200))
    except Exception as exc:
        return {
            **failed,
            "detail": f"{model_name} CPU ONNX 推理失败 ({exc.__class__.__name__})",
        }
    if not isinstance(res, dict) or not res.get("available"):
        return {**failed, "detail": f"{model_name} ONNX 会话未就绪（0 MiB VRAM）"}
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
