// Course lecture downloads (plain HLS from the site's Wowza player, no DRM).
//
// The stream URL comes from the tab sniffer (sniffer.js) or, for a direct
// <video src>, from the content script (course-site.js). HLS is transmuxed to MP4
// by the same offscreen worker the 1080p path uses ("hls-build"), then written
// through the native helper when a "Save to" folder is set, else handed to
// chrome.downloads. Nothing here touches the DRM engine.

import { getSettings } from "./common.js";
import { nativeWriteFile, nativeExists, nativeMove, nativeDashDownload } from "./native.js";
import { acquireSlot, releaseSlot } from "./gate.js";
import { registerDownloadName } from "./name-guard.js";

const JOBS_KEY = "course.jobs";
const FOLDER = "Course";
const RULE_BASE = 4200; // session DNR rule ids used for the Referer override
const STALE_MS = 45000;

// jobs this service-worker instance is actually driving; anything "running" in
// storage but absent here was orphaned by a worker restart
const live = new Set();
let seq = 0;

async function allJobs() { return (await chrome.storage.local.get(JOBS_KEY))[JOBS_KEY] || {}; }

// serialize writes: progress ticks and status changes race on the same map
let writeChain = Promise.resolve();
function saveJob(patch, { create = false } = {}) {
  const run = async () => {
    const jobs = await allJobs();
    if (!jobs[patch.id] && !create) return null; // removed meanwhile; don't resurrect
    jobs[patch.id] = { ...(jobs[patch.id] || {}), ...patch, updatedAt: Date.now() };
    await chrome.storage.local.set({ [JOBS_KEY]: jobs });
    return jobs[patch.id];
  };
  const result = writeChain.then(run, run);
  writeChain = result.catch(() => {});
  return result;
}

// segment progress from the offscreen worker; the last few percent are the save
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== "hls-progress") return;
  const id = String(msg.jobId || "");
  if (!id.startsWith("pu-") || !live.has(id)) return;
  const percent = msg.segTotal ? Math.min(95, Math.round((95 * msg.segDone) / msg.segTotal)) : 0;
  saveJob({ id, percent, stage: msg.stage || "" }).catch(() => {});
});

async function ensureOffscreen() {
  if (chrome.offscreen.hasDocument && (await chrome.offscreen.hasDocument())) return;
  try {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["BLOBS"],
      justification: "Assemble MP4 files from HLS video segments in memory before saving them.",
    });
  } catch (err) { if (!/single offscreen/i.test(err.message || "")) throw err; }
}

function safeName(title) {
  const t = String(title || "")
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(0, 120);
  return t || "Course Lecture";
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** An absolute path under <target>\\<folder> that does not exist yet, so two
 *  lectures with the same page title never overwrite each other. */
async function freeNativePath(target, name, folder) {
  const dir = target.replace(/[\/\\]+$/, "") + "\\" + (folder || FOLDER) + "\\";
  const cands = [`${dir}${name}.mp4`];
  for (let i = 2; i <= 20; i += 1) cands.push(`${dir}${name} (${i}).mp4`);
  const present = await nativeExists(cands);
  return cands.find((c) => !present[c]) || `${dir}${name} [${stamp()}].mp4`;
}

function numberedName(name, videoIndex) {
  if (!videoIndex || videoIndex < 1) return name;
  const pad = String(videoIndex).padStart(2, "0");
  return `${pad} - ${name}`;
}

/** Wowza setups commonly check the Referer. A fetch from the extension cannot
 *  set it, so a session rule scoped to requests THIS extension makes to the
 *  stream host sets it for the duration of one download. Best-effort. */
async function withReferer(streamUrl, referer, fn) {
  const dnr = chrome.declarativeNetRequest;
  let ruleId = null;
  if (dnr && dnr.updateSessionRules && referer) {
    try {
      const id = RULE_BASE + ((seq += 1) % 500);
      await dnr.updateSessionRules({
        removeRuleIds: [id],
        addRules: [{
          id,
          priority: 1,
          action: {
            type: "modifyHeaders",
            requestHeaders: [
              { header: "Referer", operation: "set", value: referer },
              { header: "Origin", operation: "set", value: new URL(referer).origin },
            ],
          },
          condition: {
            requestDomains: [new URL(streamUrl).hostname],
            initiatorDomains: [chrome.runtime.id],
            resourceTypes: ["xmlhttprequest"],
          },
        }],
      });
      ruleId = id;
    } catch (err) {
      console.warn("course: referer rule not applied:", err && err.message);
    }
  }
  try {
    return await fn();
  } finally {
    if (ruleId != null) dnr.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
  }
}

/** Start a chrome.downloads download and wait for it to finish. */
function browserDownload(opts, onProgress) {
  return new Promise((resolve, reject) => {
    chrome.downloads.download({ conflictAction: "uniquify", saveAs: false, ...opts }, (id) => {
      if (chrome.runtime.lastError || id === undefined) {
        reject(new Error((chrome.runtime.lastError && chrome.runtime.lastError.message) || "download refused"));
        return;
      }
      // polling doubles as a keep-alive for the service worker
      const timer = setInterval(async () => {
        try {
          const [item] = await chrome.downloads.search({ id });
          if (!item) { clearInterval(timer); reject(new Error("download disappeared")); return; }
          if (item.state === "complete") { clearInterval(timer); resolve(item); return; }
          if (item.state === "interrupted") { clearInterval(timer); reject(new Error(item.error || "download interrupted")); return; }
          if (onProgress && item.totalBytes > 0) onProgress(item.bytesReceived / item.totalBytes, id);
          else if (onProgress) onProgress(0, id);
        } catch { /* transient; next tick */ }
      }, 1500);
    });
  });
}

async function runDirect(id, spec, titleName, nativeTarget, folder) {
  // a direct file has a real name of its own; prefer it over the generic title
  let name = titleName;
  if (name === "Course Lecture") {
    try {
      const base = decodeURIComponent(new URL(spec.url).pathname.split("/").pop() || "").replace(/\.mp4$/i, "");
      if (base) name = safeName(base);
    } catch { /* keep the title */ }
  }
  // without this the name guard lets the browser fall back to the URL's own
  // file name in the Downloads root, ignoring the Course folder
  const filename = `${folder || FOLDER}/${name}.mp4`;
  registerDownloadName(spec.url, filename);
  const item = await browserDownload(
    { url: spec.url, filename },
    (frac, downloadId) => { saveJob({ id, percent: Math.min(98, Math.round(98 * frac)), downloadId }).catch(() => {}); },
  );
  let output = item.filename;
  if (nativeTarget) {
    try {
      const dest = await freeNativePath(nativeTarget, name, folder);
      await nativeMove(item.filename, dest);
      output = dest;
    } catch (err) {
      console.warn("course: move failed, file left in Downloads:", err && err.message);
    }
  }
  return { output, bytes: item.fileSize || item.totalBytes || 0 };
}

async function runHls(id, spec, name, nativeTarget, folder) {
  await ensureOffscreen();
  let res;
  try {
    res = await withReferer(spec.url, spec.referer, () => chrome.runtime.sendMessage({
      target: "offscreen", type: "hls-build", jobId: id, index: 0,
      masterUrl: spec.url, rejectEncrypted: true,
    }));
  } catch (err) {
    throw new Error(`transmux worker unreachable: ${err.message}`);
  }
  if (!res || !res.ok) throw new Error((res && res.error) || "no reply from the transmux worker");
  try {
    await saveJob({ id, percent: 96, stage: "saving" });
    let output;
    if (res.bytesId && nativeTarget) {
      const dest = await freeNativePath(nativeTarget, name, folder);
      let offset = 0;
      await nativeWriteFile(dest, async () => {
        const c = await chrome.runtime.sendMessage({ target: "offscreen", type: "bytes-chunk", bytesId: res.bytesId, offset });
        if (!c || !c.ok) throw new Error((c && c.error) || "failed to read the assembled video");
        offset = c.next;
        return c.b64 || null; // "" ends the stream
      });
      output = dest;
    } else {
      // no folder set: blob via chrome.downloads; the stamp keeps same-titled
      // lectures apart because the name guard saves registered names as-is
      const filename = `${folder || FOLDER}/${name} [${stamp()}].mp4`;
      registerDownloadName(res.blobUrl, filename);
      const item = await browserDownload({ url: res.blobUrl, filename });
      output = item.filename || filename;
    }
    return { output, bytes: res.size, height: res.height };
  } finally {
    chrome.runtime.sendMessage({ target: "offscreen", type: "bytes-free", bytesId: res.bytesId }).catch(() => {});
    chrome.runtime.sendMessage({ target: "offscreen", type: "hls-revoke", blobUrl: res.blobUrl }).catch(() => {});
  }
}

async function runDash(id, spec, name, nativeTarget, folder) {
  await saveJob({ id, percent: 5, stage: "downloading DASH" });
  if (!nativeTarget) throw new Error("DASH downloads require a Save-to folder — set one in the popup (Browse button).");
  const dest = await freeNativePath(nativeTarget, name, folder);
  const headers = (spec.headers || []).filter((h) => /^(cookie|referer|origin|user-agent):/i.test(h));
  const res = await nativeDashDownload({
    url: spec.url,
    output: dest,
    referer: spec.referer || "",
    headers,
    onProgress: (p) => {
      if (!live.has(id)) return;
      const patch = { id, stage: p.stage || "downloading DASH" };
      if (p.percent != null) patch.percent = Math.max(5, Math.min(98, p.percent));
      saveJob(patch).catch(() => {});
    },
  });
  return { output: res.output || dest, bytes: res.size || 0 };
}

async function run(id, spec) {
  await acquireSlot(); // same global cap as the other download pools
  try {
    const cur = (await allJobs())[id];
    if (!cur || cur.status === "cancelled") return;
    await saveJob({ id, status: "running" });
    const { nativeTarget } = await getSettings();
    const rawName = safeName(spec.title);
    const name = numberedName(rawName, spec.videoIndex);
    const folder = spec.courseName || FOLDER;
    let out;
    if (spec.kind === "mp4") out = await runDirect(id, spec, name, nativeTarget, folder);
    else if (spec.kind === "dash") out = await runDash(id, spec, name, nativeTarget, folder);
    else out = await runHls(id, spec, name, nativeTarget, folder);
    await saveJob({ id, status: "done", percent: 100, stage: "", finished: Date.now(), ...out });
    try {
      chrome.notifications.create({
        type: "basic",
        iconUrl: chrome.runtime.getURL("icons/icon128.png"),
        title: "Course lecture saved",
        message: String(out.output || name),
      });
    } catch { /* cosmetic */ }
  } catch (err) {
    const cur = (await allJobs())[id];
    if (cur && cur.status !== "cancelled") {
      await saveJob({ id, status: "failed", error: err.message || String(err), finished: Date.now() });
    }
  } finally {
    live.delete(id);
    releaseSlot();
  }
}

/** Queue one lecture. spec: { url, kind: "hls"|"mp4", title, referer, tabId }. */
export async function startCourseJob(spec) {
  const jobs = await allJobs();
  const dup = Object.values(jobs).find((j) => j.url === spec.url && live.has(j.id));
  if (dup) return { id: dup.id, duplicate: true };
  seq += 1;
  const id = `pu-${Date.now()}-${seq}`;
  live.add(id);
  await saveJob({
    id, status: "queued", percent: 0, url: spec.url, kind: spec.kind,
    title: safeName(spec.title), tabId: spec.tabId, createdAt: Date.now(),
    courseName: spec.courseName || null, videoIndex: spec.videoIndex || null,
  }, { create: true });
  run(id, spec).catch(() => {});
  return { id };
}

/** Every job, newest first. Marks jobs orphaned by a worker restart as failed. */
export async function listCourseJobs() {
  const out = [];
  for (const j of Object.values(await allJobs())) {
    let job = j;
    const active = j.status === "running" || j.status === "queued";
    if (active && !live.has(j.id) && Date.now() - (j.updatedAt || 0) > STALE_MS) {
      job = (await saveJob({
        id: j.id, status: "failed", finished: Date.now(),
        error: "interrupted (the browser suspended the extension) — press Download again",
      })) || j;
    }
    out.push(job);
  }
  out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return out;
}

export async function cancelCourseJob(id) {
  const job = (await allJobs())[id];
  if (!job) return { ok: true };
  if (job.status === "running" || job.status === "queued") {
    await saveJob({ id, status: "cancelled", finished: Date.now() });
    chrome.runtime.sendMessage({ target: "offscreen", type: "hls-cancel", jobId: id, index: 0 }).catch(() => {});
    if (job.downloadId != null) { try { await chrome.downloads.cancel(job.downloadId); } catch { /* gone */ } }
  }
  return { ok: true };
}

export async function removeCourseJob(id) {
  await cancelCourseJob(id);
  const run = async () => {
    const jobs = await allJobs();
    delete jobs[id];
    await chrome.storage.local.set({ [JOBS_KEY]: jobs });
  };
  const result = writeChain.then(run, run);
  writeChain = result.catch(() => {});
  await result;
  return { ok: true };
}

/** Drop finished/failed/cancelled jobs; returns how many were removed. */
export async function clearCourseJobs() {
  let removed = 0;
  for (const j of await listCourseJobs()) {
    if (["done", "failed", "cancelled"].includes(j.status)) { await removeCourseJob(j.id); removed += 1; }
  }
  return removed;
}
