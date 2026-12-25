// Talks to the local helper registered via native messaging.
//
// It exists to escape one hard limit: chrome.downloads can only write beneath
// the browser's download folder. The helper moves finished courses anywhere on
// disk, so downloads still run in the background with no tab open.
//
// Only paths cross this channel, never file contents -- native messaging is a
// length-prefixed JSON pipe, and pushing video through it as base64 would be
// both slow and pointless when the file is already on disk.

const HOST = "com.study_stash.host";

function call(payload, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("the helper did not respond — is it installed?"));
    }, timeoutMs);

    try {
      chrome.runtime.sendNativeMessage(HOST, payload, (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const err = chrome.runtime.lastError;
        if (err) {
          reject(new Error(err.message || "helper unavailable"));
          return;
        }
        if (!res) {
          reject(new Error("empty reply from the helper"));
          return;
        }
        if (!res.ok) {
          reject(new Error(res.error || "helper reported an error"));
          return;
        }
        resolve(res);
      });
    } catch (err) {
      clearTimeout(timer);
      reject(err);
    }
  });
}

/** Like call(), but over a port so the helper can send progress ticks
 *  ({ progress: true, ... }) before its final reply. */
function callWithProgress(payload, onProgress, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    let port;
    try { port = chrome.runtime.connectNative(HOST); } catch (err) { reject(err); return; }
    let done = false;
    let timer = null;
    const finish = (fn, arg) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { port.disconnect(); } catch { /* already gone */ }
      fn(arg);
    };
    timer = setTimeout(() => finish(reject, new Error("the helper did not respond — is it installed?")), timeoutMs);
    port.onDisconnect.addListener(() => {
      const err = chrome.runtime.lastError;
      finish(reject, new Error((err && err.message) || "the helper disconnected — is it installed?"));
    });
    port.onMessage.addListener((msg) => {
      if (msg && msg.progress) {
        try { onProgress(msg); } catch { /* a UI hiccup must not kill the download */ }
        return;
      }
      if (!msg || !msg.ok) finish(reject, new Error((msg && msg.error) || "helper reported an error"));
      else finish(resolve, msg);
    });
    try { port.postMessage({ ...payload, progress: true }); } catch (err) { finish(reject, err); }
  });
}

const callMaybeProgress = (payload, onProgress, timeoutMs) =>
  onProgress ? callWithProgress(payload, onProgress, timeoutMs) : call(payload, timeoutMs);

export async function nativePing() {
  return call({ op: "ping" }, 4000);
}

export async function nativeAvailable() {
  try {
    await nativePing();
    return true;
  } catch {
    return false;
  }
}

/** Device files dropped into extension/cdm, found by extension (*.wvd, *.prd). */
export const nativeCdmScan = () => call({ op: "cdm-scan" }, 15000);
export const nativeDrives = () => call({ op: "drives" }, 15000);
export const nativeList = (path) => call({ op: "list", path }, 20000);
/** Every file and folder under a library folder, a few levels deep (helper 1.2+). */
export const nativeScan = (path) => call({ op: "scan", path }, 30000);
export const nativeMkdir = (path) => call({ op: "mkdir", path }, 20000);

/** Self-update of the git-cloned install (see native/updater.py). */
export const nativeUpdateCheck = () => call({ op: "update-check" }, 90000);
export const nativeUpdateApply = () => call({ op: "update-apply" }, 3 * 60 * 1000);

/** Merge-move a finished course tree to its final home. Generous timeout:
 *  moving across drives copies the bytes. */
export const nativeMove = (from, to) => call({ op: "move", from, to }, 30 * 60 * 1000);

/** Which of these absolute paths already exist as non-empty files.
 *  Returns a { path: size|false } map; {} if the helper is unavailable. */
export async function nativeExists(paths) {
  try { const r = await call({ op: "exists", paths }, 20000); return (r && r.present) || {}; }
  catch { return {}; }
}

/**
 * Stream a file to disk through a persistent native-messaging port, writing it
 * straight to `path` — no chrome.downloads, so Brave never shows a Save As
 * dialog. `getNextChunk()` returns the next base64 chunk, or null when done.
 */
export function nativeWriteFile(path, getNextChunk, id = `w${Date.now()}-${Math.floor(Math.random() * 1e6)}`) {
  return new Promise((resolve, reject) => {
    let port;
    try { port = chrome.runtime.connectNative(HOST); } catch (err) { reject(err); return; }
    let done = false;
    let pending = null;
    const finish = (fn, arg) => { if (done) return; done = true; try { port.disconnect(); } catch { /* already gone */ } fn(arg); };
    port.onDisconnect.addListener(() => {
      const err = chrome.runtime.lastError;
      finish(reject, new Error((err && err.message) || "the helper disconnected — is it installed?"));
    });
    port.onMessage.addListener((msg) => { const p = pending; pending = null; if (p) p(msg); });
    const send = (m) => new Promise((res, rej) => { pending = res; try { port.postMessage(m); } catch (err) { rej(err); } });
    (async () => {
      let r = await send({ op: "write-begin", id, path });
      if (!r || !r.ok) throw new Error((r && r.error) || "write-begin failed");
      for (;;) {
        const b64 = await getNextChunk();
        if (!b64) break;
        r = await send({ op: "write-chunk", id, b64 });
        if (!r || !r.ok) throw new Error((r && r.error) || "write-chunk failed");
      }
      r = await send({ op: "write-end", id });
      if (!r || !r.ok) throw new Error((r && r.error) || "write-end failed");
      finish(resolve, r);
    })().catch((err) => finish(reject, err instanceof Error ? err : new Error(String(err))));
  });
}


/** PlayReady credentials remain inside the native host; only opaque session IDs cross to the extension. */
export const nativePlayReadyOpen = () => call({ op: "playready-open" }, 15000);
export const nativePlayReadyClose = (sessionId) => call({ op: "playready-close", sessionId }, 15000);
export const nativePlayReadyTestLicense = (pssh) => call({ op: "playready-test-license", pssh }, 60000);
export const nativePlayReadyStatus = () => call({ op: "playready-status" }, 15000);
export const nativePlayReadyLicense = ({ pssh, licenseUrl, headers = {} }) =>
  call({ op: "playready-license", pssh, licenseUrl, headers }, 60000);
export const nativePlayReadyInstall = ({ name, prdBase64, licenseHosts = [], onProgress = null }) =>
  callMaybeProgress({ op: "playready-install", name, prdBase64, licenseHosts }, onProgress, 16 * 60 * 1000);
export const nativePlayReadyStart = () =>
  call({ op: "playready-start" }, 45000);
export const nativePlayReadyDecrypt = ({ videosDir, outDir = null, resume = true }) =>
  call({ op: "playready-decrypt", videosDir, outDir, resume }, 30 * 60 * 1000);
export const nativePlayReadyDownloadAndDecrypt = ({
  streamUrl,
  outDir,
  filename = "video.mp4",
  headers = {},
  licenseUrl = null,
  resume = true,
  onProgress = null,
}) =>
  callMaybeProgress(
    { op: "playready-download-and-decrypt", streamUrl, outDir, filename, headers, licenseUrl, resume },
    onProgress,
    30 * 60 * 1000
  );

export const nativeDashDownload = ({ url, output, referer = "", headers = [], onProgress = null }) =>
  callMaybeProgress({ op: "dash-download", url, output, referer, headers }, onProgress, 30 * 60 * 1000);
