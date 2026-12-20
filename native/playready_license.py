"""One-shot PlayReady license transaction for the Study Stash native host.

The PRD stays in the per-user application-data directory. The extension sends
only a manifest PSSH, an HTTPS license URL, and request headers over Native
Messaging. Keys are returned only to the requesting extension process.
"""
import base64
import ipaddress
import json
import os
import re
import socket
import sys
from urllib.parse import urlsplit

MAX_PSSH_B64 = 256 * 1024
MAX_LICENSE_BYTES = 2 * 1024 * 1024
MAX_HEADERS = 40
TIMEOUT = (8, 25)


def fail(message):
    print(json.dumps({"ok": False, "error": message}))
    raise SystemExit(0)


def main():
    try:
        request = json.load(sys.stdin)
        root = os.environ.get("LOCALAPPDATA")
        if not root:
            raise ValueError("LOCALAPPDATA is unavailable")
        config_path = os.path.join(root, "StudyStash", "PlayReady", "client.json")
        with open(config_path, "r", encoding="utf-8") as stream:
            config = json.load(stream)

        device_path = config.get("device_path")
        if not isinstance(device_path, str) or not os.path.isfile(device_path):
            raise ValueError("PlayReady device file is not installed")
        pssh_b64 = request.get("pssh")
        if not isinstance(pssh_b64, str) or not pssh_b64 or len(pssh_b64) > MAX_PSSH_B64:
            raise ValueError("A valid PlayReady PSSH box is required")
        try:
            base64.b64decode(pssh_b64, validate=True)
        except Exception:
            raise ValueError("PSSH must be valid base64")

        license_url = request.get("licenseUrl")
        parsed = urlsplit(license_url or "")
        host = (parsed.hostname or "").lower().rstrip(".")
        allowed = {str(x).lower().rstrip(".") for x in config.get("license_hosts", []) if isinstance(x, str)}
        if parsed.scheme != "https" or not host or host not in allowed:
            raise ValueError("License URL must use HTTPS and a host configured in the local PlayReady allowlist")
        if parsed.username or parsed.password or parsed.fragment or parsed.port not in (None, 443):
            raise ValueError("License URL contains unsupported authority, port, or fragment data")

        # Resolve and reject non-public destinations. The configured hostname
        # allowlist is the primary control; this check is an additional guard.
        for item in socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM):
            address = ipaddress.ip_address(item[4][0])
            if not address.is_global:
                raise ValueError("License host resolved to a non-public IP address")

        raw_headers = request.get("headers") or {}
        if not isinstance(raw_headers, dict) or len(raw_headers) > MAX_HEADERS:
            raise ValueError("Invalid license headers")
        headers = {"Content-Type": "text/xml; charset=UTF-8", "Accept": "text/xml, application/xml"}
        for name, value in raw_headers.items():
            if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9-]{1,80}", name):
                raise ValueError("Invalid license header name")
            if name.lower() in {"host", "content-length", "connection", "transfer-encoding"}:
                raise ValueError("Restricted license header")
            if not isinstance(value, str) or len(value) > 8192 or "\r" in value or "\n" in value:
                raise ValueError("Invalid license header value")
            headers[name] = value

        # Import only from the isolated venv that installed the upstream package.
        from pyplayready.cdm import Cdm
        from pyplayready.device import Device
        from pyplayready.system.pssh import PSSH
        from pyplayready.misc.revocation_list import RevocationList
        import requests

        device = Device.load(device_path)
        cdm = Cdm.from_device(device)
        session_id = cdm.open()
        try:
            pssh = PSSH(pssh_b64)
            if not pssh.wrm_headers:
                raise ValueError("PSSH does not contain a PlayReady WRM header")
            challenge = cdm.get_license_challenge(
                session_id, pssh.wrm_headers[0],
                rev_lists=RevocationList.SupportedListIds,
            )
            http = requests.Session()
            http.trust_env = False  # do not inherit proxy settings for credential-bearing license traffic
            response = http.post(
                license_url,
                headers=headers,
                data=challenge,
                timeout=TIMEOUT,
                allow_redirects=False,
                stream=True,
            )
            try:
                if response.is_redirect or response.is_permanent_redirect:
                    raise ValueError("License server redirects are not followed")
                response.raise_for_status()
                body = response.raw.read(MAX_LICENSE_BYTES + 1, decode_content=True)
                if len(body) > MAX_LICENSE_BYTES:
                    raise ValueError("License response exceeds the 2 MiB limit")
                if not body:
                    raise ValueError("License server returned an empty response")
                cdm.parse_license(session_id, body.decode("utf-8-sig"))
                def key_field_hex(value, field_name):
                    """Normalize pyplayready key fields across bytes and string APIs."""
                    hex_value = getattr(value, "hex", None)
                    if callable(hex_value):
                        normalized = hex_value()
                    elif isinstance(hex_value, str):
                        normalized = hex_value
                    elif isinstance(value, (bytes, bytearray, memoryview)):
                        normalized = bytes(value).hex()
                    elif isinstance(value, str):
                        normalized = value
                    else:
                        raise TypeError(f"Unsupported PlayReady {field_name} type")

                    normalized = normalized.replace("-", "").removeprefix("0x").lower()
                    if len(normalized) != 32 or not re.fullmatch(r"[0-9a-f]{32}", normalized):
                        raise ValueError(f"PlayReady {field_name} must be a 128-bit hexadecimal value")
                    return normalized

                keys = [
                    {
                        "kid": key_field_hex(key.key_id, "key ID"),
                        "key": key_field_hex(key.key, "content key"),
                    }
                    for key in cdm.get_keys(session_id)
                ]
                if not keys:
                    raise ValueError("License response contained no content keys")
                print(json.dumps({"ok": True, "keys": keys}))
            finally:
                response.close()
                http.close()
        finally:
            cdm.close(session_id)
    except SystemExit:
        raise
    except Exception as exc:
        # Never echo request headers, challenge bytes, license body, or keys.
        fail(str(exc)[:500])


if __name__ == "__main__":
    main()
