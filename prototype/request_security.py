"""Trust only direct, locally accepted loopback requests for host-only defaults."""

from ipaddress import ip_address


_FORWARDED_HEADERS = ("X-Forwarded-For", "Forwarded", "X-Real-IP")


def _loopback_endpoint(endpoint) -> bool:
    if not isinstance(endpoint, tuple) or not endpoint or not isinstance(endpoint[0], str):
        return False
    try:
        return ip_address(endpoint[0]).is_loopback
    except ValueError:
        return False


def is_trusted_loopback(request) -> bool:
    transport = request.transport
    return (
        transport is not None
        and not any(name in request.headers for name in _FORWARDED_HEADERS)
        and _loopback_endpoint((request.remote,))
        and _loopback_endpoint(transport.get_extra_info("peername"))
        and _loopback_endpoint(transport.get_extra_info("sockname"))
    )
