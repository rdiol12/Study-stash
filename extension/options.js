import { api, getSettings, setSettings } from "./common.js";
import { nativeDrives, nativePing, nativePlayReadyInstall, nativePlayReadyStatus } from "./native.js";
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

function renderPlayReadyInstallButton(setup) {
  const button = $("btnPlayReadyInstall");
  if (!button || !setup) return;
  const ready = Boolean(setup.pythonInstalled && setup.packageInstalled &&
    setup.deviceInstalled && setup.deviceValidated && setup.available);
  if (ready) {
    button.disabled = true;
    button.textContent = "Installed / Running";
    button.title = "pyplayready, the device file, and the local service are already installed and running.";
  } else if (button.textContent !== "Installing…") {
    button.disabled = false;
    button.textContent = "Install / Start pyplayready";
    button.removeAttribute("title");
  }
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
      renderPlayReadyInstallButton(setup);
    }
  } else {
    $("playreadyServiceStatus").textContent = `Could not read PlayReady status: ${playReadyResult.reason?.message || "unknown error"}`;
    $("playreadySessionStatus").textContent = "Session manager: status unavailable.";
    const nativeEl = $("playreadyNativeHostStatus");
    if (nativeEl) nativeEl.textContent = nativeResult.status === "fulfilled"
      ? `Native Messaging host: connected · v${nativeResult.value.version || "unknown"} · Python ${nativeResult.value.python || "unknown"}`
      : `Native Messaging host: unavailable · ${nativeResult.reason?.message || "helper unavailable"}`;
  }
}

async function installPlayReadySelection() {
  const file = $("prdFile").files?.[0];
  if (!file) throw new Error("Choose your PlayReady device file first. Its filename and extension do not determine validity.");
  if (file.size < 1 || file.size > 512 * 1024) throw new Error("The device file must be non-empty and no larger than 512 KiB.");
  const buffer = await file.arrayBuffer();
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
  const result = await nativePlayReadyInstall({
    name: file.name,
    prdBase64: bytesToBase64(buffer),
    licenseHosts,
  });
  if (result?.deviceValidated !== true) {
    throw new Error("The installer did not confirm pyplayready device validation.");
  }
  await importPyPlayReadyPrd(buffer, file.name, result);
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
    const logEl = $("playreadyInstallLog");
    const startedAt = Date.now();
    const phases = [
      "Validating selected PRD and license-host settings",
      "Sending PRD to the local Native Messaging host",
      "Checking / installing Python and creating the virtual environment",
      "Installing pyplayready and aiohttp",
      "Securing the local device file and configuration",
      "Starting the local service and waiting for its health check"
    ];
    let phaseIndex = 0;
    if (logEl) logEl.textContent = "[" + new Date().toLocaleTimeString() + "] Installation started. Detailed installer output will appear here if the host returns it.";
    setBanner(phases[0] + " · 0s elapsed. Do not close this settings page.", "info");
    const progressTimer = setInterval(() => {
      const elapsed = Math.floor((Date.now() - startedAt) / 1000);
      if (elapsed > 20 && phaseIndex < 1) phaseIndex = 1;
      if (elapsed > 35 && phaseIndex < 2) phaseIndex = 2;
      if (elapsed > 90 && phaseIndex < 3) phaseIndex = 3;
      if (elapsed > 180 && phaseIndex < 4) phaseIndex = 4;
      if (elapsed > 300 && phaseIndex < 5) phaseIndex = 5;
      setBanner(phases[phaseIndex] + " · " + elapsed + "s elapsed. Waiting for the local installer…", "info");
    }, 1000);
    try {
      const result = await installPlayReadySelection();
      setBanner(result.message || "pyplayready installed and started.", "info");
    } catch (err) {
      const detail = err.message || String(err);
      if (logEl) logEl.textContent += "\n[" + new Date().toLocaleTimeString() + "] FAILED\n" + detail;
      setBanner("PlayReady installation failed: " + detail, "error");
    } finally {
      clearInterval(progressTimer);
      button.disabled = false;
      button.textContent = "Install / Start pyplayready";
      await Promise.all([refreshPrdStatus(), refreshPlayReadyStatus()]);
    }
  });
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
