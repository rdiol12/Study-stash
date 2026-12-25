// The one place a pyplayready install is started (Settings button, or a .prd
// found in extension/cdm at startup). Runs in the service worker and mirrors its
// progress into chrome.storage so any open Settings page can show it live.

import { nativeCdmScan, nativePlayReadyInstall, nativePlayReadyStart } from "./native.js";

export const INSTALL_STATE_KEY = "playReadyInstallState";
const MAX_LOG_LINES = 200;

let running = null;

/** A "running" state with no live promise behind it was orphaned by a worker restart. */
export async function clearStaleInstallState() {
  if (running) return;
  const state = (await chrome.storage.local.get(INSTALL_STATE_KEY))[INSTALL_STATE_KEY];
  if (state && state.running) {
    await chrome.storage.local.set({
      [INSTALL_STATE_KEY]: { ...state, running: false, ok: false, error: "interrupted — the extension was restarted", finishedAt: Date.now() },
    });
  }
}

export function installPlayReady(request = {}) {
  if (!running) running = run(request).finally(() => { running = null; });
  return running;
}

async function run({ name, prdBase64, licenseHosts }) {
  const state = { running: true, startedAt: Date.now(), step: 0, total: 6, label: "Preparing", log: [] };
  let timer = null;
  const flush = () => { timer = null; return chrome.storage.local.set({ [INSTALL_STATE_KEY]: { ...state } }); };
  const touch = () => { if (!timer) timer = setTimeout(flush, 300); };
  const finish = async (patch) => {
    clearTimeout(timer);
    Object.assign(state, patch, { running: false, finishedAt: Date.now() });
    await flush();
  };

  await flush();
  try {
    if (!prdBase64) {
      const scan = await nativeCdmScan();
      if (!scan.prd || !scan.prd.b64) {
        // nothing new to install: just make sure the existing setup is running
        state.label = "Starting the local service";
        await flush();
        const started = await nativePlayReadyStart();
        if (!started.started) {
          throw new Error(started.configured
            ? started.message || "The PlayReady environment needs repair — choose the device file and install again."
            : "Choose a device file, or put a .prd file in the extension's cdm folder.");
        }
        await finish({ ok: true, step: state.total, label: "Already installed — service running" });
        return { alreadyInstalled: true, device: scan.prd ? scan.prd.name : "the installed device" };
      }
      name = scan.prd.name;
      prdBase64 = scan.prd.b64;
    }
    if (!licenseHosts) {
      const saved = (await chrome.storage.local.get("playReadyLicenseHosts")).playReadyLicenseHosts || "";
      licenseHosts = saved.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
    }
    state.device = name;
    const result = await nativePlayReadyInstall({
      name, prdBase64, licenseHosts,
      onProgress: (p) => {
        if (p.step) { state.step = p.step; state.total = p.total || state.total; state.label = p.label || state.label; }
        if (p.line) state.log = [...state.log, p.line].slice(-MAX_LOG_LINES);
        touch();
      },
    });
    await finish({ ok: true, step: state.total, label: "Installed and running" });
    return result;
  } catch (err) {
    await finish({ ok: false, error: err.message || String(err) });
    throw err;
  }
}
