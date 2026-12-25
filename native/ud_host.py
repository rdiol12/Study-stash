"""Native messaging host for the Course Downloader Bridge extension.

Why this exists: a Chrome/Brave extension can only write beneath the browser's
download folder. chrome.downloads does the downloading (background, no tab),
then this host moves the finished tree anywhere on disk.

Deliberately does NOT move file bytes over the pipe. Native messaging is a
length-prefixed JSON channel; shipping a 300 MB video through it as base64
would be absurd. It receives paths and does filesystem work.

Protocol: each message is a 4-byte little-endian length followed by UTF-8 JSON.
Operations:
  {"op": "ping"}
  {"op": "list",  "path": "A:/"}                 -> subdirectories
  {"op": "scan",  "path": "A:/Courses"}          -> files + folders, a few levels deep
  {"op": "mkdir", "path": "A:/Courses/New"}
  {"op": "move",  "from": "...", "to": "..."}     -> merge-move a tree
  {"op": "update-check"} / {"op": "update-apply"} -> see updater.py
"""

import base64
import json
import os
import shutil
import subprocess
import struct
import sys
import time
import re
import urllib.error
import urllib.request

VERSION = "1.4.0"

# Open writers for streamed file writes, keyed by id. A connectNative port keeps
# one host process alive for the whole stream, so the handle persists here.
_WRITERS = {}

# Refuse to touch locations where a buggy caller could do real damage.
BLOCKED = [
    os.environ.get("SystemRoot", r"C:\Windows"),
    os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), ""),
    os.path.join(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"), ""),
    os.environ.get("ProgramData", r"C:\ProgramData"),
]


WORK_DIR_NAME = ".studystash-work"
_MPD_KID_RE = re.compile(r"default_KID\s*=\s*[\"']([0-9a-fA-F-]{32,36})[\"']")
_INSTALL_STEP_RE = re.compile(r"^@@STEP (\d+)/(\d+) (.+)$")
_FFMPEG_DURATION_RE =re.compile(r"Duration:\s*(\d+):(\d\d):(\d\d(?:\.\d+)?)")

# Progress is only sent when the request asked for it: a one-shot
# sendNativeMessage caller would take the first progress tick as its reply.
_PROGRESS = {"id": None, "on": False, "last": 0.0}


def emit_progress(force=False, **fields):
    if not _PROGRESS["on"]:
        return
    if not force:
        now = time.monotonic()
        if now - _PROGRESS["last"] < 0.5:
            return
        _PROGRESS["last"] = now
    try:
        send_message({"progress": True, "id": _PROGRESS["id"], **fields})
    except Exception:
        _PROGRESS["on"] = False


def _read_exactly(n):
    """Read exactly n bytes; a pipe read() can return fewer, which corrupted
    large (multi-MB) write-chunk messages and killed the host."""
    buf = bytearray()
    while len(buf) < n:
        chunk = sys.stdin.buffer.read(n - len(buf))
        if not chunk:
            return None  # EOF / pipe closed
        buf += chunk
    return bytes(buf)


def read_message():
    raw_len = _read_exactly(4)
    if raw_len is None:
        return None
    size = struct.unpack("<I", raw_len)[0]
    data = _read_exactly(size)
    if data is None:
        return None
    return json.loads(data.decode("utf-8"))


def send_message(payload):
    data = json.dumps(payload).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(data)))
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


def normalise(path):
    if not path:
        raise ValueError("path is required")
    full = os.path.abspath(os.path.normpath(str(path).replace("/", os.sep)))
    if not os.path.splitdrive(full)[0]:
        raise ValueError("path must be absolute, e.g. A:/Courses")
    lowered = full.lower()
    for blocked in BLOCKED:
        if blocked and lowered.startswith(str(blocked).lower().rstrip(os.sep) + os.sep):
            raise ValueError(f"refusing to touch a system location: {full}")
    return full


def parent_of(full):
    """Parent folder, or None at a drive root. dirname("C:") is "C:" (the
    drive's current folder), so going up from "C:\\" used to loop inside the
    drive instead of returning to the drive list."""
    drive, tail = os.path.splitdrive(full)
    if tail.strip(os.sep) == "":
        return None
    parent = os.path.dirname(full.rstrip(os.sep))
    return None if parent == full else parent


def op_list(msg):
    full = normalise(msg.get("path"))
    if not os.path.isdir(full):
        raise ValueError(f"not a directory: {full}")
    dirs = []
    with os.scandir(full) as it:
        for entry in it:
            try:
                if entry.is_dir() and not entry.name.startswith("$"):
                    dirs.append(entry.name)
            except OSError:
                continue
    return {
        "path": full,
        "parent": parent_of(full),
        "dirs": sorted(dirs, key=str.lower),
        "writable": os.access(full, os.W_OK),
    }


SCAN_MAX_DEPTH = 4       # library/course/section/sub/file
SCAN_MAX_ENTRIES = 50000  # a stray "C:/" as a library root must not hang the player
# Chrome drops host->browser messages over 1 MB, so stop well short of that.
SCAN_MAX_BYTES = 900_000


def op_scan(msg):
    """Walk a library folder for the offline player: every file and folder up to
    SCAN_MAX_DEPTH levels down, as paths relative to the folder. Names and sizes
    only -- the player reads the files itself over file://."""
    full = normalise(msg.get("path"))
    if not os.path.isdir(full):
        raise ValueError(f"not a directory: {full}")
    max_depth = min(int(msg.get("depth") or SCAN_MAX_DEPTH), SCAN_MAX_DEPTH)
    entries = []
    budget = [SCAN_MAX_BYTES]
    truncated = False

    def walk(path, rel, depth):
        nonlocal truncated
        try:
            with os.scandir(path) as it:
                items = list(it)
        except OSError:
            return
        for entry in items:
            if len(entries) >= SCAN_MAX_ENTRIES or budget[0] <= 0:
                truncated = True
                return
            if entry.name.startswith(("$", ".")):
                continue
            sub = f"{rel}/{entry.name}" if rel else entry.name
            budget[0] -= len(sub.encode("utf-8")) * 2 + 40  # JSON-escaped worst case
            try:
                if entry.is_dir():
                    entries.append({"rel": sub, "dir": True})
                    if depth < max_depth:
                        walk(entry.path, sub, depth + 1)
                elif entry.is_file():
                    entries.append({"rel": sub, "size": entry.stat().st_size})
            except OSError:
                continue

    walk(full, "", 1)
    return {"path": full, "entries": entries, "truncated": truncated}


def op_drives():
    out = []
    for letter in "ABCDEFGHIJKLMNOPQRSTUVWXYZ":
        root = f"{letter}:\\"
        if os.path.isdir(root):
            try:
                usage = shutil.disk_usage(root)
                out.append({"path": root, "free": usage.free, "total": usage.total})
            except OSError:
                out.append({"path": root, "free": None, "total": None})
    return {"drives": out}


def op_mkdir(msg):
    full = normalise(msg.get("path"))
    os.makedirs(full, exist_ok=True)
    return {"path": full}


def merge_move(src, dst):
    """Move src into dst, merging into existing folders and replacing files."""
    moved = 0
    if os.path.isfile(src):
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        if os.path.exists(dst):
            os.remove(dst)
        shutil.move(src, dst)
        return 1

    os.makedirs(dst, exist_ok=True)
    for name in os.listdir(src):
        moved += merge_move(os.path.join(src, name), os.path.join(dst, name))
    try:
        os.rmdir(src)
    except OSError:
        pass  # not empty because something failed; leave it for inspection
    return moved


def op_move(msg):
    src = normalise(msg.get("from"))
    dst = normalise(msg.get("to"))
    if not os.path.exists(src):
        raise ValueError(f"source does not exist: {src}")
    if dst == src or dst.lower().startswith(src.lower() + os.sep):
        raise ValueError("destination is inside the source")
    moved = merge_move(src, dst)
    return {"moved": moved, "from": src, "to": dst}


def op_exists(msg):
    """Report which of the given paths already exist as non-empty files, so the
    caller can skip re-downloading lectures that are already on disk."""
    paths = msg.get("paths")
    if paths is None:
        paths = [msg.get("path")] if msg.get("path") else []
    present = {}
    for p in paths:
        try:
            full = normalise(p)
            present[p] = os.path.getsize(full) if os.path.isfile(full) else False
        except Exception:
            present[p] = False
    return {"present": present}



# PlayReady local-service bridge. The secret is read from a per-user file created
# by playready-service.ps1; it is never sent to extension JavaScript.
_PLAYREADY_BASE = "http://127.0.0.1:7723"


def _playready_config():
    root = os.environ.get("LOCALAPPDATA")
    if not root:
        raise RuntimeError("LOCALAPPDATA is unavailable")
    path = os.path.join(root, "StudyStash", "PlayReady", "client.json")
    with open(path, "r", encoding="utf-8") as stream:
        config = json.load(stream)
    device = config.get("device")
    secret = config.get("secret")
    if not isinstance(device, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,100}", device):
        raise RuntimeError("PlayReady device configuration is invalid")
    if not isinstance(secret, str) or not re.fullmatch(r"[A-Za-z0-9_-]{32,100}", secret):
        raise RuntimeError("PlayReady local-service secret is invalid")
    return device, secret


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _playready_request(path, secret=None):
    if not path.startswith("/") or "://" in path or "\\" in path:
        raise ValueError("invalid PlayReady route")
    headers = {"Accept": "application/json"}
    if secret:
        headers["X-Secret-Key"] = secret
    request = urllib.request.Request(_PLAYREADY_BASE + path, headers=headers, method="GET")
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(request, timeout=4) as response:
            raw = response.read(65536)
            return json.loads(raw.decode("utf-8")) if raw else {}
    except urllib.error.HTTPError as exc:
        detail = exc.read(4096).decode("utf-8", "replace")
        try:
            payload = json.loads(detail)
            detail = payload.get("message") or detail
        except Exception:
            pass
        raise RuntimeError("pyplayready HTTP " + str(exc.code) + ": " + detail)


def op_playready_install(msg):
    """Install the user-selected PRD locally, bootstrap pyplayready, and start its service."""
    root = os.environ.get("LOCALAPPDATA")
    if not root:
        raise RuntimeError("LOCALAPPDATA is unavailable")
    original_name = msg.get("name")
    encoded = msg.get("prdBase64")
    if not isinstance(original_name, str) or not original_name.strip() or len(original_name) > 255:
        raise ValueError("A source filename is required")
    # Filename and extension are informational only. Device.load() in the
    # upstream pyplayready package validates the actual file contents.
    stem = os.path.splitext(os.path.basename(original_name.replace("\\\\", "/")))[0]
    stem = re.sub(r"[^A-Za-z0-9_.-]+", "_", stem).strip("._-")[:80] or "device"
    name = stem + ".prd"
    if not isinstance(encoded, str) or len(encoded) > 700 * 1024:
        raise ValueError("PRD payload is missing or exceeds the 512 KiB setup limit")
    try:
        device_bytes = base64.b64decode(encoded, validate=True)
    except Exception:
        raise ValueError("PRD payload is not valid base64")
    if len(device_bytes) < 1 or len(device_bytes) > 512 * 1024:
        raise ValueError("PRD payload is empty or exceeds the 512 KiB setup limit")

    app_root = os.path.join(root, "StudyStash", "PlayReady")
    devices = os.path.join(app_root, "devices")
    os.makedirs(devices, exist_ok=True)
    device_path = os.path.join(devices, name)
    temp_path = device_path + ".tmp"
    with open(temp_path, "wb") as stream:
        stream.write(device_bytes)
    os.replace(temp_path, device_path)

    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "playready-service.ps1")
    if not os.path.isfile(script):
        raise RuntimeError("PlayReady setup script is missing from the installed extension folder")
    powershell = shutil.which("powershell.exe") or shutil.which("powershell")
    if not powershell:
        raise RuntimeError("Windows PowerShell was not found")
    hosts = msg.get("licenseHosts") or []
    if not isinstance(hosts, list) or len(hosts) > 20:
        raise ValueError("License host allowlist must be a list of at most 20 hostnames")
    clean_hosts = []
    for host in hosts:
        if not isinstance(host, str) or len(host) > 253 or not re.fullmatch(r"(?=.{1,253}$)[A-Za-z0-9.-]+", host):
            raise ValueError("Invalid license host allowlist entry")
        labels = host.rstrip(".").split(".")
        if any(not label or len(label) > 63 or label.startswith("-") or label.endswith("-") for label in labels):
            raise ValueError("Invalid license host allowlist entry")
        clean_hosts.append(host.rstrip(".").lower())
    command = [
        powershell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-File", script, "-Action", "Install", "-DevicePath", device_path,
    ]
    if clean_hosts:
        command.extend(["-LicenseHost"] + clean_hosts)
    import threading
    proc = subprocess.Popen(
        command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, encoding="utf-8", errors="replace",
        cwd=os.path.dirname(script),
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    timed_out = []

    def on_timeout():
        timed_out.append(True)
        proc.kill()

    killer = threading.Timer(900, on_timeout)
    killer.start()
    tail = []

    def pump_output():
        for raw in proc.stdout:
            line = raw.strip()
            if not line:
                continue
            step = _INSTALL_STEP_RE.match(line)
            if step:
                emit_progress(force=True, step=int(step.group(1)), total=int(step.group(2)), label=step.group(3))
            else:
                tail.append(line)
                del tail[:-40]
                emit_progress(force=True, line=line[:500])

    # The service the installer starts can keep the pipe open after PowerShell
    # exits, so wait on the process, not on end-of-output.
    reader = threading.Thread(target=pump_output, daemon=True)
    reader.start()
    try:
        code = proc.wait()
    finally:
        killer.cancel()
    reader.join(timeout=5)
    if timed_out:
        raise RuntimeError("PlayReady installation timed out after 15 minutes")
    if code != 0:
        detail = "\n".join(tail).strip() or "PowerShell setup failed"
        raise RuntimeError("PlayReady setup failed: " + detail[-1800:])
    return {
        "installed": True,
        "started": True,
        "device": name,
        "deviceBytes": len(device_bytes),
        # The installer exits successfully only after Device.load() parsed
        # the complete file and reported valid device metadata.
        "deviceValidated": True,
        "message": "pyplayready validated the device file, installed the environment, and started the local service",
    }


def op_playready_start(msg):
    """Start an already-installed local pyplayready service without reinstalling packages."""
    root = os.environ.get("LOCALAPPDATA")
    if not root:
        raise RuntimeError("LOCALAPPDATA is unavailable")
    app_root = os.path.join(root, "StudyStash", "PlayReady")
    if not os.path.isfile(os.path.join(app_root, "client.json")):
        return {"started": False, "configured": False, "message": "PlayReady has not been installed"}
    if not os.path.isfile(os.path.join(app_root, ".venv", "Scripts", "python.exe")):
        return {"started": False, "configured": True, "message": "PlayReady environment needs repair"}
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "playready-service.ps1")
    powershell = shutil.which("powershell.exe") or shutil.which("powershell")
    if not os.path.isfile(script) or not powershell:
        raise RuntimeError("PlayReady startup prerequisites are missing")
    try:
        result = subprocess.run(
            [powershell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
             "-File", script, "-Action", "Start"],
            capture_output=True, text=True, timeout=45,
            cwd=os.path.dirname(script),
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except subprocess.TimeoutExpired:
        raise RuntimeError("Starting the PlayReady service timed out")
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "service start failed").strip()
        raise RuntimeError("PlayReady start failed: " + detail[-1200:])
    return {"started": True, "message": "pyplayready service is running"}


def _auto_select_playready_device(app_root, python):
    """Adopt the newest valid PRD dropped into the private devices folder."""
    devices = os.path.join(app_root, "devices")
    config_path = os.path.join(app_root, "client.json")
    if not os.path.isdir(devices) or not os.path.isfile(python) or not os.path.isfile(config_path):
        return None
    try:
        with open(config_path, "r", encoding="utf-8") as stream:
            config = json.load(stream)
        candidates = sorted(
            (entry for entry in os.scandir(devices)
             if entry.is_file() and not entry.name.lower().endswith(".tmp")
             and 0 < entry.stat().st_size <= 512 * 1024),
            key=lambda entry: entry.stat().st_mtime,
            reverse=True,
        )
        for entry in candidates:
            candidate = os.path.realpath(entry.path)
            try:
                check = subprocess.run(
                    [python, "-c",
                     "import sys; from pyplayready.device import Device; d=Device.load(sys.argv[1]); print(d.get_name())",
                     candidate],
                    capture_output=True, text=True, timeout=20,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                if check.returncode != 0:
                    continue
                # The source filename/extension is not part of PRD validity.
                # Derive a safe API device identifier from its stem only.
                name = re.sub(r"[^A-Za-z0-9_.-]+", "_", os.path.splitext(entry.name)[0]).strip("._-")[:80] or "device"
                if os.path.realpath(config.get("device_path") or "") != candidate:
                    config["device"] = name
                    config["device_path"] = candidate
                    temp = config_path + ".tmp"
                    with open(temp, "w", encoding="utf-8") as stream:
                        json.dump(config, stream)
                    os.replace(temp, config_path)
                return name
            except Exception:
                continue
    except Exception:
        return None
    return None


def op_playready_status(msg):
    root = os.environ.get("LOCALAPPDATA") or ""
    app_root = os.path.join(root, "StudyStash", "PlayReady")
    python = os.path.join(app_root, ".venv", "Scripts", "python.exe")
    device_present = False
    device_name = None
    try:
        config_path = os.path.join(app_root, "client.json")
        with open(config_path, "r", encoding="utf-8") as stream:
            config = json.load(stream)
        device_name = config.get("device")
        device_path = config.get("device_path")
        device_present = bool(device_path and os.path.isfile(device_path))
    except Exception:
        pass
    package_installed = False
    if os.path.isfile(python):
        try:
            check = subprocess.run(
                [python, "-c", "import pyplayready"],
                capture_output=True, timeout=10,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            package_installed = check.returncode == 0
        except Exception:
            pass

    # Automatically adopt the newest valid PRD copied into PlayReady\\devices.
    if package_installed:
        adopted = _auto_select_playready_device(app_root, python)
        if adopted:
            device_name = adopted
            try:
                with open(os.path.join(app_root, "client.json"), "r", encoding="utf-8") as stream:
                    device_path = json.load(stream).get("device_path")
                device_present = bool(device_path and os.path.isfile(device_path))
            except Exception:
                pass

    # Validate the complete locally stored device file with upstream pyplayready.
    # Return only public device metadata; never expose or copy credential material.
    device_validated = False
    validated_device_name = None
    security_level = None
    validation_error = None
    if package_installed and device_present and device_path:
        try:
            expected_dir = os.path.realpath(os.path.join(app_root, "devices"))
            resolved_device = os.path.realpath(device_path)
            if os.path.commonpath([expected_dir, resolved_device]) != expected_dir:
                raise RuntimeError("Configured device path is outside the private devices directory")
            validation_code = (
                "import json,sys; from pyplayready.device import Device; "
                "d=Device.load(sys.argv[1]); "
                "print(json.dumps({'name': d.get_name(), 'securityLevel': d.security_level}))"
            )
            validation = subprocess.run(
                [python, "-c", validation_code, resolved_device],
                capture_output=True, text=True, timeout=20,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            if validation.returncode != 0:
                detail = (validation.stderr or validation.stdout or "Device.load failed").strip()
                validation_error = detail[-800:]
            else:
                parsed = json.loads(validation.stdout.strip().splitlines()[-1])
                validated_device_name = parsed.get("name")
                security_level = parsed.get("securityLevel")
                # Device.load() succeeding is the validation result. Security
                # level is informational metadata and may be absent in some builds.
                device_validated = isinstance(validated_device_name, str) and bool(validated_device_name.strip())
                if not device_validated:
                    validation_error = "pyplayready parsed the file but returned no device name"
        except Exception as exc:
            validation_error = str(exc)[:800]

    try:
        health = _playready_request("/")
        available = health.get("message") == "OK"
        return {
            "available": available, "configured": device_present,
            "device": device_name, "pythonInstalled": os.path.isfile(python),
            "packageInstalled": package_installed, "deviceInstalled": device_present,
            "deviceValidated": device_validated, "validatedDeviceName": validated_device_name,
            "securityLevel": security_level, "validationError": validation_error,
        }
    except Exception as exc:
        return {
            "available": False, "configured": device_present,
            "device": device_name, "pythonInstalled": os.path.isfile(python),
            "packageInstalled": package_installed, "deviceInstalled": device_present,
            "deviceValidated": device_validated, "validatedDeviceName": validated_device_name,
            "securityLevel": security_level, "validationError": validation_error,
            "error": str(exc),
        }


def op_playready_open(msg):
    device, secret = _playready_config()
    payload = _playready_request("/" + device + "/open", secret)
    data = payload.get("data") if isinstance(payload, dict) else None
    session_id = data.get("session_id") if isinstance(data, dict) else None
    if payload.get("message") != "Success" or not isinstance(session_id, str) or not re.fullmatch(r"[0-9a-fA-F]{32,64}", session_id):
        raise RuntimeError("pyplayready returned an invalid open-session response")
    return {"sessionId": session_id, "device": data.get("device") or {}}



def op_playready_license(msg):
    """Run one authorized PlayReady license transaction in the isolated venv."""
    root = os.environ.get("LOCALAPPDATA")
    if not root:
        raise RuntimeError("LOCALAPPDATA is unavailable")
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "playready_license.py")
    python = os.path.join(root, "StudyStash", "PlayReady", ".venv", "Scripts", "python.exe")
    if not os.path.isfile(script) or not os.path.isfile(python):
        raise RuntimeError("PlayReady helper is not installed; run the PlayReady setup script")
    pssh = msg.get("pssh")
    license_url = msg.get("licenseUrl")
    headers = msg.get("headers") or {}
    if not isinstance(pssh, str) or len(pssh) > 256 * 1024:
        raise ValueError("invalid PlayReady PSSH")
    if not isinstance(license_url, str) or len(license_url) > 4096:
        raise ValueError("invalid PlayReady license URL")
    if not isinstance(headers, dict) or len(headers) > 40:
        raise ValueError("invalid PlayReady license headers")
    payload = json.dumps({"pssh": pssh, "licenseUrl": license_url, "headers": headers})
    try:
        result = subprocess.run(
            [python, script], input=payload, text=True, capture_output=True,
            timeout=50, cwd=os.path.dirname(script),
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except subprocess.TimeoutExpired:
        raise RuntimeError("PlayReady license transaction timed out")
    if result.returncode != 0:
        raise RuntimeError("PlayReady helper process failed")
    try:
        response = json.loads(result.stdout)
    except Exception:
        raise RuntimeError("PlayReady helper returned an invalid response")
    if not isinstance(response, dict) or response.get("ok") is not True:
        detail = response.get("error", "license request failed") if isinstance(response, dict) else "license request failed"
        raise RuntimeError("PlayReady: " + str(detail)[:500])
    key_count = response.get("keyCount")
    if not isinstance(key_count, int) or isinstance(key_count, bool) or not 1 <= key_count <= 64:
        raise RuntimeError("PlayReady license response did not confirm a valid key-record count")
    # Persist normalized KID->key pairs locally for offline decryption; never relay keys to the extension.
    keys = response.get("keys")
    saved_count = 0
    if isinstance(keys, dict) and keys:
        keys_path = os.path.join(root, "StudyStash", "PlayReady", "keys.json")
        os.makedirs(os.path.dirname(keys_path), exist_ok=True)
        existing = {}
        if os.path.isfile(keys_path):
            try:
                with open(keys_path, "r", encoding="utf-8") as stream:
                    loaded = json.load(stream)
                    if isinstance(loaded, dict):
                        existing = loaded
            except Exception:
                existing = {}
        for k, v in keys.items():
            if isinstance(k, str) and isinstance(v, str):
                nk = k.lower().replace("-", "").strip()
                nv = v.lower().replace("-", "").strip()
                if len(nk) == 32 and len(nv) == 32:
                    existing[nk] = nv
        tmp_keys = keys_path + ".tmp"
        with open(tmp_keys, "w", encoding="utf-8") as stream:
            json.dump(existing, stream, indent=2, sort_keys=True)
        os.replace(tmp_keys, keys_path)
        saved_count = len(existing)
    return {"accepted": True, "keyCount": key_count, "savedKeyCount": saved_count}


def op_playready_decrypt(msg):
    """Run playready_decryptor.py on a local folder using the saved PlayReady key store."""
    root = os.environ.get("LOCALAPPDATA")
    if not root:
        raise RuntimeError("LOCALAPPDATA is unavailable")
    videos_dir = msg.get("videosDir")
    out_dir = msg.get("outDir") or videos_dir
    if not isinstance(videos_dir, str) or not os.path.isdir(videos_dir):
        raise ValueError("videosDir must be an existing directory")
    if not isinstance(out_dir, str) or not out_dir.strip():
        raise ValueError("outDir must be a non-empty directory path")

    keys_path = os.path.join(root, "StudyStash", "PlayReady", "keys.json")
    if not os.path.isfile(keys_path):
        raise RuntimeError("No saved PlayReady keys found at " + keys_path)

    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if repo_root not in sys.path:
        sys.path.insert(0, repo_root)
    from pathlib import Path
    import playready_decryptor as pd

    results = pd.decrypt_videos_strict(
        videos_dir=Path(videos_dir),
        out_dir=Path(out_dir),
        key_source=Path(keys_path).read_text(encoding="utf-8"),
        mp4decrypt_bin=pd.resolve_tool("mp4decrypt"),
        mp4info_bin=pd.resolve_tool("mp4info"),
        ffprobe_bin=pd.resolve_tool("ffprobe"),
        resume=bool(msg.get("resume", True)),
    )
    return {
        "ok": True,
        "count": len(results),
        "results": [
            {
                "source": str(r.source),
                "status": r.status,
                "output": str(r.output) if r.output else None,
                "errorCode": r.error_code,
                "detail": r.detail,
            }
            for r in results
        ],
    }


def _ensure_playready_keys(keys_path, pssh_b64, license_url, headers):
    """Acquire PlayReady keys via the pyplayready CDM and save them to keys_path.

    Called automatically when keys.json is missing or stale and a PSSH +
    license URL are available (e.g. extracted from an MPD manifest).
    """
    if not pssh_b64 or not license_url:
        return False
    try:
        result = op_playready_license({
            "pssh": pssh_b64,
            "licenseUrl": license_url,
            "headers": headers or {},
        })
        return result.get("accepted") is True
    except Exception as exc:
        _ensure_playready_keys._last_error = str(exc)
        return False


def _decryptor():
    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if repo_root not in sys.path:
        sys.path.insert(0, repo_root)
    import playready_decryptor
    return playready_decryptor


def _stream_work_dir(out_dir, stream_url):
    """A private scratch folder for one stream, so nothing of the user's is ever in it."""
    import hashlib
    from urllib.parse import urlparse
    parts = urlparse(stream_url)
    tag = hashlib.sha256((parts.netloc + parts.path).encode("utf-8")).hexdigest()[:16]
    return os.path.join(out_dir, WORK_DIR_NAME, tag)


def _cleanup_work_dir(work_dir):
    work_dir = os.path.normpath(str(work_dir))
    parent = os.path.dirname(work_dir)
    if os.path.basename(parent) != WORK_DIR_NAME:
        return
    shutil.rmtree(work_dir, ignore_errors=True)
    try:
        os.rmdir(parent)
    except OSError:
        pass


def _stored_kids(pd, keys_path):
    try:
        with open(keys_path, "r", encoding="utf-8") as stream:
            return set(pd.parse_keys(stream.read()))
    except Exception:
        return set()


def _manifest_kids(mpd_xml):
    return {k.replace("-", "").lower() for k in _MPD_KID_RE.findall(mpd_xml)}


def op_playready_download_and_decrypt(msg):
    """End-to-end: download a DASH/HLS/MP4 stream URL and decrypt it with saved PlayReady keys.

    When the stream is an MPD manifest, the PlayReady PSSH and license URL are
    extracted from its ContentProtection elements.  A license is acquired
    automatically whenever the key store lacks a key the content needs, so the
    caller does not need to run a separate license step.
    """
    root = os.environ.get("LOCALAPPDATA")
    if not root:
        raise RuntimeError("LOCALAPPDATA is unavailable")
    stream_url = msg.get("streamUrl")
    out_dir = msg.get("outDir")
    filename = msg.get("filename") or "video.mp4"
    headers = msg.get("headers") or {}
    license_url = msg.get("licenseUrl") or None
    if not isinstance(stream_url, str) or not stream_url.startswith(("http://", "https://")):
        raise ValueError("streamUrl must be an HTTP(S) URL")
    if not out_dir or not isinstance(out_dir, str) or not out_dir.strip():
        out_dir = os.path.join(os.path.expanduser("~"), "Videos", "StudyStash")
    os.makedirs(out_dir, exist_ok=True)
    if not isinstance(headers, dict):
        raise ValueError("headers must be an object")

    keys_path = os.path.join(root, "StudyStash", "PlayReady", "keys.json")

    from pathlib import Path
    pd = _decryptor()

    resume = bool(msg.get("resume", True))
    work_dir = Path(_stream_work_dir(out_dir, stream_url))
    safe_name = re.sub(r'[\\/:*?"<>|]+', "_", str(filename)).strip() or "video.mp4"
    if not safe_name.lower().endswith(".mp4"):
        safe_name += ".mp4"

    license_source = {"pssh": msg.get("pssh") or None, "url": license_url, "tried": False}
    _ensure_playready_keys._last_error = None

    def license_note():
        err = getattr(_ensure_playready_keys, "_last_error", None)
        return f"; license request failed: {err}" if err else ""

    def acquire_keys():
        if license_source["tried"] or not license_source["pssh"] or not license_source["url"]:
            return False
        license_source["tried"] = True
        emit_progress(force=True, stage="acquiring keys")
        return _ensure_playready_keys(keys_path, license_source["pssh"], license_source["url"], headers)

    def read_keys():
        return Path(keys_path).read_text(encoding="utf-8")

    if stream_url.lower().split("?", 1)[0].endswith(".mpd"):
        import urllib.request as _ur
        req = _ur.Request(stream_url, headers=dict(headers or {}), method="GET")
        with _ur.urlopen(req, timeout=30) as resp:
            mpd_xml = resp.read().decode("utf-8", errors="replace")

        manifest_pssh = pd.extract_playready_pssh(mpd_xml)
        manifest_la = pd.extract_playready_la_url(mpd_xml)
        # Prefer the sniffer URL (license_url) when it targets the same host as the
        # manifest LA_URL — the sniffer URL carries session-specific query parameters
        # (e.g. CustomData2) that the bare manifest URL lacks.
        if license_url and manifest_la:
            from urllib.parse import urlparse
            sniffer_host = urlparse(license_url).hostname or ""
            manifest_host = urlparse(manifest_la).hostname or ""
            effective_license = license_url if sniffer_host == manifest_host else manifest_la
        else:
            effective_license = license_url or manifest_la
        license_source["pssh"] = manifest_pssh
        license_source["url"] = effective_license

        have = _stored_kids(pd, keys_path)
        if not have or not _manifest_kids(mpd_xml) <= have:
            acquire_keys()

        if not os.path.isfile(keys_path):
            detail = getattr(_ensure_playready_keys, "_last_error", None)
            raise RuntimeError(
                "No PlayReady keys available. "
                + ("Manifest had no PlayReady PSSH — provide PSSH and license URL manually." if not manifest_pssh
                   else ("license server " + detail if detail else "Could not acquire keys — check the license URL and PlayReady CDM setup."))
            )

        def on_segments(done, total, nbytes):
            emit_progress(
                stage="downloading",
                percent=round(90 * done / total) if total else 0,
                segDone=done, segTotal=total, bytes=nbytes,
            )

        mpd_out = work_dir / "_mpd_assembled"
        dec_dir = work_dir / "decrypted"
        track_entries = pd.download_selected_mpd_tracks(
            mpd_url=stream_url,
            work_dir=work_dir,
            out_dir=mpd_out,
            headers=headers,
            progress=on_segments,
        )
        role_by_stem = {Path(e["path"]).stem: e["role"] for e in track_entries if e.get("ok") and e.get("path")}
        assembled_ok = [e["path"] for e in track_entries if e.get("ok") and e.get("path")]
        if not assembled_ok:
            last_err = track_entries[-1] if track_entries else {"errorCode": "NO_MPD_TRACKS", "detail": "no MPD tracks assembled"}
            return {
                "ok": False,
                "source": stream_url,
                "status": "download_failed",
                "output": None,
                "errorCode": last_err.get("errorCode"),
                "detail": last_err.get("detail"),
            }

        def decrypt():
            return pd.decrypt_videos_strict(
                videos_dir=mpd_out,
                out_dir=dec_dir,
                key_source=read_keys(),
                mp4decrypt_bin=pd.resolve_tool("mp4decrypt"),
                mp4info_bin=pd.resolve_tool("mp4info"),
                ffprobe_bin=pd.resolve_tool("ffprobe"),
                resume=resume,
            )

        emit_progress(force=True, stage="decrypting", percent=92)
        dec_results = decrypt()
        if any(r.status == "skipped_missing_keys" for r in dec_results) and acquire_keys():
            emit_progress(force=True, stage="decrypting", percent=92)
            dec_results = decrypt()

        verified_by_role: dict[str, Path] = {}
        for r in dec_results:
            if r.status == "decrypted" and r.output:
                d_ok, _, _ = pd.verify_decode(r.output, ffmpeg_bin=pd.resolve_tool("ffmpeg"))
                if d_ok:
                    role = role_by_stem.get(r.output.stem, r.output.stem)
                    verified_by_role[role] = r.output

        video_path = verified_by_role.get("video")
        audio_path = verified_by_role.get("audio")
        muxed_path = None
        duration_ok = True
        if video_path and audio_path:
            emit_progress(force=True, stage="muxing", percent=96)
            mux_target = Path(out_dir) / safe_name
            m_ok, _, _ = pd.mux_audio_video_mp4(video_path, audio_path, mux_target)
            if m_ok:
                d_ok, _, _ = pd.verify_decode(mux_target, ffmpeg_bin=pd.resolve_tool("ffmpeg"))
                v_dur = pd.probe_duration_seconds(video_path)
                m_dur = pd.probe_duration_seconds(mux_target)
                if v_dur is not None and m_dur is not None and m_dur + 1.0 < v_dur:
                    duration_ok = False
                if d_ok and duration_ok:
                    muxed_path = str(mux_target)
                else:
                    mux_target.unlink(missing_ok=True)

        final_outputs = [muxed_path] if muxed_path else []
        if not muxed_path:
            stem = safe_name[:-4]
            for role, src in verified_by_role.items():
                name = safe_name if len(verified_by_role) == 1 else f"{stem}.{role}.mp4"
                dest = Path(out_dir) / name
                os.replace(src, dest)
                final_outputs.append(str(dest))

        if final_outputs:
            _cleanup_work_dir(work_dir)

        missing = sorted({k for r in dec_results for k in r.missing_kids})
        detail = f"assembled {len(assembled_ok)} role(s), verified {len(verified_by_role)}"
        if missing:
            detail += f"; missing keys: {', '.join(missing)}" + license_note()
        return {
            "ok": bool(final_outputs),
            "source": stream_url,
            "status": "decrypted" if final_outputs else "decrypt_failed",
            "output": final_outputs[0] if final_outputs else None,
            "outputs": final_outputs,
            "durationVerified": duration_ok,
            "errorCode": None if final_outputs else "DECRYPT_FAILED",
            "detail": detail,
        }

    # Non-MPD stream (HLS / direct MP4)
    if not _stored_kids(pd, keys_path):
        acquire_keys()
    if not os.path.isfile(keys_path):
        raise RuntimeError("No saved PlayReady keys found — provide PSSH and license URL, or use an MPD stream")

    def run():
        emit_progress(force=True, stage="downloading")
        return pd.download_and_decrypt_stream(
            stream_url=stream_url,
            work_dir=work_dir,
            out_dir=Path(out_dir),
            filename=str(filename),
            key_source=read_keys(),
            headers=headers,
            resume=resume,
        )

    res = run()
    if res.status == "skipped_missing_keys" and acquire_keys():
        res = run()
    if res.status == "decrypted":
        _cleanup_work_dir(work_dir)
    return {
        "ok": res.status == "decrypted",
        "source": str(res.source),
        "status": res.status,
        "output": str(res.output) if res.output else None,
        "errorCode": res.error_code,
        "detail": (res.detail or "") + (license_note() if res.status == "skipped_missing_keys" else ""),
    }


def op_playready_test_license(msg):
    """Run the fixed Microsoft PlayReady test transaction; never return content keys."""
    root = os.environ.get("LOCALAPPDATA")
    if not root:
        raise RuntimeError("LOCALAPPDATA is unavailable")
    config_path = os.path.join(root, "StudyStash", "PlayReady", "client.json")
    with open(config_path, "r", encoding="utf-8") as stream:
        config = json.load(stream)
    hosts = config.get("license_hosts") or []
    if "test.playready.microsoft.com" not in hosts:
        config["license_hosts"] = list(hosts) + ["test.playready.microsoft.com"]
        temp = config_path + ".tmp"
        with open(temp, "w", encoding="utf-8") as stream:
            json.dump(config, stream)
        os.replace(temp, config_path)
    result = op_playready_license({
        "pssh": msg.get("pssh"),
        "licenseUrl": "https://test.playready.microsoft.com/service/rightsmanager.asmx?cfg=(persist:false,sl:2000)",
        "headers": {},
    })
    return {"accepted": result.get("accepted") is True,
            "keyCount": result.get("keyCount", 0),
            "licenseHost": "test.playready.microsoft.com"}


def op_playready_close(msg):
    device, secret = _playready_config()
    session_id = msg.get("sessionId")
    if not isinstance(session_id, str) or not re.fullmatch(r"[0-9a-fA-F]{32,64}", session_id):
        raise ValueError("invalid PlayReady session ID")
    payload = _playready_request("/" + device + "/close/" + session_id, secret)
    message = payload.get("message", "") if isinstance(payload, dict) else ""
    if not isinstance(message, str) or "Successfully closed Session" not in message:
        raise RuntimeError("pyplayready did not confirm session closure")
    return {"closed": True, "sessionId": session_id}

def _run_ffmpeg_with_progress(cmd, timeout):
    """Run ffmpeg, turning its -progress stream into emit_progress() ticks."""
    import threading

    proc = subprocess.Popen(
        cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, encoding="utf-8", errors="replace",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    state = {"duration": 0.0, "tail": []}

    def read_stderr():
        for line in proc.stderr:
            line = line.strip()
            if not line:
                continue
            if not state["duration"]:
                m = _FFMPEG_DURATION_RE.search(line)
                if m:
                    state["duration"] = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
            state["tail"] = (state["tail"] + [line])[-5:]

    reader = threading.Thread(target=read_stderr, daemon=True)
    reader.start()
    killer = threading.Timer(timeout, proc.kill)
    killer.start()
    try:
        seconds = 0.0
        nbytes = 0
        for line in proc.stdout:
            key, _, value = line.strip().partition("=")
            if key in ("out_time_us", "out_time_ms") and value.lstrip("-").isdigit():
                seconds = max(0.0, int(value) / 1_000_000)
            elif key == "total_size" and value.isdigit():
                nbytes = int(value)
            elif key == "progress":
                duration = state["duration"]
                fields = {"stage": "downloading", "bytes": nbytes}
                if duration > 0:
                    fields["percent"] = min(99, round(100 * seconds / duration))
                emit_progress(**fields)
        code = proc.wait()
    finally:
        killer.cancel()
    reader.join(timeout=5)
    return code, (state["tail"][-1] if state["tail"] else "")


def op_dash_download(msg):
    """Download a clear (non-DRM) DASH stream using ffmpeg."""
    from pathlib import Path
    pd = _decryptor()

    url = msg.get("url", "").strip()
    output = normalise(msg.get("output", ""))
    referer = msg.get("referer", "").strip()
    extra_headers = msg.get("headers", [])
    if not url:
        raise ValueError("no DASH URL provided")
    if not output:
        raise ValueError("no output path provided")

    os.makedirs(os.path.dirname(output), exist_ok=True)

    hdr_lines = []
    if referer:
        hdr_lines.append(f"Referer: {referer}")
    for h in (extra_headers or []):
        name = h.split(":", 1)[0].strip().lower()
        if name == "referer" and referer:
            continue
        hdr_lines.append(h)

    ff = pd.resolve_tool("ffmpeg")
    cmd = [ff, "-y", "-nostdin", "-nostats", "-progress", "pipe:1"]
    if hdr_lines:
        cmd += ["-headers", "\r\n".join(hdr_lines) + "\r\n"]
    cmd += ["-i", url, "-c", "copy", "-movflags", "+faststart", output]

    code, err = _run_ffmpeg_with_progress(cmd, timeout=30 * 60)
    if code != 0:
        raise RuntimeError(f"ffmpeg exited {code}: {err or 'ffmpeg failed'}")

    size = Path(output).stat().st_size if Path(output).exists() else 0
    return {"output": output, "size": size}


def _newest_with_ext(folder, ext, max_bytes):
    best = None
    try:
        for entry in os.scandir(folder):
            if not entry.is_file() or not entry.name.lower().endswith(ext):
                continue
            stat = entry.stat()
            if not 0 < stat.st_size <= max_bytes:
                continue
            if best is None or stat.st_mtime > best[1]:
                best = (entry, stat.st_mtime)
    except OSError:
        return None
    return best


def op_cdm_scan(msg):
    """Pick up device files dropped into extension/cdm by extension: the newest
    *.wvd is returned to the extension, the newest *.prd is staged for pyplayready."""
    root = os.environ.get("LOCALAPPDATA") or ""
    folder = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "extension", "cdm")
    out = {"folder": folder}

    wvd = _newest_with_ext(folder, ".wvd", 64 * 1024)
    if wvd:
        with open(wvd[0].path, "rb") as stream:
            out["wvd"] = {"name": wvd[0].name, "mtime": wvd[1],
                          "b64": base64.b64encode(stream.read()).decode("ascii")}

    prd = _newest_with_ext(folder, ".prd", 512 * 1024)
    if prd:
        with open(prd[0].path, "rb") as stream:
            data = stream.read()
        app_root = os.path.join(root, "StudyStash", "PlayReady")
        installed = bool(root) and os.path.isfile(os.path.join(app_root, "client.json")) and \
            os.path.isfile(os.path.join(app_root, ".venv", "Scripts", "python.exe"))
        info = {"name": prd[0].name, "mtime": prd[1], "installed": installed}
        if installed:
            # playready-status adopts the newest valid file in the devices folder
            devices = os.path.join(app_root, "devices")
            os.makedirs(devices, exist_ok=True)
            dest = os.path.join(devices, prd[0].name)
            same = False
            try:
                with open(dest, "rb") as stream:
                    same = stream.read() == data
            except OSError:
                pass
            if not same:
                with open(dest + ".tmp", "wb") as stream:
                    stream.write(data)
                os.replace(dest + ".tmp", dest)
            info["staged"] = True
        else:
            info["b64"] = base64.b64encode(data).decode("ascii")
        out["prd"] = info
    return out


HANDLERS = {
    "cdm-scan": op_cdm_scan,
    "ping": lambda msg: {"version": VERSION, "python": sys.version.split()[0]},
    "playready-status": op_playready_status,
    "playready-install": op_playready_install,
    "playready-start": op_playready_start,
    "playready-open": op_playready_open,
    "playready-close": op_playready_close,
    "playready-license": op_playready_license,
    "playready-test-license": op_playready_test_license,
    "playready-decrypt": op_playready_decrypt,
    "playready-download-and-decrypt": op_playready_download_and_decrypt,
    "list": op_list,
    "scan": op_scan,
    "drives": lambda msg: op_drives(),
    "mkdir": op_mkdir,
    "move": op_move,
    "exists": op_exists,
    "dash-download": op_dash_download,
    "write-begin": lambda msg: op_write_begin(msg),
    "write-chunk": lambda msg: op_write_chunk(msg),
    "write-end": lambda msg: op_write_end(msg),
}

# Self-update ops live beside this file. Guarded so a broken updater can never
# take file writing down with it.
try:
    import updater  # noqa: E402
    HANDLERS.update(updater.HANDLERS)
except Exception:
    pass


def op_write_begin(msg):
    """Open a file for a streamed write straight to its final location, so the
    video never goes through the browser's download folder (no Save As dialog)."""
    wid = msg.get("id")
    full = normalise(msg.get("path"))
    os.makedirs(os.path.dirname(full), exist_ok=True)
    if wid in _WRITERS:
        try:
            _WRITERS[wid]["f"].close()
        except Exception:
            pass
    _WRITERS[wid] = {"f": open(full, "wb"), "path": full, "bytes": 0}
    return {"path": full}


def op_write_chunk(msg):
    wid = msg.get("id")
    w = _WRITERS.get(wid)
    if not w:
        raise ValueError("no open writer for this id")
    data = base64.b64decode(msg.get("b64") or "")
    w["f"].write(data)
    w["bytes"] += len(data)
    return {"bytes": w["bytes"]}


def op_write_end(msg):
    wid = msg.get("id")
    w = _WRITERS.pop(wid, None)
    if not w:
        raise ValueError("no open writer for this id")
    w["f"].close()
    return {"path": w["path"], "bytes": w["bytes"]}


def main():
    while True:
        try:
            msg = read_message()
        except Exception as exc:
            send_message({"ok": False, "error": f"bad message: {exc}"})
            return
        if msg is None:
            return  # browser closed the pipe

        op = msg.get("op")
        handler = HANDLERS.get(op)
        if not handler:
            send_message({"ok": False, "id": msg.get("id"), "error": f"unknown op: {op}"})
            continue
        _PROGRESS.update(id=msg.get("id"), on=bool(msg.get("progress")), last=0.0)
        try:
            result = handler(msg)
            send_message({"ok": True, "id": msg.get("id"), **result})
        except Exception as exc:
            send_message({"ok": False, "id": msg.get("id"), "error": str(exc)})
        finally:
            _PROGRESS["on"] = False


if __name__ == "__main__":
    main()
