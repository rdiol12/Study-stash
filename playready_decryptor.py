from __future__ import annotations

from dataclasses import asdict, dataclass
import hashlib
import json
import os
import re
import subprocess
from pathlib import Path
import uuid

PAIR_RE = re.compile(
    r"([0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12})"
    r"\s*[:=,\s]\s*"
    r"([0-9a-fA-F]{32})"
)
KID_RE = re.compile(
    r"\b([0-9a-fA-F]{32}|[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})\b"
)
SPACED_KID_RE = re.compile(
    r"default_KID\s*=\s*\[((?:[0-9a-fA-F]{2}\s*){16})\]"
)


@dataclass
class DecryptResult:
    source: Path
    status: str  # "decrypted" | "skipped_no_kids" | "skipped_missing_keys" | "tool_missing" | "probe_failed" | "decrypt_failed" | "invalid_output"
    matched_kids: list[str]
    missing_kids: list[str]
    output: Path | None = None
    error_code: str | None = None
    detail: str = ""


@dataclass
class SidecarMetadata:
    source_sha256: str
    source_size: int
    kids: list[str]
    streams: list[str]
    encrypted_streams: int
    decryptor: str


def norm_hex(value: str) -> str:
    return value.lower().replace("-", "").strip()


def sha256_file(path: Path, chunk_size: int = 1024 * 1024) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(chunk_size):
            h.update(chunk)
    return h.hexdigest()


def sidecar_path_for(target: Path) -> Path:
    return target.with_name(f"{target.name}.meta.json")


def parse_keys(source: str | dict | list) -> dict[str, str]:
    keys: dict[str, str] = {}
    if isinstance(source, dict):
        top_kid = source.get("kid") or source.get("key_id")
        top_key = source.get("key") or source.get("clear_key")
        if top_kid and top_key:
            nk, nv = norm_hex(str(top_kid)), norm_hex(str(top_key))
            if len(nk) == 32 and len(nv) == 32:
                keys[nk] = nv
                return keys
        for k, v in source.items():
            if isinstance(v, dict):
                kid = v.get("kid") or v.get("key_id") or k
                key = v.get("key") or v.get("clear_key")
                if kid and key:
                    keys[norm_hex(str(kid))] = norm_hex(str(key))
            elif isinstance(v, str):
                nk, nv = norm_hex(str(k)), norm_hex(v)
                if len(nk) == 32 and len(nv) == 32:
                    keys[nk] = nv
        return keys
    if isinstance(source, list):
        for item in source:
            keys.update(parse_keys(item))
        return keys
    text = source.strip()
    if text.startswith(("{", "[")):
        try:
            return parse_keys(json.loads(text))
        except json.JSONDecodeError:
            pass
    for kid, key in PAIR_RE.findall(text):
        keys[norm_hex(kid)] = norm_hex(key)
    return keys


def save_keys_store(keys: dict[str, str], store_path: Path, merge: bool = True) -> dict[str, str]:
    merged: dict[str, str] = {}
    if merge and store_path.exists():
        merged = parse_keys(store_path.read_text(encoding="utf-8"))
    merged.update({norm_hex(k): norm_hex(v) for k, v in keys.items()})

    store_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = store_path.with_name(f"{store_path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    tmp_path.write_text(json.dumps(merged, indent=2, sort_keys=True), encoding="utf-8")
    try:
        os.chmod(tmp_path, 0o600)
    except OSError:
        pass
    os.replace(tmp_path, store_path)
    return merged


def _run_tool(cmd: list[str], timeout: float = 60.0) -> tuple[bool, str, str, str | None]:
    """Return (ok, stdout, stderr, error_code)."""
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False, timeout=timeout)
    except FileNotFoundError:
        return False, "", f"executable not found: {cmd[0]}", "ENOENT"
    except subprocess.TimeoutExpired:
        return False, "", f"command timed out after {timeout}s: {cmd[0]}", "TIMEOUT"
    except OSError as exc:
        return False, "", str(exc), "OS_ERROR"

    if proc.returncode != 0:
        err = proc.stderr.strip() or proc.stdout.strip() or f"exit code {proc.returncode}"
        return False, proc.stdout, err, f"EXIT_{proc.returncode}"
    return True, proc.stdout, proc.stderr, None


def infer_kids(mp4_path: Path, mp4info_bin: str = "mp4info") -> tuple[list[str], DecryptResult | None]:
    ok, stdout, detail, err_code = _run_tool([mp4info_bin, "--format", "text", "--verbose", str(mp4_path)])
    if not ok:
        status = "tool_missing" if err_code == "ENOENT" else "probe_failed"
        return [], DecryptResult(mp4_path, status, [], [], None, err_code, detail)

    found = [norm_hex(m) for m in KID_RE.findall(stdout)]
    for spaced in SPACED_KID_RE.findall(stdout):
        found.append(re.sub(r"\s+", "", spaced).lower())
    kids = list(dict.fromkeys(k for k in found if len(k) == 32))
    return kids, None


def probe_streams(path: Path, ffprobe_bin: str = "ffprobe") -> tuple[bool, list[str], int, str | None, str]:
    if not path.exists() or path.stat().st_size == 0:
        return False, [], 0, "EMPTY_FILE", "output missing or empty"

    ok, stdout, detail, err_code = _run_tool([
        ffprobe_bin, "-v", "error", "-show_streams", "-of", "json", str(path),
    ])
    if not ok:
        return False, [], 0, err_code, detail

    try:
        payload = json.loads(stdout)
    except json.JSONDecodeError as exc:
        return False, [], 0, "BAD_PROBE_JSON", str(exc)

    streams = payload.get("streams") or []
    if not streams:
        return False, [], 0, "NO_STREAMS", "ffprobe reported no streams"

    codecs: list[str] = []
    encrypted_count = 0
    for stream in streams:
        codec_type = stream.get("codec_type") or "unknown"
        codec_name = stream.get("codec_name") or "unknown"
        codecs.append(f"{codec_type}:{codec_name}")

        disposition = stream.get("disposition") or {}
        tags = stream.get("tags") or {}
        if (
            disposition.get("encryption")
            or any("encrypt" in str(k).lower() or "crypt" in str(k).lower() for k in tags)
            or "enc" in str(codec_name).lower()
        ):
            encrypted_count += 1

    return True, codecs, encrypted_count, None, ",".join(codecs)


def _load_valid_sidecar(
    target: Path,
    source_sha256: str,
    expected_kids: list[str],
    decryptor_bin: str,
) -> SidecarMetadata | None:
    meta_path = sidecar_path_for(target)
    if not meta_path.exists():
        return None
    try:
        data = json.loads(meta_path.read_text(encoding="utf-8"))
        meta = SidecarMetadata(**data)
    except (OSError, json.JSONDecodeError, TypeError):
        return None

    if (
        meta.source_sha256 != source_sha256
        or sorted(meta.kids) != sorted(expected_kids)
        or meta.decryptor != decryptor_bin
        or meta.encrypted_streams != 0
    ):
        return None
    return meta


def _write_sidecar(target: Path, meta: SidecarMetadata) -> None:
    meta_path = sidecar_path_for(target)
    tmp_meta = meta_path.with_name(f"{meta_path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    tmp_meta.write_text(json.dumps(asdict(meta), indent=2), encoding="utf-8")
    os.replace(tmp_meta, meta_path)


def decrypt_videos_strict(
    videos_dir: Path,
    out_dir: Path,
    key_source: str | dict | list,
    mp4decrypt_bin: str = "mp4decrypt",
    mp4info_bin: str = "mp4info",
    ffprobe_bin: str = "ffprobe",
    resume: bool = True,
) -> list[DecryptResult]:
    keys = parse_keys(key_source)
    if not keys:
        raise ValueError("No valid 32-hex KID:KEY pairs found")

    out_dir.mkdir(parents=True, exist_ok=True)
    results: list[DecryptResult] = []

    for mp4_path in sorted(videos_dir.rglob("*.mp4")):
        rel = mp4_path.relative_to(videos_dir)
        target = out_dir / rel
        target.parent.mkdir(parents=True, exist_ok=True)

        kids, infer_err = infer_kids(mp4_path, mp4info_bin=mp4info_bin)
        if infer_err is not None:
            results.append(infer_err)
            continue
        if not kids:
            results.append(DecryptResult(mp4_path, "skipped_no_kids", [], [], None, "NO_KIDS", "no KIDs found in mp4info"))
            continue

        matched = [k for k in kids if k in keys]
        missing = [k for k in kids if k not in keys]
        if missing:
            results.append(
                DecryptResult(mp4_path, "skipped_missing_keys", matched, missing, None, "MISSING_KEYS", f"missing keys: {', '.join(missing)}")
            )
            continue

        try:
            source_sha = sha256_file(mp4_path)
        except OSError as exc:
            results.append(DecryptResult(mp4_path, "probe_failed", matched, [], None, "SOURCE_READ_ERROR", str(exc)))
            continue

        if resume and target.exists():
            sidecar = _load_valid_sidecar(target, source_sha, matched, mp4decrypt_bin)
            if sidecar is not None:
                ok, codecs, enc_count, _, detail = probe_streams(target, ffprobe_bin=ffprobe_bin)
                if ok and enc_count == 0:
                    results.append(DecryptResult(mp4_path, "decrypted", matched, [], target, None, f"resumed ({detail})"))
                    continue

        key_args = [arg for kid in matched for arg in ("--key", f"{kid}:{keys[kid]}")]
        tmp_target = target.with_name(f"{target.name}.{os.getpid()}.tmp")

        ok, _, detail, err_code = _run_tool([mp4decrypt_bin, *key_args, str(mp4_path), str(tmp_target)])
        if not ok:
            tmp_target.unlink(missing_ok=True)
            status = "tool_missing" if err_code == "ENOENT" else "decrypt_failed"
            results.append(DecryptResult(mp4_path, status, matched, [], None, err_code, detail))
            continue

        ok, codecs, enc_count, err_code, detail = probe_streams(tmp_target, ffprobe_bin=ffprobe_bin)
        if not ok or enc_count != 0:
            tmp_target.unlink(missing_ok=True)
            reason = detail if ok else f"{err_code}: {detail}"
            if enc_count != 0:
                reason = f"output still reports encrypted streams ({enc_count}): {detail}"
            results.append(DecryptResult(mp4_path, "invalid_output", matched, [], None, err_code or "STILL_ENCRYPTED", reason))
            continue

        os.replace(tmp_target, target)
        _write_sidecar(
            target,
            SidecarMetadata(
                source_sha256=source_sha,
                source_size=mp4_path.stat().st_size,
                kids=sorted(matched),
                streams=codecs,
                encrypted_streams=enc_count,
                decryptor=mp4decrypt_bin,
            ),
        )
        results.append(DecryptResult(mp4_path, "decrypted", matched, [], target, None, detail))

    return results


def decrypt_from_cdm_session(
    cdm: object,
    session_id: object,
    videos_dir: Path,
    out_dir: Path,
    key_store_path: Path,
    *,
    merge: bool = True,
    resume: bool = True,
) -> list[DecryptResult]:
    """Pull keys from the CDM session, persist them to JSON, and decrypt all videos."""
    keys: dict[str, str] = {}
    for entry in cdm.get_keys(session_id):  # type: ignore[attr-defined]
        kid = norm_hex(entry.key_id.hex() if isinstance(entry.key_id, (bytes, bytearray)) else str(entry.key_id))
        key = norm_hex(entry.key.hex() if isinstance(entry.key, (bytes, bytearray)) else str(entry.key))
        if len(kid) == 32 and len(key) == 32:
            keys[kid] = key

    store = save_keys_store(keys, key_store_path, merge=merge)
    return decrypt_videos_strict(videos_dir=videos_dir, out_dir=out_dir, key_source=store, resume=resume)

def resolve_tool(name: str) -> str:
    """Find a binary in %LOCALAPPDATA%\StudyStash\bin first, then fall back to PATH."""
    import shutil
    local_app = os.environ.get("LOCALAPPDATA")
    candidates = []
    if local_app:
        bin_dir = Path(local_app) / "StudyStash" / "bin"
        candidates.extend([bin_dir / f"{name}.exe", bin_dir / name])
    for cand in candidates:
        if cand.is_file():
            return str(cand)
    found = shutil.which(name)
    return found or name


def verify_decode(
    path: Path,
    ffmpeg_bin: str | None = None,
    seconds: int = 5,
    timeout: float = 60.0,
) -> tuple[bool, str | None, str]:
    """Run a short ffmpeg null-decode check to confirm the file actually decodes cleanly."""
    ff = ffmpeg_bin or resolve_tool("ffmpeg")
    cmd = [ff, "-v", "error", "-i", str(path)]
    if seconds and seconds > 0:
        cmd.extend(["-t", str(int(seconds))])
    cmd.extend(["-f", "null", "-"])
    ok, _, detail, err_code = _run_tool(cmd, timeout=timeout)
    if not ok:
        return False, err_code or "DECODE_FAILED", detail or "ffmpeg decode verification failed"
    return True, None, f"decoded {seconds}s cleanly"


def _headers_sha256(headers: dict[str, str] | None) -> str:
    canonical = json.dumps(headers or {}, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _download_meta_path(out_mp4: Path) -> Path:
    return out_mp4.with_name(f"{out_mp4.name}.dl.meta.json")


def download_stream_to_mp4(
    stream_url: str,
    out_mp4: Path,
    headers: dict[str, str] | None = None,
    ffmpeg_bin: str | None = None,
    timeout: float = 1800.0,
    resume: bool = True,
) -> tuple[bool, str, str | None]:
    """Download a DASH (.mpd) / HLS (.m3u8) / direct MP4 stream into a single MP4 file using ffmpeg.
    When resume=True, skips re-downloading only if out_mp4 matches stream_url, headers_sha256, size, and sha256.
    """
    headers_hash = _headers_sha256(headers)
    meta_path = _download_meta_path(out_mp4)
    if resume and out_mp4.exists() and out_mp4.stat().st_size > 0 and meta_path.exists():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            actual_size = out_mp4.stat().st_size
            expected_sha = meta.get("sha256")
            if (
                meta.get("stream_url") == stream_url
                and meta.get("headers_sha256") == headers_hash
                and meta.get("size") == actual_size
                and isinstance(expected_sha, str)
                and len(expected_sha) == 64
                and sha256_file(out_mp4) == expected_sha
            ):
                return True, str(out_mp4), None
        except (OSError, json.JSONDecodeError, TypeError):
            pass

    ff = ffmpeg_bin or resolve_tool("ffmpeg")
    out_mp4.parent.mkdir(parents=True, exist_ok=True)
    tmp_mp4 = out_mp4.with_name(f"{out_mp4.name}.{os.getpid()}.part.mp4")

    cmd = [ff, "-y", "-hide_banner", "-loglevel", "error"]
    if headers:
        header_blob = "".join(f"{k}: {v}\r\n" for k, v in headers.items() if "\r" not in str(v) and "\n" not in str(v))
        if header_blob:
            cmd.extend(["-headers", header_blob])
    cmd.extend(["-i", stream_url, "-c", "copy", "-movflags", "+faststart", str(tmp_mp4)])

    ok, _, detail, err_code = _run_tool(cmd, timeout=timeout)
    if not ok:
        tmp_mp4.unlink(missing_ok=True)
        return False, detail, err_code
    if not tmp_mp4.exists() or tmp_mp4.stat().st_size == 0:
        tmp_mp4.unlink(missing_ok=True)
        return False, "downloaded output file is empty", "EMPTY_FILE"
    os.replace(tmp_mp4, out_mp4)

    file_sha = sha256_file(out_mp4)
    tmp_meta = meta_path.with_name(f"{meta_path.name}.{os.getpid()}.tmp")
    tmp_meta.write_text(
        json.dumps(
            {
                "stream_url": stream_url,
                "headers_sha256": headers_hash,
                "size": out_mp4.stat().st_size,
                "sha256": file_sha,
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    os.replace(tmp_meta, meta_path)
    return True, str(out_mp4), None


def download_and_decrypt_stream(
    stream_url: str,
    work_dir: Path,
    out_dir: Path,
    filename: str,
    key_source: str | dict | list,
    headers: dict[str, str] | None = None,
    resume: bool = True,
) -> DecryptResult:
    """End-to-end: download stream URL -> MP4 -> strict KID-matched decryption -> ffprobe verify."""
    safe_name = re.sub(r'[\\/:*?"<>|]+', "_", filename).strip() or "video.mp4"
    if not safe_name.lower().endswith(".mp4"):
        safe_name += ".mp4"

    raw_dir = work_dir / "_raw"
    raw_dir.mkdir(parents=True, exist_ok=True)
    raw_mp4 = raw_dir / safe_name

    ok, detail, err_code = download_stream_to_mp4(stream_url, raw_mp4, headers=headers, resume=resume)
    if not ok:
        status = "tool_missing" if err_code == "ENOENT" else "download_failed"
        return DecryptResult(raw_mp4, status, [], [], None, err_code, detail)

    results = decrypt_videos_strict(
        videos_dir=raw_dir,
        out_dir=out_dir,
        key_source=key_source,
        mp4decrypt_bin=resolve_tool("mp4decrypt"),
        mp4info_bin=resolve_tool("mp4info"),
        ffprobe_bin=resolve_tool("ffprobe"),
        resume=resume,
    )
    for res in results:
        if res.source.resolve() == raw_mp4.resolve():
            if res.status == "decrypted" and res.output is not None:
                d_ok, d_err, d_detail = verify_decode(res.output)
                if not d_ok:
                    return DecryptResult(res.source, "invalid_output", res.matched_kids, [], None, d_err, d_detail)
                res.detail = f"{res.detail}; {d_detail}"
            return res
    return DecryptResult(raw_mp4, "invalid_output", [], [], None, "MISSING_RESULT", "decryptor returned no result")

def download_file_with_resume(
    url: str,
    dest: Path,
    headers: dict[str, str] | None = None,
    timeout: float = 120.0,
    chunk_size: int = 1024 * 1024,
) -> tuple[bool, str, str | None]:
    """Download a single HTTP(S) file (e.g. init.mp4 or segment.m4s) with HTTP Range resume support.
    Appends to dest.part when the server responds 206 Partial Content; restarts cleanly on 200.
    """
    import urllib.request
    import urllib.error

    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(f"{dest.name}.part")
    req_headers = dict(headers or {})
    existing_bytes = part.stat().st_size if part.exists() else 0
    if existing_bytes > 0:
        req_headers["Range"] = f"bytes={existing_bytes}-"

    req = urllib.request.Request(url, headers=req_headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            if status == 206 and existing_bytes > 0:
                mode = "ab"
            else:
                mode = "wb"
                existing_bytes = 0
            with part.open(mode) as fh:
                while True:
                    chunk = resp.read(chunk_size)
                    if not chunk:
                        break
                    fh.write(chunk)
    except urllib.error.HTTPError as exc:
        if exc.code == 416 and part.exists() and part.stat().st_size > 0:
            # Requested range already satisfied
            os.replace(part, dest)
            return True, str(dest), None
        return False, f"HTTP {exc.code}: {exc.reason}", f"HTTP_{exc.code}"
    except Exception as exc:
        return False, str(exc), "NETWORK_ERROR"

    if not part.exists() or part.stat().st_size == 0:
        part.unlink(missing_ok=True)
        return False, "downloaded file is empty", "EMPTY_FILE"
    os.replace(part, dest)
    return True, str(dest), None


def assemble_segments(
    init_path: Path,
    segment_paths: list[Path],
    out_mp4: Path,
) -> tuple[bool, str, str | None]:
    """Concatenate an fMP4 init segment and ordered media segments into a single MP4 file."""
    if not init_path.is_file():
        return False, f"missing init segment: {init_path}", "MISSING_INIT"
    if not segment_paths:
        return False, "no media segments provided", "NO_SEGMENTS"
    out_mp4.parent.mkdir(parents=True, exist_ok=True)
    tmp_out = out_mp4.with_name(f"{out_mp4.name}.{os.getpid()}.tmp")
    try:
        with tmp_out.open("wb") as out_fh:
            out_fh.write(init_path.read_bytes())
            for seg in segment_paths:
                if not seg.is_file():
                    tmp_out.unlink(missing_ok=True)
                    return False, f"missing segment: {seg}", "MISSING_SEGMENT"
                with seg.open("rb") as seg_fh:
                    while chunk := seg_fh.read(1024 * 1024):
                        out_fh.write(chunk)
    except OSError as exc:
        tmp_out.unlink(missing_ok=True)
        return False, str(exc), "OS_ERROR"
    os.replace(tmp_out, out_mp4)
    return True, str(out_mp4), None

def _parse_iso8601_duration_seconds(value: str | None) -> float | None:
    if not value:
        return None
    m = re.fullmatch(
        r"P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?",
        value.strip(),
    )
    if not m:
        return None
    days = float(m.group(1) or 0)
    hours = float(m.group(2) or 0)
    mins = float(m.group(3) or 0)
    secs = float(m.group(4) or 0)
    return (((days * 24 + hours) * 60) + mins) * 60 + secs


def _resolve_base_url(parent_url: str, el) -> str:
    from urllib.parse import urljoin
    ns = el.tag.split("}")[0] + "}" if el.tag.startswith("{") else ""
    base_el = el.find(f"{ns}BaseURL")
    if base_el is not None and (base_el.text or "").strip():
        return urljoin(parent_url, base_el.text.strip())
    return parent_url


def _merge_segment_template(aset_tmpl, rep_tmpl) -> dict[str, str]:
    merged: dict[str, str] = {}
    if aset_tmpl is not None:
        merged.update({k: v for k, v in aset_tmpl.attrib.items()})
    if rep_tmpl is not None:
        merged.update({k: v for k, v in rep_tmpl.attrib.items()})
    return merged


def _format_mpd_template(
    template: str,
    rep_id: str,
    bandwidth: str,
    number: int | None = None,
    time_val: int | None = None,
) -> str:
    out = template.replace("$RepresentationID$", rep_id).replace("$Bandwidth$", str(bandwidth))
    if number is not None:
        out = re.sub(
            r"\$Number(?:%0(\d+)d)?\$",
            lambda m: f"{number:0{int(m.group(1))}d}" if m.group(1) else str(number),
            out,
        )
    if time_val is not None:
        out = re.sub(
            r"\$Time(?:%0(\d+)d)?\$",
            lambda m: f"{time_val:0{int(m.group(1))}d}" if m.group(1) else str(time_val),
            out,
        )
    return out


PLAYREADY_SYSTEM_ID = "9a04f079-9840-4286-ab92-e65be0885f95"


def extract_playready_pssh(mpd_xml: str) -> str | None:
    """Extract the first PlayReady PSSH base64 from an MPD manifest's ContentProtection elements."""
    import xml.etree.ElementTree as ET

    root = ET.fromstring(mpd_xml)
    for cp in root.iter():
        scheme = (cp.attrib.get("schemeIdUri") or "").lower().replace("urn:uuid:", "")
        if scheme != PLAYREADY_SYSTEM_ID:
            continue
        for child in cp:
            tag = child.tag.split("}")[-1].lower() if "}" in child.tag else child.tag.lower()
            if tag == "pssh" and child.text and child.text.strip():
                return child.text.strip()
            if tag == "pro" and child.text and child.text.strip():
                return child.text.strip()
    return None


def extract_playready_la_url(mpd_xml: str) -> str | None:
    """Extract the PlayReady license acquisition URL from an MPD manifest, if present."""
    import xml.etree.ElementTree as ET

    root = ET.fromstring(mpd_xml)
    for cp in root.iter():
        scheme = (cp.attrib.get("schemeIdUri") or "").lower().replace("urn:uuid:", "")
        if scheme != PLAYREADY_SYSTEM_ID:
            continue
        for child in cp:
            tag = child.tag.split("}")[-1].lower() if "}" in child.tag else child.tag.lower()
            if tag == "laurl":
                url = child.attrib.get("licenseUrl") or child.attrib.get("Lic_URL") or ""
                if url.strip():
                    return url.strip()
            if tag == "pro" and child.text:
                import base64
                try:
                    pro_bytes = base64.b64decode(child.text.strip())
                    pro_str = pro_bytes.decode("utf-16-le", errors="replace")
                    la_match = re.search(r"<LA_URL>(https?://[^<]+)</LA_URL>", pro_str, re.IGNORECASE)
                    if la_match:
                        return la_match.group(1)
                except Exception:
                    pass
    return None


def parse_mpd_tracks(mpd_xml: str, base_url: str, max_open_repeat: int = 1000) -> list[dict]:
    """Parse a DASH MPD manifest and return audio/video tracks with init and segment URLs.
    - Uses Period/@duration only (never substitutes MPD@mediaPresentationDuration across multi-period manifests).
    - Rejects SegmentTimeline <S> entries with missing or non-positive @d.
    - Bounds r="-1" by the next <S>@t when present and/or Period end.
    """
    import xml.etree.ElementTree as ET
    from urllib.parse import urljoin

    root = ET.fromstring(mpd_xml)
    ns = root.tag.split("}")[0] + "}" if root.tag.startswith("{") else ""
    mpd_base = _resolve_base_url(base_url, root)

    periods = root.findall(f"{ns}Period") or [root]
    tracks: list[dict] = []

    for period_idx, period in enumerate(periods):
        period_base = _resolve_base_url(mpd_base, period)
        period_dur_sec = _parse_iso8601_duration_seconds(period.attrib.get("duration"))

        for aset in period.findall(f".//{ns}AdaptationSet"):
            aset_base = _resolve_base_url(period_base, aset)
            content_type = aset.attrib.get("contentType") or aset.attrib.get("mimeType") or ""
            aset_tmpl = aset.find(f"{ns}SegmentTemplate")
            aset_timeline = aset_tmpl.find(f"{ns}SegmentTimeline") if aset_tmpl is not None else None

            for rep in aset.findall(f"{ns}Representation"):
                rep_base = _resolve_base_url(aset_base, rep)
                mime = rep.attrib.get("mimeType") or content_type
                rep_id = rep.attrib.get("id") or "track"
                bandwidth = int(rep.attrib.get("bandwidth") or "0")
                rep_tmpl = rep.find(f"{ns}SegmentTemplate")
                rep_timeline = rep_tmpl.find(f"{ns}SegmentTimeline") if rep_tmpl is not None else None

                tmpl_attrs = _merge_segment_template(aset_tmpl, rep_tmpl)
                init_tpl = tmpl_attrs.get("initialization")
                media_tpl = tmpl_attrs.get("media")
                if not init_tpl or not media_tpl:
                    continue

                timescale = max(1, int(tmpl_attrs.get("timescale", "1")))
                pto = int(tmpl_attrs.get("presentationTimeOffset", "0"))
                start_num = int(tmpl_attrs.get("startNumber", "1"))
                max_ticks = int(period_dur_sec * timescale) if period_dur_sec is not None else None

                timeline = rep_timeline if rep_timeline is not None else aset_timeline
                seg_urls: list[str] = []
                flat_dur = int(tmpl_attrs.get("duration", "0"))
                if timeline is None and flat_dur > 0 and max_ticks is not None:
                    cur_num = start_num
                    cur_time = pto
                    while cur_time < max_ticks:
                        rel_url = _format_mpd_template(
                            media_tpl,
                            rep_id=rep_id,
                            bandwidth=str(bandwidth),
                            number=cur_num,
                            time_val=cur_time,
                        )
                        seg_urls.append(urljoin(rep_base, rel_url))
                        cur_num += 1
                        cur_time += flat_dur
                elif timeline is not None:
                    s_elems = timeline.findall(f"{ns}S")
                    cur_num = start_num
                    cur_time = pto
                    for idx_s, s_el in enumerate(s_elems):
                        if "t" in s_el.attrib:
                            cur_time = int(s_el.attrib["t"])
                        if "d" not in s_el.attrib:
                            raise ValueError(f"Invalid SegmentTimeline <S> entry missing @d in track {rep_id}")
                        dur = int(s_el.attrib["d"])
                        if dur <= 0:
                            raise ValueError(f"Invalid SegmentTimeline <S> entry with non-positive @d={dur} in track {rep_id}")

                        next_t = None
                        if idx_s + 1 < len(s_elems) and "t" in s_elems[idx_s + 1].attrib:
                            next_t = int(s_elems[idx_s + 1].attrib["t"])

                        r_raw = int(s_el.attrib.get("r", "0"))
                        if r_raw < 0:
                            bounds = [max_open_repeat]
                            if next_t is not None and next_t > cur_time:
                                bounds.append(((next_t - cur_time) // dur) + 1)
                            if max_ticks is not None and max_ticks > cur_time:
                                bounds.append(((max_ticks - cur_time) // dur) + 1)
                            count = max(1, min(bounds)) if (next_t is not None or max_ticks is not None) else 1
                        else:
                            count = 1 + r_raw

                        for _ in range(count):
                            if next_t is not None and cur_time >= next_t:
                                break
                            if max_ticks is not None and cur_time >= max_ticks:
                                break
                            rel_url = _format_mpd_template(
                                media_tpl,
                                rep_id=rep_id,
                                bandwidth=str(bandwidth),
                                number=cur_num,
                                time_val=cur_time,
                            )
                            seg_urls.append(urljoin(rep_base, rel_url))
                            cur_num += 1
                            cur_time += dur

                init_url = urljoin(rep_base, _format_mpd_template(init_tpl, rep_id=rep_id, bandwidth=str(bandwidth)))
                tracks.append({
                    "id": rep_id,
                    "periodIndex": period_idx,
                    "mimeType": mime,
                    "bandwidth": bandwidth,
                    "timescale": timescale,
                    "presentationTimeOffset": pto,
                    "initUrl": init_url,
                    "segmentUrls": seg_urls,
                })
    return tracks


def select_mpd_tracks(tracks: list[dict]) -> list[dict]:
    """Select the highest-bandwidth video track and highest-bandwidth audio track (if present)."""
    best_video = None
    best_audio = None
    others: list[dict] = []
    for t in tracks:
        mime = (t.get("mimeType") or "").lower()
        bw = int(t.get("bandwidth") or 0)
        if "video" in mime:
            if best_video is None or bw > int(best_video.get("bandwidth") or 0):
                best_video = t
        elif "audio" in mime:
            if best_audio is None or bw > int(best_audio.get("bandwidth") or 0):
                best_audio = t
        else:
            others.append(t)
    selected = []
    if best_video is not None:
        selected.append(best_video)
    if best_audio is not None:
        selected.append(best_audio)
    return selected or others


def mux_audio_video_mp4(
    video_mp4: Path,
    audio_mp4: Path,
    out_mp4: Path,
    ffmpeg_bin: str | None = None,
    timeout: float = 600.0,
) -> tuple[bool, str, str | None]:
    """Mux separate decrypted video and audio MP4 files into a single playable MP4."""
    ff = ffmpeg_bin or resolve_tool("ffmpeg")
    out_mp4.parent.mkdir(parents=True, exist_ok=True)
    tmp_out = out_mp4.with_name(f"{out_mp4.name}.{os.getpid()}.mux.mp4")
    cmd = [
        ff, "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(video_mp4),
        "-i", str(audio_mp4),
        "-c", "copy",
        "-movflags", "+faststart",
        str(tmp_out),
    ]
    ok, _, detail, err_code = _run_tool(cmd, timeout=timeout)
    if not ok:
        tmp_out.unlink(missing_ok=True)
        return False, detail, err_code
    os.replace(tmp_out, out_mp4)
    return True, str(out_mp4), None


def download_and_assemble_mpd_tracks(
    mpd_url: str,
    work_dir: Path,
    out_dir: Path,
    headers: dict[str, str] | None = None,
    timeout: float = 120.0,
) -> list[tuple[bool, str, str | None]]:
    """Fetch an MPD manifest, download each track's init + segments with HTTP Range resume,
    and assemble each track into out_dir/<id>.mp4.
    """
    import urllib.request

    req = urllib.request.Request(mpd_url, headers=dict(headers or {}), method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        xml_text = resp.read().decode("utf-8", errors="replace")

    tracks = parse_mpd_tracks(xml_text, mpd_url)
    out_dir.mkdir(parents=True, exist_ok=True)
    results: list[tuple[bool, str, str | None]] = []

    for track in tracks:
        t_dir = work_dir / "mpd_tracks" / re.sub(r"[^A-Za-z0-9_.-]+", "_", track["id"])
        init_path = t_dir / "init.mp4"
        ok, detail, err = download_file_with_resume(track["initUrl"], init_path, headers=headers, timeout=timeout)
        if not ok:
            results.append((False, detail, err))
            continue

        seg_paths: list[Path] = []
        seg_failed = False
        for i, seg_url in enumerate(track["segmentUrls"]):
            seg_path = t_dir / f"seg_{i:05d}.m4s"
            ok_s, det_s, err_s = download_file_with_resume(seg_url, seg_path, headers=headers, timeout=timeout)
            if not ok_s:
                results.append((False, det_s, err_s))
                seg_failed = True
                break
            seg_paths.append(seg_path)
        if seg_failed:
            continue

        out_mp4 = out_dir / f"{re.sub(r'[^A-Za-z0-9_.-]+', '_', track['id'])}.mp4"
        results.append(assemble_segments(init_path, seg_paths, out_mp4))

    return results

def select_mpd_tracks_per_period(tracks: list[dict]) -> list[dict]:
    """Select the highest-bandwidth video and audio representation per period (or fallback to global role)."""
    grouped_periods: dict[int, list[dict]] = {}
    for t in tracks:
        p_idx = int(t.get("periodIndex", 0))
        grouped_periods.setdefault(p_idx, []).append(t)
    selected: list[dict] = []
    for p_idx in sorted(grouped_periods.keys()):
        selected.extend(select_mpd_tracks(grouped_periods[p_idx]))
    return selected


def download_selected_mpd_tracks(
    mpd_url: str,
    work_dir: Path,
    out_dir: Path,
    headers: dict[str, str] | None = None,
    timeout: float = 120.0,
    progress=None,
) -> list[dict]:
    """Fetch MPD, select best video/audio representations via select_mpd_tracks(),
    combine segments across periods per track role (video/audio/other), download with Range resume,
    and assemble into out_dir/<role>.mp4 with metadata preserved.
    """
    import urllib.request

    req = urllib.request.Request(mpd_url, headers=dict(headers or {}), method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        xml_text = resp.read().decode("utf-8", errors="replace")

    all_tracks = parse_mpd_tracks(xml_text, mpd_url)
    selected = select_mpd_tracks_per_period(all_tracks)

    grouped: dict[str, list[dict]] = {}
    for t in selected:
        mime = (t.get("mimeType") or "").lower()
        role = "video" if "video" in mime else ("audio" if "audio" in mime else re.sub(r"[^A-Za-z0-9_.-]+", "_", str(t.get("id") or "track")))
        grouped.setdefault(role, []).append(t)

    out_dir.mkdir(parents=True, exist_ok=True)
    results: list[dict] = []

    seg_total = sum(1 + len(t["segmentUrls"]) for tracks in grouped.values() for t in tracks)
    seg_done = 0
    bytes_done = 0

    def _tick(path: Path) -> None:
        nonlocal seg_done, bytes_done
        seg_done += 1
        try:
            bytes_done += path.stat().st_size
        except OSError:
            pass
        if progress is not None:
            progress(seg_done, seg_total, bytes_done)

    for role, role_tracks in grouped.items():
        assembled_parts: list[Path] = []
        role_ok = True
        last_err = (False, "no segments", "NO_SEGMENTS")
        for p_idx, track in enumerate(role_tracks):
            safe_id = re.sub(r"[^A-Za-z0-9_.-]+", "_", str(track.get("id") or role))
            t_dir = work_dir / "mpd_tracks" / f"{role}_{p_idx}_{safe_id}"
            init_path = t_dir / "init.mp4"
            ok, detail, err = download_file_with_resume(track["initUrl"], init_path, headers=headers, timeout=timeout)
            if not ok:
                last_err = (False, detail, err)
                role_ok = False
                break
            seg_paths: list[Path] = []
            def _ensure_validated_segment(seg_url: str, seg_path: Path) -> tuple[bool, str, str | None]:
                seg_meta = seg_path.with_name(f"{seg_path.name}.meta.json")
                if seg_path.exists() and seg_path.stat().st_size > 0 and seg_meta.exists():
                    try:
                        meta = json.loads(seg_meta.read_text(encoding="utf-8"))
                        if (
                            meta.get("url") == seg_url
                            and meta.get("size") == seg_path.stat().st_size
                            and meta.get("sha256") == sha256_file(seg_path)
                        ):
                            return True, str(seg_path), None
                    except (OSError, json.JSONDecodeError, TypeError):
                        pass
                if seg_meta.exists():
                    try:
                        meta = json.loads(seg_meta.read_text(encoding="utf-8"))
                        if meta.get("url") != seg_url:
                            seg_path.unlink(missing_ok=True)
                            seg_path.with_name(f"{seg_path.name}.part").unlink(missing_ok=True)
                    except (OSError, json.JSONDecodeError, TypeError):
                        pass
                ok_dl, det_dl, err_dl = download_file_with_resume(seg_url, seg_path, headers=headers, timeout=timeout)
                if not ok_dl:
                    return False, det_dl, err_dl
                try:
                    seg_meta.write_text(
                        json.dumps({
                            "url": seg_url,
                            "size": seg_path.stat().st_size,
                            "sha256": sha256_file(seg_path),
                        }),
                        encoding="utf-8",
                    )
                except OSError:
                    pass
                return True, str(seg_path), None

            ok_init, det_init, err_init = _ensure_validated_segment(track["initUrl"], init_path)
            if not ok_init:
                last_err = (False, det_init, err_init)
                role_ok = False
                break
            _tick(init_path)

            for s_idx, seg_url in enumerate(track["segmentUrls"]):
                seg_path = t_dir / f"seg_{s_idx:05d}.m4s"
                ok_s, det_s, err_s = _ensure_validated_segment(seg_url, seg_path)
                if not ok_s:
                    last_err = (False, det_s, err_s)
                    role_ok = False
                    break
                seg_paths.append(seg_path)
                _tick(seg_path)
            if not role_ok:
                break
            part_mp4 = t_dir / f"{role}_period_{p_idx}.mp4"
            ok_a, det_a, err_a = assemble_segments(init_path, seg_paths, part_mp4)
            if not ok_a:
                last_err = (False, det_a, err_a)
                role_ok = False
                break
            assembled_parts.append(part_mp4)

        if not role_ok or not assembled_parts:
            results.append({"role": role, "ok": False, "path": None, "errorCode": last_err[2], "detail": last_err[1]})
            continue

        final_role_mp4 = out_dir / f"{role}.mp4"
        if len(assembled_parts) == 1:
            os.replace(assembled_parts[0], final_role_mp4)
            results.append({"role": role, "ok": True, "path": str(final_role_mp4), "errorCode": None, "detail": "assembled 1 period"})
        else:
            list_file = work_dir / "mpd_tracks" / f"{role}_concat.txt"
            list_file.write_text(
                "\n".join(f"file '{p.as_posix()}'" for p in assembled_parts) + "\n",
                encoding="utf-8",
            )
            ff = resolve_tool("ffmpeg")
            tmp_concat = final_role_mp4.with_name(f"{final_role_mp4.name}.{os.getpid()}.concat.mp4")
            ok_c, _, det_c, err_c = _run_tool(
                [ff, "-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(list_file), "-c", "copy", str(tmp_concat)],
                timeout=600.0,
            )
            if not ok_c:
                tmp_concat.unlink(missing_ok=True)
                results.append({
                    "role": role,
                    "ok": False,
                    "path": None,
                    "errorCode": "CONCAT_FAILED",
                    "detail": f"multi-period concat failed for {role}: {det_c}",
                })
                continue
            os.replace(tmp_concat, final_role_mp4)
            results.append({"role": role, "ok": True, "path": str(final_role_mp4), "errorCode": None, "detail": f"concatenated {len(assembled_parts)} periods"})

    return results


def probe_duration_seconds(path: Path, ffprobe_bin: str | None = None) -> float | None:
    """Return container/stream duration in seconds via ffprobe, or None if unavailable."""
    fp = ffprobe_bin or resolve_tool("ffprobe")
    ok, stdout, _, _ = _run_tool(
        [fp, "-v", "error", "-show_entries", "format=duration", "-of", "json", str(path)],
        timeout=30.0,
    )
    if not ok:
        return None
    try:
        payload = json.loads(stdout)
        dur = payload.get("format", {}).get("duration")
        return float(dur) if dur is not None else None
    except (ValueError, TypeError, json.JSONDecodeError):
        return None
