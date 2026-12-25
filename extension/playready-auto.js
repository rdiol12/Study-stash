// End-to-end PlayReady pipeline helper:
//   1. Acquire license & persist keys locally in %LOCALAPPDATA%\StudyStash\PlayReady\keys.json
//   2. Download the stream URL (DASH/HLS/MP4) to disk
//   3. Decrypt & verify with mp4info / mp4decrypt / ffprobe
// Runs entirely through the native host so content keys never enter extension JS.
import {
  nativePlayReadyLicense,
  nativePlayReadyDecrypt,
  nativePlayReadyDownloadAndDecrypt,
} from "./native.js";

export async function autoPlayReadyDecrypt({
  pssh,
  licenseUrl,
  headers = {},
  streamUrl = null,
  filename = "video.mp4",
  videosDir = null,
  outDir = null,
  resume = true,
  onProgress = null,
}) {
  if (pssh && licenseUrl) {
    await nativePlayReadyLicense({ pssh, licenseUrl, headers });
  }
  if (streamUrl) {
    return nativePlayReadyDownloadAndDecrypt({
      streamUrl,
      outDir: outDir || videosDir,
      filename,
      headers,
      licenseUrl: licenseUrl || null,
      resume,
      onProgress,
    });
  }
  return nativePlayReadyDecrypt({ videosDir, outDir, resume });
}
