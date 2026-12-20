# Patch guide for `extension/keyframe.html` and `extension/keyframe-ui.js`

## 1. `extension/keyframe.html`
Add a separate pill right next to `#pPlayReady`:
```html
<span id="pPlayReady" class="pill pill-wait">PlayReady service…</span>
<span id="pPlayReadySession" class="pill pill-wait">Session: closed / inactive</span>
```

## 2. `extension/keyframe-ui.js`
Add a helper to call the `playready:*` router and render session state separately from service reachability:
```js
function pr(type, extra = {}) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, ...extra }, (res) => {
      const err = chrome.runtime.lastError;
      if (err) return reject(new Error(err.message));
      if (!res) return reject(new Error("no response from the extension worker"));
      res.ok ? resolve(res.data) : reject(new Error(res.error || "bridge error"));
    });
  });
}

function renderPlayReadySession(el, status) {
  if (!el) return;
  const state = status?.state || "INACTIVE";
  const map = {
    INACTIVE: ["Session: closed / inactive", "pill-wait"],
    STARTING: ["Session: starting", "pill-wait"],
    ACTIVE: [`Session: active (${status.sessionId || "id"})`, "pill-ok"],
    STOPPING: ["Session: stopping", "pill-wait"],
    ERROR: [status.error ? `Session: error (${status.error})` : "Session: error", "pill-bad"],
  };
  const [label, cls] = map[state] || ["Session: unknown", "pill-wait"];
  pill(el, label, cls);
}
```
Inside `refreshStatus()`:
```js
try {
  const sess = await pr("playready:status");
  renderPlayReadySession($("pPlayReadySession"), sess);
} catch {
  pill($("pPlayReadySession"), "Session: unavailable", "pill-wait");
}
```
