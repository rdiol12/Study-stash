import { api, getSettings, setSettings } from "./common.js";
import { nativeDrives, nativePing, nativePlayReadyStatus } from "./native.js";
import { INSTALL_STATE_KEY } from "./playready-install.js";
import { importPyPlayReadyPrd, getPyPlayReadyPrdStatus, clearPyPlayReadyPrd } from "./prd-device.js";

const $ = (id) => document.getElementById(id);
function bytesToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function prdMessage(type, payload = {}) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, ...payload }, (response) => {
      const error = chrome.runtime.lastError;
      if (error) return reject(new Error(error.message));
      if (!response || !response.ok) return reject(new Error(response?.error || "PRD1 operation failed"));
      resolve(response.data);
    });
  });
}

function renderPrdStatus(status) {
  const el = $("prdStatus");
  if (status?.corrupted) {
    el.textContent = status.error || "Stored PRD1 record is invalid. Clear it and import the original file again.";
    return;
  }
  if (!status || !status.installed) {
    el.textContent = "Import state: not imported. No PRD1 file is currently stored.";
    return;
  }
  const date = status.importedAt ? new Date(status.importedAt).toLocaleString() : "unknown";
  const size = (status.size / 1024).toFixed(1);
  el.textContent = `Import: complete · Structural validation: passed · Provisioning: NOT provisioned · ${status.name} · ${size} KiB · imported ${date} · certificate section ${status.certificateChainBytes} bytes. Private-key material is not exposed to this status UI.`;
}

async function refreshPrdStatus() {
  try {
    const [customPrd1, pyPlayReady] = await Promise.all([
      prdMessage("prd:status"),
      getPyPlayReadyPrdStatus(),
    ]);
    if (pyPlayReady?.corrupted) {
      $("prdStatus").textContent = pyPlayReady.error;
    } else if (pyPlayReady?.installed) {
      const date = pyPlayReady.importedAt ? new Date(pyPlayReady.importedAt).toLocaleString() : "unknown";
      $("prdStatus").textContent = "pyplayready validation: PASSED · " + pyPlayReady.name +
        " · " + (pyPlayReady.size / 1024).toFixed(1) + " KiB · validated " + date +
        ". File bytes and credentials were not stored by the extension. Provisioning: not confirmed.";
    } else {
      renderPrdStatus(customPrd1);
    }
  } catch (err) {
    $("prdStatus").textContent = "Could not read device-file status: " + err.message;
  }
}

function playReadyMessage(type) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type }, (response) => {
      const error = chrome.runtime.lastError;
      if (error) return reject(new Error(error.message));
      if (!response || !response.ok) return reject(new Error(response?.error || "PlayReady status request failed"));
      resolve(response.data);
    });
  });
}

function renderPlayReadyStatus(status) {
  const service = status?.service || {};
  const manager = status || {};
  const serviceEl = $("playreadyServiceStatus");
  const sessionEl = $("playreadySessionStatus");

  serviceEl.textContent = service.available
    ? `Local service: reachable at ${service.endpoint}. This confirms HTTP health only; it does not confirm a loaded CDM or provisioned device.`
    : `Local service: unavailable. ${service.error || service.message || "Start the local service and refresh."}`;

  sessionEl.textContent = `Session manager: ${manager.state || "unknown"} · active jobs: ${Array.isArray(manager.activeJobs) ? manager.activeJobs.length : 0} · CDM: initialized only during a license operation${manager.error ? ` · error: ${manager.error}` : ""}`;

  const nativeEl = $("playreadyNativeHostStatus");
  if (nativeEl) {
    const host = status?.nativeHost;
    nativeEl.textContent = host?.available
      ? `Native Messaging host: connected · v${host.version || "unknown"} · Python ${host.python || "unknown"}`
      : `Native Messaging host: unavailable · ${host?.error || "not checked"}`;
  }
}

let installRunning = false;

/** The at-a-glance answer: is PlayReady installed, and what is missing. */
function renderPlayReadySetup(setup, helperError) {
  const pill = $("prPill");
  const summary = $("prSummary");
  const checks = [
    ["Python environment", setup?.pythonInstalled],
    ["pyplayready package", setup?.packageInstalled],
    ["Device file", setup?.deviceInstalled],
    ["Device validated", setup?.deviceValidated],
    ["Local service running", setup?.available],
  ];
  const list = $("prChecks");
  list.textContent = "";
  for (const [label, ok] of checks) {
    const li = document.createElement("li");
    li.textContent = label;
    if (ok) li.className = "ok";
    list.appendChild(li);
  }

  const installed = Boolean(setup?.pythonInstalled && setup?.packageInstalled &&
    setup?.deviceInstalled && setup?.deviceValidated);
  const ready = installed && setup.available;
  if (!installRunning) {
    if (!setup) {
      pill.textContent = "Helper not connected";
      pill.className = "pill pill-bad";
      summary.textContent = `Cannot check the installation: ${helperError || "native helper error"}`;
    } else if (ready) {
      pill.textContent = "Installed";
      pill.className = "pill pill-ok";
      summary.textContent = `Running with device ${setup.validatedDeviceName || setup.device}` +
        (setup.securityLevel ? ` (security level ${setup.securityLevel})` : "") + ".";
    } else if (installed) {
      pill.textContent = "Installed · service stopped";
      pill.className = "pill pill-bad";
      summary.textContent = "Everything is installed but the local service is not running. Press Install / Start.";
    } else {
      pill.textContent = "Not installed";
      pill.className = "pill pill-bad";
      summary.textContent = setup.validationError
        ? `Device file rejected: ${setup.validationError}`
        : "Missing: " + checks.filter(([, ok]) => !ok).map(([label]) => label.toLowerCase()).join(", ") + ".";
    }
  }

  const button = $("btnPlayReadyInstall");
  if (installRunning) return;
  if (ready) {
    button.disabled = true;
    button.textContent = "Installed / Running";
    button.title = "pyplayready, the device file, and the local service are already installed and running.";
  } else {
    button.disabled = !setup;
    button.textContent = installed ? "Start pyplayready" : "Install / Start pyplayready";
    button.removeAttribute("title");
  }
}

/** Live install progress, mirrored into storage by the service worker. */
function renderInstallState(state) {
  const box = $("prProgress");
  if (!state) { box.hidden = true; return; }
  const logEl = $("playreadyInstallLog");
  if (state.log && state.log.length) {
    logEl.textContent = state.log.join("\n");
    logEl.scrollTop = logEl.scrollHeight;
  }
  const wasRunning = installRunning;
  installRunning = !!state.running;
  if (state.running) {
    const elapsed = Math.max(0, Math.floor((Date.now() - (state.startedAt || Date.now())) / 1000));
    const pct = state.total ? Math.round((100 * Math.max(0, (state.step || 0) - 0.5)) / state.total) : 0;
    box.hidden = false;
    $("prBar").style.width = `${Math.max(3, pct)}%`;
    $("prStep").textContent = `Step ${state.step || 0} of ${state.total} — ${state.label || "working"} · ${elapsed}s`;
    $("prPill").textContent = "Installing…";
    $("prPill").className = "pill pill-wait";
    $("prSummary").textContent = state.device ? `Installing with ${state.device}. Keep the browser open.` : "Installing. Keep the browser open.";
    const button = $("btnPlayReadyInstall");
    button.disabled = true;
    button.textContent = "Installing…";
    return;
  }
  // only a just-finished run keeps its result on screen
  const recent = state.finishedAt && Date.now() - state.finishedAt < 10 * 60 * 1000;
  box.hidden = !recent;
  if (recent) {
    $("prBar").style.width = state.ok ? "100%" : $("prBar").style.width || "3%";
    $("prStep").textContent = state.ok ? (state.label || "Installed and running") : `Failed at step ${state.step || 0} of ${state.total}: ${state.error}`;
  }
  if (wasRunning) Promise.all([refreshPrdStatus(), refreshPlayReadyStatus()]).catch(() => {});
}

async function refreshPlayReadyStatus() {
  const [playReadyResult, nativeResult, setupResult] = await Promise.allSettled([
    playReadyMessage("playready:status"),
    nativePing(),
    nativePlayReadyStatus(),
  ]);
  if (playReadyResult.status === "fulfilled") {
    const status = playReadyResult.value;
    status.nativeHost = nativeResult.status === "fulfilled"
      ? { available: true, version: nativeResult.value.version, python: nativeResult.value.python }
      : { available: false, error: nativeResult.reason?.message || "helper unavailable" };
    renderPlayReadyStatus(status);
    const setupEl = $("playreadyInstallStatus");
    if (setupEl) {
      const setup = setupResult.status === "fulfilled" ? setupResult.value : null;
      setupEl.textContent = setup
        ? `Setup: Python ${setup.pythonInstalled ? "installed" : "missing"} · pyplayready ${setup.packageInstalled ? "installed" : "missing"} · PRD file ${setup.deviceInstalled ? "present" : "missing"} · PRD validation: ${setup.deviceValidated ? `passed (${setup.validatedDeviceName}, security level ${setup.securityLevel})` : setup.validationError ? "failed — " + setup.validationError : "not completed"} · service ${setup.available ? "running" : "stopped"}`
        : `Setup status unavailable: ${setupResult.reason?.message || "native helper error"}`;
    }
  } else {
    $("playreadyServiceStatus").textContent = `Could not read PlayReady status: ${playReadyResult.reason?.message || "unknown error"}`;
    $("playreadySessionStatus").textContent = "Session manager: status unavailable.";
    const nativeEl = $("playreadyNativeHostStatus");
    if (nativeEl) nativeEl.textContent = nativeResult.status === "fulfilled"
      ? `Native Messaging host: connected · v${nativeResult.value.version || "unknown"} · Python ${nativeResult.value.python || "unknown"}`
      : `Native Messaging host: unavailable · ${nativeResult.reason?.message || "helper unavailable"}`;
  }
  renderPlayReadySetup(
    setupResult.status === "fulfilled" ? setupResult.value : null,
    setupResult.status === "rejected" ? setupResult.reason?.message : null,
  );
}

async function installPlayReadySelection() {
  // no file chosen: the service worker uses the newest .prd in extension/cdm
  const file = $("prdFile").files?.[0];
  if (file && (file.size < 1 || file.size > 512 * 1024)) throw new Error("The device file must be non-empty and no larger than 512 KiB.");
  const buffer = file ? await file.arrayBuffer() : null;
  const licenseHosts = ($("playReadyLicenseHosts").value || "")
    .split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
  for (const host of licenseHosts) {
    if (host.length > 253 || !/^(?=.{1,253}$)[a-z0-9.-]+$/.test(host) ||
        host.split(".").some((label) => !label || label.length > 63 || label.startsWith("-") || label.endsWith("-"))) {
      throw new Error("License allowlist entries must be exact DNS hostnames, separated by commas.");
    }
  }
  await chrome.storage.local.set({ playReadyLicenseHosts: licenseHosts.join(", ") });
  // The native installer runs upstream pyplayready Device.load() against the
  // selected bytes. Store metadata only after that check succeeds.
  // The service worker owns the install, so its progress survives this page
  // and a startup auto-install cannot run alongside a manual one.
  const result = await prdMessage("playready:install", {
    name: file ? file.name : undefined,
    prdBase64: buffer ? bytesToBase64(buffer) : undefined,
    licenseHosts,
  });
  if (result?.alreadyInstalled) return { message: `pyplayready is already installed with ${result.device}; the local service is running.` };
  if (result?.deviceValidated !== true) {
    throw new Error("The installer did not confirm pyplayready device validation.");
  }
  if (file) await importPyPlayReadyPrd(buffer, file.name, result);
  $("prdFile").value = "";
  return result;
}

async function importPrdSelection() {
  const file = $("prdFile").files?.[0];
  if (!file) throw new Error("Choose a .prd file first.");
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const isPyPlayReadyV3 = bytes.length >= 4 &&
    bytes[0] === 0x50 && bytes[1] === 0x52 && bytes[2] === 0x44 && bytes[3] === 0x03;

  if (isPyPlayReadyV3) {
    throw new Error("A PRD header match is not validation. Use Install / Start pyplayready to run Device.load() on the file.");
  }

  if (file.size > 2 * 1024 * 1024) throw new Error("Custom PRD1 file exceeds the 2 MiB limit.");
  const base64 = bytesToBase64(buffer);
  await prdMessage("prd:import", { base64, name: file.name });
  $("prdFile").value = "";
  return "custom-prd1";
}


function setBanner(message, kind) {
  const el = $("banner");
  if (!message) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.textContent = message;
  el.className = kind === "info" ? "banner info" : "banner";
}

async function test() {
  const pill = $("health");
  pill.textContent = "checking…";
  pill.className = "pill pill-wait";
  try {
    const h = await api("/api/health");
    const missing = Object.entries(h.tools || {}).filter(([, ok]) => !ok).map(([n]) => n);
    pill.textContent = missing.length ? "tools missing" : "api ok";
    pill.className = missing.length ? "pill pill-bad" : "pill pill-ok";
    setBanner(
      missing.length
        ? `Reachable, but these binaries are missing in the container: ${missing.join(", ")}`
        : `Connected. Output dir ${h.out_dir}, ${h.max_jobs} job slot(s), auth ${h.auth_required ? "required" : "disabled"}.`,
      "info"
    );
  } catch (err) {
    pill.textContent = "offline";
    pill.className = "pill pill-bad";
    setBanner(err.message);
  }
}

async function testHelper() {
  const el = $("helperState");
  el.textContent = "checking…";
  try {
    const pong = await nativePing();
    const drives = await nativeDrives();
    const list = drives.drives
      .map((d) => `${d.path}${d.free ? ` (${Math.round(d.free / 1073741824)} GB free)` : ""}`)
      .join("  ");
    el.textContent = `ready — v${pong.version}, python ${pong.python}`;
    setBanner(`Helper reachable. Drives: ${list}`, "info");
  } catch (err) {
    el.textContent = "not reachable";
    setBanner(
      `${err.message}  —  run native\install.ps1 and restart Brave.`
    );
  }
}

(async function init() {
  const { apiBase, apiToken, parallel } = await getSettings();
  $("apiBase").value = apiBase;
  $("apiToken").value = apiToken;
  $("parallel").value = parallel;

  $("btnSave").addEventListener("click", async () => {
    await setSettings({
      apiBase: $("apiBase").value.trim() || "http://127.0.0.1:8787",
      apiToken: $("apiToken").value.trim(),
      parallel: Math.max(1, Math.min(8, Number($("parallel").value) || 3)),
    });
    setBanner("Saved.", "info");
    await test();
  });
  $("btnTest").addEventListener("click", test);
  $("btnHelper").addEventListener("click", testHelper);
  $("btnPlayReadyRefresh").addEventListener("click", refreshPlayReadyStatus);
  $("btnPlayReadyInstall").addEventListener("click", async () => {
    const button = $("btnPlayReadyInstall");
    button.disabled = true;
    button.textContent = "Installing…";
    $("playreadyInstallLog").textContent = "Installation started…";
    setBanner("");
    try {
      const result = await installPlayReadySelection();
      setBanner(result.message || "pyplayready installed and started.", "info");
    } catch (err) {
      setBanner("PlayReady installation failed: " + (err.message || String(err)), "error");
    } finally {
      installRunning = false;
      await Promise.all([refreshPrdStatus(), refreshPlayReadyStatus()]);
    }
  });

  // progress arrives through storage, whoever started the install
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[INSTALL_STATE_KEY]) renderInstallState(changes[INSTALL_STATE_KEY].newValue);
  });
  setInterval(async () => {
    if (!installRunning) return; // keeps the elapsed-seconds counter moving
    renderInstallState((await chrome.storage.local.get(INSTALL_STATE_KEY))[INSTALL_STATE_KEY]);
  }, 1000);
  renderInstallState((await chrome.storage.local.get(INSTALL_STATE_KEY))[INSTALL_STATE_KEY]);
  const playReadyConfig = await chrome.storage.local.get(["playReadyLicenseUrl", "playReadyLicenseHosts"]);
  $("playReadyLicenseUrl").value = playReadyConfig.playReadyLicenseUrl || "";
  $("playReadyLicenseHosts").value = playReadyConfig.playReadyLicenseHosts || "";
  $("btnSavePlayReadyUrl").addEventListener("click", async () => {
    const value = $("playReadyLicenseUrl").value.trim();
    if (value) {
      let parsed;
      try { parsed = new URL(value); }
      catch { setBanner("Enter a valid HTTPS license URL.", "error"); return; }
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
        setBanner("Use an HTTPS license URL without embedded credentials.", "error");
        return;
      }
    }
    await chrome.storage.local.set({ playReadyLicenseUrl: value });
    setBanner(value ? "PlayReady license URL saved. The player will use it only when PlayReady is explicitly enabled for a lecture." : "PlayReady license URL cleared.", "info");
  });

  $("btnPrdImport").addEventListener("click", async () => {
    const button = $("btnPrdImport");
    button.disabled = true;
    try {
      const importedFormat = await importPrdSelection();
      setBanner(
        importedFormat === "pyplayready-prd"
          ? "pyplayready PRD v3 signature recognized. Only identification metadata was saved; credentials were not stored and the file was not provisioned."
          : "Custom PRD1 file imported and structurally validated.",
        "info"
      );
    } catch (err) {
      setBanner(err.message || String(err));
    } finally {
      button.disabled = false;
      await refreshPrdStatus();
    }
  });

  $("btnPrdClear").addEventListener("click", async () => {
    if (!confirm("Clear stored PRD1 data and pyplayready device-file identification metadata?")) return;
    const button = $("btnPrdClear");
    button.disabled = true;
    try {
      await Promise.all([
        prdMessage("prd:clear"),
        clearPyPlayReadyPrd(),
      ]);
      renderPrdStatus({ installed: false });
      setBanner("Stored PRD1 data and pyplayready file-identification metadata cleared.", "info");
    } catch (err) {
      setBanner(err.message || String(err));
    } finally {
      button.disabled = false;
    }
  });

  await Promise.all([refreshPrdStatus(), refreshPlayReadyStatus()]);
  await test();
})();
