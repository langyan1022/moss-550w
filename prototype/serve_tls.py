"""TLS certificate generation and reuse for the LAN console."""

import json
from pathlib import Path

def _ensure_lan_tls_cert(data: Path, lan_hosts: list[str]) -> tuple[Path, Path]:
    """Generate or reuse a 365-day self-signed X.509 v3 SAN cert for localhost + LAN IPv4s."""
    import ipaddress
    from datetime import datetime, timedelta, timezone
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

    tls_dir = data / "tls"
    tls_dir.mkdir(parents=True, exist_ok=True)
    cert_path = tls_dir / "moss-lan.crt"
    key_path = tls_dir / "moss-lan.key"
    san_meta = tls_dir / "moss-lan.san.json"
    desired_ips = sorted({"127.0.0.1", *(h for h in lan_hosts if h and h != "0.0.0.0")})

    if cert_path.is_file() and key_path.is_file() and san_meta.is_file():
        try:
            meta = json.loads(san_meta.read_text(encoding="utf-8"))
            cert_obj = x509.load_pem_x509_certificate(cert_path.read_bytes())
            exp = getattr(cert_obj, "not_valid_after_utc", None) or cert_obj.not_valid_after.replace(tzinfo=timezone.utc)
            if meta.get("ips") == desired_ips and exp > datetime.now(timezone.utc) + timedelta(days=30):
                return cert_path, key_path
        except Exception:
            pass

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    cn = lan_hosts[0] if lan_hosts else "127.0.0.1"
    subject = issuer = x509.Name([
        x509.NameAttribute(NameOID.ORGANIZATION_NAME, "MOSS 550W Local Console"),
        x509.NameAttribute(NameOID.COMMON_NAME, cn),
    ])
    san_entries = [x509.DNSName("localhost")]
    for ip_str in desired_ips:
        try:
            san_entries.append(x509.IPAddress(ipaddress.ip_address(ip_str)))
        except ValueError:
            san_entries.append(x509.DNSName(ip_str))

    now_utc = datetime.now(timezone.utc)
    cert = (
        x509.CertificateBuilder().subject_name(subject).issuer_name(issuer).public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now_utc - timedelta(minutes=5)).not_valid_after(now_utc + timedelta(days=365))
        .add_extension(x509.SubjectAlternativeName(san_entries), critical=False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .sign(key, hashes.SHA256())
    )
    key_path.write_bytes(key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL, serialization.NoEncryption(),
    ))
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    san_meta.write_text(json.dumps({"ips": desired_ips, "created_at": now_utc.isoformat()}, indent=2), encoding="utf-8")
    return cert_path, key_path

