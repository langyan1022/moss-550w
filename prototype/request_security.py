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


def bind_session_check(request, identity):
    """Revalidate the original session from a long-lived request without reusing its cached identity."""
    auth_check = request.app.get("moss_auth_check")
    if not callable(auth_check):
        return None
    fields = ("code", "role", "via")
    expected = tuple(identity.get(key) for key in fields)

    def is_current():
        allowed, current = auth_check(request)
        return bool(allowed and tuple(current.get(key) for key in fields) == expected)

    return is_current
