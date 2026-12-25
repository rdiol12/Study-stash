// Injected on courseplatform.com. Adds a "Download lecture" bar to the lecture player
// (/Home/WowzaPlayer, or any Course frame that holds a <video>).
//
// Stream detection is NOT done here: a content script lives in an isolated
// world, so patching fetch/XHR from it would never see the player's requests.
// The service worker's webRequest sniffer (sniffer.js) already records the
// .m3u8 for this tab, frames included. This script only supplies the title, a
// fallback URL for a direct <video src>, and the button.

(() => {
  if (!/(^|\.)courseplatform\.com$/i.test(location.hostname) && !/(^|\.)practicu\.com$/i.test(location.hostname)) return;
  if (window.__courseBridge) return;
  window.__courseBridge = true;

  const isPlayerPage = () => location.pathname.toLowerCase().includes("/home/wowzaplayer");
  const STREAM_RE = /\.(m3u8|mp4|mpd)(\?|$)/i;

  /** A direct media URL on the page, if the player uses a plain <video src>. */
  function domStreamUrl() {
    for (const el of document.querySelectorAll("video, video source")) {
      const src = el.currentSrc || el.src || el.getAttribute("src") || el.getAttribute("data-src");
      if (!src || /^(blob|data):/i.test(src)) continue;
      try {
        const abs = new URL(src, location.href).href;
        if (/^https?:/i.test(abs) && STREAM_RE.test(abs)) return abs;
      } catch { /* not a URL */ }
    }
    return null;
  }

  function guessTitle() {
    const generic = /^(course|wowza\s*player|player|video)?$/i;
    const cands = [];
    try { cands.push(window.top.document.title); } catch { /* cross-origin parent */ }
    cands.push(document.title);
    for (const c of cands) {
      const t = String(c || "").replace(/\s+/g, " ").trim();
      if (t && !generic.test(t)) return t;
    }
    return "Course Lecture";
  }

  function getCourseInfo() {
    const info = { courseName: null, videoIndex: null };
    try {
      const parts = location.pathname.split("/").filter(Boolean);
      if (parts.length >= 2) {
        info.courseName = decodeURIComponent(parts[0]).replace(/-/g, " ");
      }
      const courseBase = "/" + parts[0] + "/";
      const links = [...document.querySelectorAll('a[href^="' + courseBase + '"]')]
        .map((a) => a.getAttribute("href"))
        .filter((h, i, arr) => h !== courseBase && arr.indexOf(h) === i);
      const cur = location.pathname;
      for (let i = 0; i < links.length; i++) {
        if (cur === links[i] || cur.endsWith(links[i])) { info.videoIndex = i + 1; break; }
      }
    } catch { /* best effort */ }
    return info;
  }

  let mounted = false;
  function mount() {
    if (mounted) return;
    mounted = true;

    const host = document.createElement("div");
    host.id = "course-bridge-root";
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        .wrap {
          position: fixed; right: 12px; top: 12px; z-index: 2147483000;
          width: 300px; max-width: calc(100vw - 24px); direction: ltr;
          font: 500 13px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif;
          border-radius: 8px; overflow: hidden; background: #11161c; color: #e8edf2;
          box-shadow: 0 4px 16px rgba(0,0,0,.3);
        }
        .row { display: flex; align-items: stretch; gap: 1px; }
        input {
          flex: 1; min-width: 0; border: 0; padding: 8px 10px; font: inherit; font-weight: 400;
          background: #1c2530; color: #e8edf2; unicode-bidi: plaintext;
        }
        input:focus-visible { outline: 2px solid #7cc5e0; outline-offset: -2px; }
        button {
          border: 0; cursor: pointer; font: inherit; padding: 9px 12px;
          background: #11698e; color: #fff; white-space: nowrap;
        }
        button:hover { background: #0d5673; }
        button:disabled { opacity: .55; cursor: default; }
        button.close { background: #27333d; color: #9aa6b3; padding: 9px 10px; }
        button.close:hover { color: #fff; }
        button:focus-visible { outline: 2px solid #7cc5e0; outline-offset: -3px; }
        .status {
          padding: 6px 10px 7px; font-size: 11.5px; font-weight: 400; color: #9aa6b3;
          overflow-wrap: anywhere; unicode-bidi: plaintext;
        }
        .status.ok { color: #7fd1a0; }
        .status.err { color: #ef8c86; }
        .bar { height: 3px; background: #27333d; }
        .fill { height: 100%; width: 0%; background: #11698e; transition: width .35s ease; }
        @media (prefers-reduced-motion: reduce) { .fill { transition: none; } }
      </style>
      <div class="wrap">
        <div class="row">
          <input id="title" type="text" aria-label="File name for this lecture" spellcheck="false" />
          <button id="dl" title="Save this lecture as MP4">⤓ Download</button>
          <button id="close" class="close" title="Hide until reload" aria-label="Hide">×</button>
        </div>
        <div class="bar"><div class="fill" id="fill"></div></div>
        <div class="status" id="status" role="status" aria-live="polite">Checking…</div>
      </div>
    `;
    document.documentElement.append(host);

    const titleEl = shadow.getElementById("title");
    const dl = shadow.getElementById("dl");
    const statusEl = shadow.getElementById("status");
    const fill = shadow.getElementById("fill");
    let titleDirty = false;
    let timer = null;
    let note = null; // a message from the last click, shown until the job reports

    titleEl.value = guessTitle();
    titleEl.addEventListener("input", () => { titleDirty = true; });

    function show(text, kind, percent) {
      statusEl.textContent = text;
      statusEl.className = `status ${kind || ""}`;
      fill.style.width = `${Math.max(0, Math.min(100, percent || 0))}%`;
    }

    function stop() { clearTimeout(timer); timer = null; }

    async function poll() {
      if (!titleDirty) { const t = guessTitle(); if (titleEl.value !== t) titleEl.value = t; }
      let res;
      try {
        res = await chrome.runtime.sendMessage({ type: "course:status" });
      } catch (err) {
        if (/context invalidated/i.test(String(err && err.message))) {
          show("The extension was reloaded — refresh this page.", "err"); stop(); return false;
        }
        return true; // worker restarting; try again next tick
      }
      const data = res && res.ok ? res.data : null;
      if (!data) return true;
      const job = data.job;
      const has = data.has || !!domStreamUrl();
      const busy = job && (job.status === "running" || job.status === "queued");
      dl.disabled = !!busy;
      if (busy) {
        note = null;
        show(`${job.status === "queued" ? "Queued" : job.stage || "Downloading"} · ${job.percent || 0}%`, "", job.percent);
      } else if (note) {
        show(note.text, note.kind);
      } else if (job && job.status === "done") {
        show(`Saved: ${job.output || job.title}`, "ok", 100);
      } else if (job && job.status === "failed") {
        show(`Failed: ${job.error || "unknown error"}`, "err");
      } else {
        show(has ? "Stream detected — ready to download." : "Press play on the lecture, then Download.", "");
      }
      return true;
    }

    function loop() {
      poll().then((again) => { if (again && mounted) timer = setTimeout(loop, 1500); });
    }

    dl.addEventListener("click", async () => {
      dl.disabled = true;
      note = { text: "Starting…", kind: "" };
      show(note.text, "");
      try {
        const ci = getCourseInfo();
        const res = await chrome.runtime.sendMessage({
          type: "course:grab",
          title: titleEl.value.trim() || guessTitle(),
          pageUrl: location.href,
          streamUrl: domStreamUrl(),
          courseName: ci.courseName,
          videoIndex: ci.videoIndex,
        });
        if (!res) throw new Error("No response from the extension.");
        if (!res.ok) throw new Error(res.error || "could not start the download");
        note = null;
      } catch (err) {
        note = { text: err.message || String(err), kind: "err" };
        show(note.text, "err");
        dl.disabled = false;
      }
    });

    shadow.getElementById("close").addEventListener("click", () => {
      stop();
      mounted = false;
      host.remove();
      closed = true;
    });

    loop();
  }

  let closed = false;
  const wanted = () => isPlayerPage() || !!document.querySelector("video");
  if (wanted()) mount();
  // the player (or its <video>) can appear after load on other Course pages
  setInterval(() => { if (!mounted && !closed && wanted()) mount(); }, 2000);
})();
