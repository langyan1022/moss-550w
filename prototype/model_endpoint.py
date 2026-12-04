"""Describe model destinations without exposing credentials or URL parameters."""

from ipaddress import ip_address
from urllib.parse import urlsplit


def describe_model_endpoint(url, model) -> dict[str, str]:
    model = str(model or "").strip()
    empty = {"kind": "unconfigured", "model": model, "endpoint": ""}
    try:
        parts = urlsplit(str(url or "").strip())
        host, port = parts.hostname, parts.port
    except ValueError:
        return empty
    if not model or not host or parts.scheme not in {"http", "https"}:
        return empty
    try:
        address = ip_address(host)
        loopback = (getattr(address, "ipv4_mapped", None) or address).is_loopback
    except ValueError:
        loopback = host.rstrip(".") == "localhost"
    authority = f"[{host}]" if ":" in host else host
    endpoint = f"{parts.scheme}://{authority}" + (f":{port}" if port is not None else "")
    return {"kind": "local" if loopback else "cloud", "model": model, "endpoint": endpoint}
