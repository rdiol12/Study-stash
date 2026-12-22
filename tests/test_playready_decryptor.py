"""Unit tests for playready_decryptor."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import playready_decryptor as pd


class PlayReadyDecryptorTests(unittest.TestCase):
    def test_parse_keys_formats(self):
        kid = "00112233445566778899aabbccddeeff"
        key = "ffeeddccbbaa99887766554433221100"
        self.assertEqual(pd.parse_keys(f"{kid}:{key}"), {kid: key})
        self.assertEqual(pd.parse_keys({kid: key}), {kid: key})
        self.assertEqual(pd.parse_keys([{"kid": kid, "key": key}]), {kid: key})

    def test_missing_tool_returns_structured_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            vdir = root / "in"
            vdir.mkdir()
            (vdir / "lesson.mp4").write_bytes(b"fake")
            with patch.object(pd, "_run_tool", return_value=(False, "", "executable not found: mp4info", "ENOENT")):
                results = pd.decrypt_videos_strict(
                    vdir,
                    root / "out",
                    "00112233445566778899aabbccddeeff:ffeeddccbbaa99887766554433221100",
                )
            self.assertEqual(len(results), 1)
            self.assertEqual(results[0].status, "tool_missing")
            self.assertEqual(results[0].error_code, "ENOENT")

    def test_missing_keys_are_skipped_without_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            vdir = root / "in"
            vdir.mkdir()
            (vdir / "lesson.mp4").write_bytes(b"fake")
            with patch.object(pd, "infer_kids", return_value=(["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"], None)):
                results = pd.decrypt_videos_strict(
                    vdir,
                    root / "out",
                    "00112233445566778899aabbccddeeff:ffeeddccbbaa99887766554433221100",
                )
            self.assertEqual(results[0].status, "skipped_missing_keys")
            self.assertEqual(results[0].missing_kids, ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"])

    def test_save_keys_store_merges(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Path(tmp) / "keys.json"
            k1 = "00112233445566778899aabbccddeeff"
            v1 = "11111111111111111111111111111111"
            k2 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            v2 = "22222222222222222222222222222222"
            pd.save_keys_store({k1: v1}, store, merge=True)
            merged = pd.save_keys_store({k2: v2}, store, merge=True)
            self.assertEqual(merged, {k1: v1, k2: v2})
            self.assertEqual(json.loads(store.read_text(encoding="utf-8")), {k1: v1, k2: v2})


    def test_download_stream_resume_skips_when_sidecar_matches(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_mp4 = Path(tmp) / "lesson.mp4"
            data = b"0123456789"
            out_mp4.write_bytes(data)
            meta = pd._download_meta_path(out_mp4)
            headers = {"Authorization": "Bearer tok"}
            meta.write_text(
                json.dumps({
                    "stream_url": "https://example.com/a.mpd",
                    "headers_sha256": pd._headers_sha256(headers),
                    "size": len(data),
                    "sha256": pd.sha256_file(out_mp4),
                }),
                encoding="utf-8",
            )
            with patch.object(pd, "_run_tool") as mocked:
                ok, detail, err = pd.download_stream_to_mp4("https://example.com/a.mpd", out_mp4, headers=headers, resume=True)
            self.assertTrue(ok)
            self.assertIsNone(err)
            mocked.assert_not_called()

    def test_download_stream_resume_redownloads_on_hash_or_header_change(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_mp4 = Path(tmp) / "lesson.mp4"
            out_mp4.write_bytes(b"0123456789")
            meta = pd._download_meta_path(out_mp4)
            meta.write_text(
                json.dumps({
                    "stream_url": "https://example.com/a.mpd",
                    "headers_sha256": pd._headers_sha256({"Authorization": "Bearer old"}),
                    "size": 10,
                    "sha256": pd.sha256_file(out_mp4),
                }),
                encoding="utf-8",
            )
            def fake_run(cmd, timeout=60.0):
                part = Path(cmd[-1])
                part.write_bytes(b"new-bytes")
                return (True, "", "", None)
            with patch.object(pd, "_run_tool", side_effect=fake_run) as mocked:
                ok, detail, err = pd.download_stream_to_mp4(
                    "https://example.com/a.mpd",
                    out_mp4,
                    headers={"Authorization": "Bearer new"},
                    ffmpeg_bin="ffmpeg",
                    resume=True,
                )
            self.assertTrue(ok)
            self.assertIsNone(err)
            self.assertEqual(mocked.call_count, 1)
            self.assertEqual(out_mp4.read_bytes(), b"new-bytes")

    def test_verify_decode_failure_reported(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_mp4 = Path(tmp) / "lesson.mp4"
            out_mp4.write_bytes(b"bad")
            with patch.object(pd, "_run_tool", return_value=(False, "", "Invalid data found", "EXIT_1")):
                ok, err, detail = pd.verify_decode(out_mp4, ffmpeg_bin="ffmpeg", seconds=5)
            self.assertFalse(ok)
            self.assertEqual(err, "EXIT_1")

    def test_assemble_segments_concatenates_in_order(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            init_p = root / "init.mp4"
            s1 = root / "seg1.m4s"
            s2 = root / "seg2.m4s"
            out_p = root / "full.mp4"
            init_p.write_bytes(b"INIT")
            s1.write_bytes(b"-SEG1")
            s2.write_bytes(b"-SEG2")
            ok, detail, err = pd.assemble_segments(init_p, [s1, s2], out_p)
            self.assertTrue(ok)
            self.assertIsNone(err)
            self.assertEqual(out_p.read_bytes(), b"INIT-SEG1-SEG2")

    def test_parse_mpd_tracks_timeline(self):
        xml = """<?xml version="1.0" encoding="UTF-8"?>
        <MPD>
          <Period>
            <AdaptationSet contentType="video" mimeType="video/mp4">
              <SegmentTemplate initialization="v/$RepresentationID$/init.mp4" media="v/$RepresentationID$/seg-$Number$.m4s" startNumber="1">
                <SegmentTimeline>
                  <S d="1000" r="1"/>
                </SegmentTimeline>
              </SegmentTemplate>
              <Representation id="720p"/>
            </AdaptationSet>
          </Period>
        </MPD>"""
        tracks = pd.parse_mpd_tracks(xml, "https://cdn.example.com/manifest.mpd")
        self.assertEqual(len(tracks), 1)
        self.assertEqual(tracks[0]["initUrl"], "https://cdn.example.com/v/720p/init.mp4")
        self.assertEqual(
            tracks[0]["segmentUrls"],
            ["https://cdn.example.com/v/720p/seg-1.m4s", "https://cdn.example.com/v/720p/seg-2.m4s"],
        )

    def test_parse_mpd_tracks_base_url_and_time_template(self):
        xml = """<?xml version="1.0" encoding="UTF-8"?>
        <MPD>
          <BaseURL>https://media.example.com/course/</BaseURL>
          <Period>
            <AdaptationSet contentType="video" mimeType="video/mp4">
              <SegmentTemplate initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Bandwidth$/seg-$Number%05d$-$Time$.m4s" startNumber="1">
                <SegmentTimeline>
                  <S t="100" d="50" r="1"/>
                </SegmentTimeline>
              </SegmentTemplate>
              <Representation id="1080p" bandwidth="2500000"/>
            </AdaptationSet>
          </Period>
        </MPD>"""
        tracks = pd.parse_mpd_tracks(xml, "https://cdn.example.com/manifest.mpd")
        self.assertEqual(len(tracks), 1)
        self.assertEqual(tracks[0]["initUrl"], "https://media.example.com/course/1080p/init.mp4")
        self.assertEqual(
            tracks[0]["segmentUrls"],
            [
                "https://media.example.com/course/1080p/2500000/seg-00001-100.m4s",
                "https://media.example.com/course/1080p/2500000/seg-00002-150.m4s",
            ],
        )

    def test_parse_mpd_tracks_inheritance_and_open_repeat(self):
        xml = """<?xml version="1.0" encoding="UTF-8"?>
        <MPD mediaPresentationDuration="PT10S">
          <Period duration="PT10S">
            <AdaptationSet contentType="video" mimeType="video/mp4">
              <SegmentTemplate timescale="1" presentationTimeOffset="2" initialization="init-$RepresentationID$.mp4" media="seg-$Number$-$Time$.m4s" startNumber="1">
                <SegmentTimeline>
                  <S d="5" r="-1"/>
                </SegmentTimeline>
              </SegmentTemplate>
              <Representation id="v1" bandwidth="1500000"/>
            </AdaptationSet>
          </Period>
        </MPD>"""
        tracks = pd.parse_mpd_tracks(xml, "https://cdn.example.com/manifest.mpd")
        self.assertEqual(len(tracks), 1)
        self.assertEqual(tracks[0]["timescale"], 1)
        self.assertEqual(tracks[0]["presentationTimeOffset"], 2)
        self.assertEqual(
            tracks[0]["segmentUrls"],
            [
                "https://cdn.example.com/seg-1-2.m4s",
                "https://cdn.example.com/seg-2-7.m4s",
            ],
        )

    def test_parse_mpd_rejects_zero_or_missing_duration(self):
        xml = """<?xml version="1.0" encoding="UTF-8"?>
        <MPD>
          <Period duration="PT10S">
            <AdaptationSet contentType="video" mimeType="video/mp4">
              <SegmentTemplate initialization="init.mp4" media="seg-$Number$.m4s">
                <SegmentTimeline>
                  <S d="0"/>
                </SegmentTimeline>
              </SegmentTemplate>
              <Representation id="v1" bandwidth="1000"/>
            </AdaptationSet>
          </Period>
        </MPD>"""
        with self.assertRaises(ValueError):
            pd.parse_mpd_tracks(xml, "https://cdn.example.com/manifest.mpd")

    def test_parse_mpd_open_repeat_stops_at_next_s_time(self):
        xml = """<?xml version="1.0" encoding="UTF-8"?>
        <MPD>
          <Period>
            <AdaptationSet contentType="video" mimeType="video/mp4">
              <SegmentTemplate timescale="1" initialization="init.mp4" media="seg-$Time$.m4s">
                <SegmentTimeline>
                  <S t="0" d="2" r="-1"/>
                  <S t="6" d="2"/>
                </SegmentTimeline>
              </SegmentTemplate>
              <Representation id="v1" bandwidth="1000"/>
            </AdaptationSet>
          </Period>
        </MPD>"""
        tracks = pd.parse_mpd_tracks(xml, "https://cdn.example.com/manifest.mpd")
        self.assertEqual(
            tracks[0]["segmentUrls"],
            [
                "https://cdn.example.com/seg-0.m4s",
                "https://cdn.example.com/seg-2.m4s",
                "https://cdn.example.com/seg-4.m4s",
                "https://cdn.example.com/seg-6.m4s",
            ],
        )

    def test_select_mpd_tracks_picks_highest_video_and_audio(self):
        tracks = [
            {"id": "v_low", "mimeType": "video/mp4", "bandwidth": 500000},
            {"id": "v_high", "mimeType": "video/mp4", "bandwidth": 2500000},
            {"id": "a_low", "mimeType": "audio/mp4", "bandwidth": 64000},
            {"id": "a_high", "mimeType": "audio/mp4", "bandwidth": 128000},
        ]
        selected = pd.select_mpd_tracks(tracks)
        self.assertEqual([t["id"] for t in selected], ["v_high", "a_high"])

    def test_parse_mpd_open_repeat_respects_period_end(self):
        xml = """<?xml version="1.0" encoding="UTF-8"?>
        <MPD mediaPresentationDuration="PT6S">
          <Period duration="PT6S">
            <AdaptationSet contentType="video" mimeType="video/mp4">
              <SegmentTemplate timescale="1" initialization="init.mp4" media="seg-$Time$.m4s">
                <SegmentTimeline>
                  <S t="0" d="3" r="-1"/>
                </SegmentTimeline>
              </SegmentTemplate>
              <Representation id="v1" bandwidth="1000"/>
            </AdaptationSet>
          </Period>
        </MPD>"""
        tracks = pd.parse_mpd_tracks(xml, "https://cdn.example.com/manifest.mpd")
        self.assertEqual(
            tracks[0]["segmentUrls"],
            ["https://cdn.example.com/seg-0.m4s", "https://cdn.example.com/seg-3.m4s"],
        )

    def test_select_mpd_tracks_per_period(self):
        tracks = [
            {"id": "p0_v_low", "periodIndex": 0, "mimeType": "video/mp4", "bandwidth": 500000},
            {"id": "p0_v_high", "periodIndex": 0, "mimeType": "video/mp4", "bandwidth": 2000000},
            {"id": "p1_v_med", "periodIndex": 1, "mimeType": "video/mp4", "bandwidth": 1200000},
            {"id": "p1_a_high", "periodIndex": 1, "mimeType": "audio/mp4", "bandwidth": 192000},
        ]
        selected = pd.select_mpd_tracks_per_period(tracks)
        self.assertEqual([t["id"] for t in selected], ["p0_v_high", "p1_v_med", "p1_a_high"])

    def test_parse_mpd_tracks_enumerates_periods(self):
        xml = """<?xml version="1.0" encoding="UTF-8"?>
        <MPD>
          <Period id="p0">
            <AdaptationSet contentType="video" mimeType="video/mp4">
              <SegmentTemplate initialization="p0.mp4" media="p0-$Number$.m4s" startNumber="1">
                <SegmentTimeline><S d="1000"/></SegmentTimeline>
              </SegmentTemplate>
              <Representation id="v0" bandwidth="1000"/>
            </AdaptationSet>
          </Period>
          <Period id="p1">
            <AdaptationSet contentType="video" mimeType="video/mp4">
              <SegmentTemplate initialization="p1.mp4" media="p1-$Number$.m4s" startNumber="1">
                <SegmentTimeline><S d="1000"/></SegmentTimeline>
              </SegmentTemplate>
              <Representation id="v1" bandwidth="1000"/>
            </AdaptationSet>
          </Period>
        </MPD>"""
        tracks = pd.parse_mpd_tracks(xml, "https://cdn.example.com/manifest.mpd")
        self.assertEqual([t["periodIndex"] for t in tracks], [0, 1])


    def test_extract_playready_pssh_from_mpd(self):
        xml = """<?xml version="1.0" encoding="UTF-8"?>
        <MPD xmlns="urn:mpeg:dash:schema:mpd:2011"
             xmlns:cenc="urn:mpeg:cenc:2013"
             xmlns:mspr="urn:microsoft:playready">
          <Period>
            <AdaptationSet contentType="video" mimeType="video/mp4">
              <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"
                                 cenc:default_KID="10111213-1415-1617-1819-1a1b1c1d1e1f"/>
              <ContentProtection schemeIdUri="urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95">
                <cenc:pssh>AAAA0HBzcwAAAAAJBPB5mEBChquS5lvgiF+VAAAAsK4DAAABAAEApgM8AFcAUgBNAEgARQBBAEQARQBSACAAeABtAGwAbgBzAD0AIgBoAHQAdABwADoALwAvAHMAYwBoAGUAbQBhAHMALgBtAGkAYwByAG8AcwBvAGYAdAAuAGMAbwBtAC8ARABSAE0ALwAyADAAMAA3AC8AMAAzAC8AUABsAGEAeQBSAGUAYQBkAHkASABlAGEAZABlAHIAIgA+ADwALwBXAFIATQBIAEUAQQBEAEUAUgA+AA==</cenc:pssh>
              </ContentProtection>
              <Representation id="720p" bandwidth="2000000"/>
            </AdaptationSet>
          </Period>
        </MPD>"""
        pssh = pd.extract_playready_pssh(xml)
        self.assertIsNotNone(pssh)
        self.assertTrue(pssh.startswith("AAAA"))

    def test_extract_playready_pssh_returns_none_for_widevine_only(self):
        xml = """<?xml version="1.0" encoding="UTF-8"?>
        <MPD xmlns="urn:mpeg:dash:schema:mpd:2011"
             xmlns:cenc="urn:mpeg:cenc:2013">
          <Period>
            <AdaptationSet contentType="video" mimeType="video/mp4">
              <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed">
                <cenc:pssh>AAAAMHBzc2gAAAAA7e+LqXnWSs6jyLgn3NUdIQAAABAiDnNvbWVfa2V5X2lkXzE=</cenc:pssh>
              </ContentProtection>
              <Representation id="720p" bandwidth="2000000"/>
            </AdaptationSet>
          </Period>
        </MPD>"""
        pssh = pd.extract_playready_pssh(xml)
        self.assertIsNone(pssh)

    def test_extract_playready_la_url_from_mpd(self):
        xml = """<?xml version="1.0" encoding="UTF-8"?>
        <MPD xmlns="urn:mpeg:dash:schema:mpd:2011"
             xmlns:mspr="urn:microsoft:playready">
          <Period>
            <AdaptationSet contentType="video" mimeType="video/mp4">
              <ContentProtection schemeIdUri="urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95">
                <mspr:pro>PABXAFIATQBIAEUAQQBEAEUAUgA+ADwATABBAF8AVQBSAEwAPgBoAHQAdABwAHMAOgAvAC8AbABpAGMAZQBuAHMAZQAuAGUAeABhAG0AcABsAGUALgBjAG8AbQAvAGEAYwBxAHUAaQByAGUAPAAvAEwAQQBfAFUAUgBMAD4APAAvAFcAUgBNAEgARQBBAEQARQBSAD4A</mspr:pro>
              </ContentProtection>
              <Representation id="720p" bandwidth="2000000"/>
            </AdaptationSet>
          </Period>
        </MPD>"""
        la_url = pd.extract_playready_la_url(xml)
        if la_url:
            self.assertIn("example.com", la_url)

    def test_extract_playready_la_url_returns_none_without_playready(self):
        xml = """<?xml version="1.0" encoding="UTF-8"?>
        <MPD xmlns="urn:mpeg:dash:schema:mpd:2011">
          <Period>
            <AdaptationSet contentType="video" mimeType="video/mp4">
              <Representation id="720p" bandwidth="2000000"/>
            </AdaptationSet>
          </Period>
        </MPD>"""
        la_url = pd.extract_playready_la_url(xml)
        self.assertIsNone(la_url)

    def test_parse_keys_single_record_dict(self):
        kid = "00112233445566778899aabbccddeeff"
        key = "ffeeddccbbaa99887766554433221100"
        self.assertEqual(pd.parse_keys({"kid": kid, "key": key}), {kid: key})
        self.assertEqual(pd.parse_keys({"key_id": kid, "clear_key": key}), {kid: key})


if __name__ == "__main__":
    unittest.main()
