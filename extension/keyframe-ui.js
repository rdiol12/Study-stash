// Controller for keyframe.html. Talks only to the background worker over the
// vv:* message router, which owns the native-bridge connection. Keeps nothing
// of its own — the bridge is the source of truth; this just renders and polls.

const $ = (id) => document.getElementById(id);

/** Send a vv op to the background worker; resolve its data or throw its error. */
function vv(type, extra = {}) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, ...extra }, (res) => {
      const err = chrome.runtime.lastError;
      if (err) return reject(new Error(err.message));
      if (!res) return reject(new Error("no response from the extension worker"));
      res.ok ? resolve(res.data) : reject(new Error(res.error || "bridge error"));
    });
  });
}

function banner(msg, kind = "error") {
  const b = $("banner");
  b.textContent = msg;
  b.className = kind === "error" ? "banner" : "banner info";
  b.hidden = !msg;
}

function pill(el, text, cls) {
  el.textContent = text;
  el.className = `pill ${cls}`;
}

function pr(type, extra = {}) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, ...extra }, (res) => {
      const err = chrome.runtime.lastError;
      if (err) return reject(new Error(err.message));
      if (!res) return reject(new Error("no response from the extension worker"));
      res.ok ? resolve(res.data) : reject(new Error(res.error || "PlayReady error"));
    });
  });
}

function renderPlayReadySession(el, status) {
  if (!el) return;
  const state = status?.state || "INACTIVE";
  const map = {
    INACTIVE: ["Session: closed / inactive", "pill-wait"],
    STARTING: ["Session: starting", "pill-wait"],
    ACTIVE: ["Session: active", "pill-ok"],
    STOPPING: ["Session: stopping", "pill-wait"],
    ERROR: [status.error ? `Session: error (${status.error})` : "Session: error", "pill-bad"],
  };
  const [label, cls] = map[state] || ["Session: unknown", "pill-wait"];
  pill(el, label, cls);
}

// ------------------------------------------------------------- status

async function refreshStatus() {
  try {
    const eng = await vv("vv:engine-status");
    pill($("pBridge"), "standalone", "pill-ok");
    pill($("pEngine"), eng.ready ? "engine ready" : "engine missing",
         eng.ready ? "pill-ok" : "pill-wait");
    $("btnSetup").textContent = "Engine ready (built in)";
  } catch (err) {
    pill($("pBridge"), "worker down", "pill-bad");
    pill($("pEngine"), "engine ?", "pill-wait");
    $("setupHint").textContent = "Extension worker not reachable — try reloading the extension.";
  }
  try {
    const cdm = await vv("vv:cdm-status");
    pill($("pCdm"), cdm.available ? `Widevine CDM ×${cdm.count}` : "no Widevine CDM",
         cdm.available ? "pill-ok" : "pill-wait");
  } catch {
    pill($("pCdm"), "Widevine ?", "pill-wait");
  }
  try {
    const prStatus = await vv("vv:playready-status");
    pill($("pPlayReady"), prStatus.available ? "PlayReady service online" : "PlayReady service offline",
      prStatus.available ? "pill-ok" : "pill-wait");
    const devicePill = $("pPlayReadyDevice");
    if (devicePill) {
      const validated = prStatus.deviceValidated === true;
      const failed = Boolean(prStatus.validationError);
      pill(devicePill,
        validated ? `PlayReady device valid · SL ${prStatus.securityLevel}` :
          failed ? "PlayReady device invalid" : "PlayReady device not validated",
        validated ? "pill-ok" : failed ? "pill-bad" : "pill-wait");
      devicePill.title = prStatus.validationError || "Validated by upstream pyplayready Device.load()";
    }
  } catch {
    pill($("pPlayReady"), "PlayReady service ?", "pill-wait");
    const devicePill = $("pPlayReadyDevice");
    if (devicePill) pill(devicePill, "PlayReady device status unavailable", "pill-wait");
  }
  try {
    const session = await pr("playready:status");
    renderPlayReadySession($("pPlayReadySession"), session);
  } catch {
    pill($("pPlayReadySession"), "Session: unavailable", "pill-wait");
  }
}

// ------------------------------------------------------------- automatic stream capture
let capturedManifestUrl = "";
let testVideoObjectUrl = "";

function safeEndpoint(value) {
  if (!value) return "not detected";
  try {
    const u = new URL(value);
    return `${u.origin}${u.pathname} (query hidden)`;
  } catch {
    return "detected (URL omitted)";
  }
}

async function refreshCapture() {
  const status = $("captureStatus");
  const details = $("captureDetails");
  const use = $("btnUseCapture");
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.id == null) {
      status.textContent = "No active browser tab.";
      use.disabled = true;
      return;
    }
    const stream = await vv("vv:stream-info", { tabId: tab.id });
    if (!stream || !stream.url) {
      capturedManifestUrl = "";
      status.textContent = "No DASH/HLS manifest detected in this tab yet. Start playback, then wait a few seconds.";
      details.textContent = "";
      use.disabled = true;
      return;
    }
    capturedManifestUrl = stream.url;
    status.textContent = `Detected ${String(stream.type || "media").toUpperCase()} manifest in: ${tab.title || tab.url || "active tab"}`;
    details.textContent = `Manifest: ${safeEndpoint(stream.url)} · License request: ${safeEndpoint(stream.license_url)} · DRM signal: ${stream.drm ? "license request observed" : "not observed"}`;
    use.disabled = false;
    // Fill the URL field only when it is empty or still contains our last
    // automatically captured value; never overwrite text the user is editing.
    if (document.activeElement !== $("url") &&
        (!$("url").value || $("url").value === $("url").dataset.autoCaptured)) {
      $("url").value = stream.url;
      $("url").dataset.autoCaptured = stream.url;
    }
  } catch (err) {
    status.textContent = `Capture status unavailable: ${err.message}`;
    details.textContent = "";
    use.disabled = true;
  }
}

$("btnCaptureRefresh").addEventListener("click", refreshCapture);
$("btnUseCapture").addEventListener("click", () => {
  if (!capturedManifestUrl) return;
  $("url").value = capturedManifestUrl;
  $("url").dataset.autoCaptured = capturedManifestUrl;
  banner("Captured manifest copied into the Stream / page URL field.", "ok");
});

// ------------------------------------------------------------- EME capability diagnostics
const EME_PROBES = [
  { name: "PlayReady", keySystem: "com.microsoft.playready" },
  { name: "Widevine", keySystem: "com.widevine.alpha" },
  { name: "Clear Key (standard EME test)", keySystem: "org.w3.clearkey" },
];

async function probeKeySystem(keySystem) {
  if (typeof navigator.requestMediaKeySystemAccess !== "function") {
    return { supported: false, reason: "EME API unavailable" };
  }
  const configurations = [
    {
      initDataTypes: ["cenc"],
      distinctiveIdentifier: "optional",
      persistentState: "optional",
      sessionTypes: ["temporary"],
      audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"' }],
      videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }],
    },
    {
      initDataTypes: ["cenc"],
      sessionTypes: ["temporary"],
      videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }],
    },
  ];
  let lastError = "";
  for (const config of configurations) {
    try {
      const access = await navigator.requestMediaKeySystemAccess(keySystem, [config]);
      return { supported: true, keySystem: access.keySystem, configuration: access.getConfiguration() };
    } catch (error) {
      lastError = error?.name || error?.message || "Not accepted";
    }
  }
  return { supported: false, reason: lastError || "Not accepted" };
}

async function runEmeDiagnostics() {
  const status = $("emeProbeStatus");
  const results = $("emeProbeResults");
  const button = $("btnEmeProbe");
  button.disabled = true;
  status.textContent = "Testing browser EME and key-system availability…";
  results.replaceChildren();
  try {
    const apiAvailable = typeof navigator.requestMediaKeySystemAccess === "function";
    const summary = document.createElement("p");
    summary.textContent = `EME API: ${apiAvailable ? "available" : "not available"} · Secure context: ${window.isSecureContext ? "yes" : "no"} · Browser: ${navigator.userAgent}`;
    results.append(summary);
    if (!apiAvailable) {
      status.textContent = "This page cannot access the Encrypted Media Extensions API.";
      return;
    }
    for (const item of EME_PROBES) {
      const result = await probeKeySystem(item.keySystem);
      const line = document.createElement("p");
      line.textContent = `${item.name} (${item.keySystem}): ${result.supported ? "SUPPORTED — browser granted MediaKeySystemAccess" : "not supported / rejected (" + result.reason + ")"}`;
      results.append(line);
    }
    status.textContent = "EME capability test complete. This checks browser key-system access only—not a provider license or successful decryption.";
  } catch (error) {
    status.textContent = `EME test failed: ${error.message}`;
  } finally {
    button.disabled = false;
  }
}

$("btnEmeProbe").addEventListener("click", runEmeDiagnostics);

// ------------------------------------------------------------- local PlayReady test-file inspection
function findPlayReadyPsshBoxes(buffer) {
  const view = new DataView(buffer);
  const boxes = [];
  const containers = new Set(["moov", "trak", "mdia", "minf", "stbl", "sinf", "schi", "moof", "traf", "mvex", "edts"]);
  const systemId = "9a04f07998404286ab92e65be0885f95";
  function scan(start, end, depth = 0) {
    if (depth > 12) return;
    let offset = start;
    while (offset + 8 <= end) {
      let size = view.getUint32(offset);
      const type = String.fromCharCode(view.getUint8(offset + 4), view.getUint8(offset + 5), view.getUint8(offset + 6), view.getUint8(offset + 7));
      let header = 8;
      if (size === 1) {
        if (offset + 16 > end) break;
        size = view.getUint32(offset + 8) * 4294967296 + view.getUint32(offset + 12); header = 16;
        if (!Number.isSafeInteger(size)) break;
      } else if (size === 0) size = end - offset;
      if (size < header || offset + size > end) break;
      if (type === "pssh" && size >= header + 24) {
        const p = offset + header + 4;
        let id = "";
        for (let i = 0; i < 16; i++) id += view.getUint8(p + i).toString(16).padStart(2, "0");
        if (id === systemId) {
          const bytes = new Uint8Array(buffer, offset, size);
          let binary = "";
          for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
          boxes.push(btoa(binary));
        }
      } else if (containers.has(type)) scan(offset + header, offset + size, depth + 1);
      offset += size;
    }
  }
  scan(0, buffer.byteLength);
  return boxes;
}

let selectedPlayReadyPssh = "";
$("playReadyTestFile").addEventListener("change", async (event) => {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  const status = $("playReadyTestStatus");
  $("btnPlayReadyTest").disabled = true;
  selectedPlayReadyPssh = "";
  status.textContent = "Inspecting " + file.name + " (" + (file.size / 1048576).toFixed(1) + " MiB)…";
  try {
    const boxes = findPlayReadyPsshBoxes(await file.arrayBuffer());
    if (!boxes.length) throw new Error("No PlayReady PSSH box was found in this MP4.");
    const playReadyProbe = await probeKeySystem("com.microsoft.playready");
    const eme = playReadyProbe.supported ? "browser grants PlayReady EME access" : "PlayReady EME is not available in this browser";

    selectedPlayReadyPssh = boxes[0];
    status.textContent = "File: " + file.name + " · PlayReady PSSH found (" + boxes.length + " box(es)) · " + eme + ". Ready to test Microsoft’s license endpoint.";
    $("btnPlayReadyTest").disabled = false;
    if (testVideoObjectUrl) URL.revokeObjectURL(testVideoObjectUrl);
    testVideoObjectUrl = URL.createObjectURL(file);
    $("playReadyTestVideo").src = testVideoObjectUrl;
    $("playReadyTestVideo").style.display = "block";
  } catch (err) { status.textContent = "Could not inspect this file: " + err.message; }
});

$("btnPlayReadyTest").addEventListener("click", async () => {
  if (!selectedPlayReadyPssh) return;
  const button = $("btnPlayReadyTest");
  const status = $("playReadyTestStatus");
  button.disabled = true;
  status.textContent = "Sending PlayReady challenge to Microsoft’s official test license server…";
  try {
    const result = await vv("vv:playready-test-license", { pssh: selectedPlayReadyPssh });
    status.textContent = "Microsoft test license accepted. pyplayready returned " + result.keyCount + " key record(s); keys were discarded and not shown or saved.";
  } catch (err) {
    status.textContent = "Microsoft test license failed: " + err.message;
    button.disabled = false;
  }
});

// ------------------------------------------------------------- jobs

const STATUS_ORDER = { running: 0, resolving: 1, queued: 2, paused: 3, failed: 4, done: 5, cancelled: 6 };

async function refreshJobs() {
  if (!$("jobs")) return; // job list moved to the main popup; this page is settings only
  let jobs;
  try {
    jobs = await vv("vv:jobs");
  } catch {
    $("jobs").innerHTML = '<p class="muted">Bridge not reachable.</p>';
    return;
  }
  jobs.sort((a, b) => (STATUS_ORDER[a.status] - STATUS_ORDER[b.status]) || (b.created - a.created));
  if (!jobs.length) {
    $("jobs").innerHTML = '<p class="muted">No jobs yet.</p>';
    return;
  }
  $("jobs").innerHTML = "";
  for (const j of jobs) {
    const title = (j.meta && j.meta.title) || j.output || j.url || j.id;
    const mb = j.bytes_total ? ` · ${(j.bytes_done / 1048576).toFixed(0)}/${(j.bytes_total / 1048576).toFixed(0)} MB` : "";
    const sp = j.speed ? ` · ${j.speed}` : "";
    const eta = j.eta ? ` · ETA ${j.eta}` : "";
    const el = document.createElement("div");
    el.className = "job";
    el.innerHTML = `
      <div class="top">
        <strong>${escapeHtml(title)}</strong>
        <span class="st-${j.status}">${j.status}${j.phase ? " · " + escapeHtml(j.phase) : ""}</span>
      </div>
      <div class="bar"><span style="width:${Math.max(0, Math.min(100, j.percent || 0))}%"></span></div>
      <div class="meta">${j.percent || 0}%${mb}${sp}${eta}${j.error ? " · " + escapeHtml(j.error) : ""}</div>
      <div class="actions"></div>`;
    const acts = el.querySelector(".actions");
    if (["queued", "resolving", "running"].includes(j.status)) acts.append(btn("Cancel", "link-danger", () => act("vv:cancel", j.id)));
    if (["failed", "cancelled"].includes(j.status)) acts.append(btn("Retry", "secondary", () => act("vv:retry", j.id)));
    $("jobs").append(el);
  }
}

function btn(label, cls, onClick) {
  const b = document.createElement("button");
  b.textContent = label;
  b.className = cls;
  b.addEventListener("click", onClick);
  return b;
}

async function act(type, id) {
  try { await vv(type, { id }); await refreshJobs(); }
  catch (err) { banner(err.message); }
}

// ------------------------------------------------------------- watchlist

async function refreshWatches() {
  if (!$("watches")) return; // watchlist UI removed; settings-only page
  let watches;
  try { watches = await vv("vv:watch-list"); }
  catch { $("watches").innerHTML = ""; return; }
  if (!watches.length) { $("watches").innerHTML = '<p class="muted">Nothing watched.</p>'; return; }
  $("watches").innerHTML = "";
  for (const w of watches) {
    const el = document.createElement("div");
    el.className = "job";
    el.innerHTML = `<div class="top"><strong>${escapeHtml(w.title || w.id)}</strong>
      <span class="muted">${w.enabled ? "on" : "off"}</span></div>`;
    el.querySelector(".top").append(btn("Remove", "link-danger", async () => {
      await vv("vv:watch-remove", { id: w.id }); refreshWatches();
    }));
    $("watches").append(el);
  }
}

// ------------------------------------------------------------- form

function jobFromForm() {
  const job = {};
  const url = $("url").value.trim();
  if (url) job.url = url;
  const title = $("title").value.trim();
  if (title) job.title = title;
  if ($("drm").checked) {
    job.drm = $("drmSystem")?.value || "auto";
    const lic = $("licenseUrl").value.trim();
    if (lic) job.license_url = lic;
  }
  for (const k of ["service", "search", "season", "episode"]) {
    const v = $(k).value.trim();
    if (v) job[k] = v;
  }
  const authHost = $("authHost").value.trim();
  return { job, authHost, resolveFirst: $("drm").checked };
}

async function doDownload() {
  const { job, authHost, resolveFirst } = jobFromForm();
  if (!job.url && !(job.service && job.search)) {
    return banner("Give a URL, or a provider service + search.");
  }
  banner("");
  try {
    await vv("vv:submit", { job, authHost: authHost || undefined, resolveFirst });
    await refreshJobs();
  } catch (err) {
    banner(err.message);
  }
}

async function doWatch() {
  const { job } = jobFromForm();
  if (!job.service && !job.url) return banner("Watchlist needs a provider service + search (or a URL).");
  try { await vv("vv:watch-add", { spec: job }); await refreshWatches(); banner("Added to watchlist.", "ok"); }
  catch (err) { banner(err.message); }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

// ------------------------------------------------------------- wire-up

$("drm").addEventListener("change", () => { $("drmOpts").hidden = !$("drm").checked; });
$("btnDownload").addEventListener("click", doDownload);
$("btnWatch").addEventListener("click", doWatch);
$("btnSetup").addEventListener("click", async () => {
  $("setupHint").textContent = "Installing… first run clones Keyframe and its dependencies (can take minutes).";
  try { await vv("vv:engine-install"); $("setupHint").textContent = "Engine ready."; refreshStatus(); }
  catch (err) { $("setupHint").textContent = ""; banner(err.message); }
});
$("btnUpdate").addEventListener("click", async () => {
  try { const r = await vv("vv:engine-update"); banner(r.ok ? "Engine updated." : "Update: " + (r.tail || "see log"), r.ok ? "ok" : "error"); }
  catch (err) { banner(err.message); }
});
$("btnCdm").addEventListener("click", async () => {
  try { const r = await vv("vv:cdm-validate"); banner(r.ok ? `CDM OK (${r.count})` : r.hint, r.ok ? "ok" : "error"); refreshStatus(); }
  catch (err) { banner(err.message); }
});
$("wvdFile").addEventListener("change", async (e) => {
  const file = e.target.files[0]; if (!file) return;
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    let bin = ""; for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
    await vv("vv:set-wvd", { b64: btoa(bin), name: file.name });
    banner(`Loaded CDM: ${file.name}`, "ok"); refreshStatus();
  } catch (err) { banner(err.message); }
  e.target.value = "";
});
const pw = $("pollWatch"); if (pw) pw.addEventListener("click", async (e) => { e.preventDefault(); try { const r = await vv("vv:watch-poll"); banner(`Queued ${r.queued} watch(es).`, "ok"); refreshJobs(); } catch (err) { banner(err.message); } });
const cj = $("clearJobs"); if (cj) cj.addEventListener("click", async (e) => { e.preventDefault(); try { await vv("vv:clear"); refreshJobs(); } catch (err) { banner(err.message); } });

refreshStatus();
refreshJobs();
refreshWatches();
refreshCapture();
setInterval(refreshCapture, 2500);
setInterval(refreshJobs, 1500);
setInterval(refreshStatus, 10000);
