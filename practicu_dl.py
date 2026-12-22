"""Standalone PracticU lecture downloader (optional; the extension does not need it).

Use it when the in-browser path cannot fetch a stream, e.g. the server insists
on headers the browser will not let an extension send. Copy the .m3u8 (or .mp4)
URL of a lecture you have access to, then:

    python practicu_dl.py "<stream url>" -o "Lecture 01.mp4"
    python practicu_dl.py "<stream url>" -o out.mp4 --cookies "ASP.NET_SessionId=...; other=..."

HLS is remuxed (not re-encoded) to MP4 with ffmpeg, which must be on PATH.
"""

import argparse
import os
import re
import shutil
import subprocess
import sys
import urllib.parse

DEFAULT_REFERER = "https://www.practicu.com/Home/WowzaPlayer?langID=he"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


def sanitize_filename(name: str) -> str:
    return re.sub(r'[\\/:*?"<>|]+', "_", name).strip() or "practicu_video"


def parse_cookies(raw: str | None) -> dict:
    """'a=1; b=2' -> {'a': '1', 'b': '2'}"""
    out = {}
    for part in (raw or "").split(";"):
        if "=" in part:
            key, value = part.split("=", 1)
            out[key.strip()] = value.strip()
    return out


def download_practicu(
    stream_url: str,
    out_path: str,
    referer: str = DEFAULT_REFERER,
    cookies: dict | None = None,
) -> bool:
    """Download an HLS (.m3u8) stream or a direct .mp4 to out_path."""
    out_path = os.path.abspath(out_path)
    os.makedirs(os.path.dirname(out_path), exist_ok=True)

    origin = "{0.scheme}://{0.netloc}".format(urllib.parse.urlparse(referer))
    headers = {"User-Agent": USER_AGENT, "Referer": referer, "Origin": origin}

    if urllib.parse.urlparse(stream_url).path.lower().endswith(".mp4"):
        import requests  # only the direct-file path needs it

        part = out_path + ".part"
        with requests.get(stream_url, headers=headers, cookies=cookies, stream=True, timeout=30) as r:
            r.raise_for_status()
            with open(part, "wb") as f:
                for chunk in r.iter_content(chunk_size=1024 * 256):
                    if chunk:
                        f.write(chunk)
        os.replace(part, out_path)
        return True

    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg was not found on PATH")

    # ffmpeg takes one CRLF-separated blob; the cookies ride along as a header so
    # the playlist AND every segment request carry the session.
    ff_headers = dict(headers)
    if cookies:
        ff_headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in cookies.items())
    header_blob = "".join(f"{k}: {v}\r\n" for k, v in ff_headers.items())

    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-stats",
        "-headers", header_blob,
        "-i", stream_url,
        "-c", "copy",
        "-bsf:a", "aac_adtstoasc",
        "-movflags", "+faststart",
        out_path,
    ]
    proc = subprocess.run(cmd)
    return proc.returncode == 0 and os.path.isfile(out_path) and os.path.getsize(out_path) > 0


def main() -> int:
    ap = argparse.ArgumentParser(description="Download a PracticU lecture stream to MP4.")
    ap.add_argument("url", help="the lecture's .m3u8 (or direct .mp4) URL")
    ap.add_argument("-o", "--out", default="practicu_video.mp4", help="output file")
    ap.add_argument("--referer", default=DEFAULT_REFERER)
    ap.add_argument("--cookies", default="", help='session cookies, "name=value; name2=value2"')
    args = ap.parse_args()

    folder, name = os.path.split(args.out)
    out = os.path.join(folder, sanitize_filename(name))
    try:
        ok = download_practicu(args.url, out, args.referer, parse_cookies(args.cookies))
    except Exception as exc:  # surface one clear line instead of a traceback
        print(f"error: {exc}", file=sys.stderr)
        return 1
    print(f"saved: {os.path.abspath(out)}" if ok else "error: ffmpeg failed", file=sys.stderr if not ok else sys.stdout)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
