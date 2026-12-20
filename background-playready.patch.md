# Patch guide for `extension/background.js`

1. Import the manager and adapter:
```js
import { createPlayReadyServiceAdapter } from "./playready-service.js";
import { PlayReadyManager } from "./playready-manager.js";

const playReadyService = createPlayReadyServiceAdapter();
const playReadyManager = new PlayReadyManager(playReadyService, chrome.storage.local);
```

2. Recover owner state inside `wake()`:
```js
function wake() {
  schedule();
  chrome.alarms.create(UPDATE_ALARM, { delayInMinutes: 1, periodInMinutes: 360 });
  resumeHdJobs().catch(() => {});
  playReadyManager.recover().catch(() => {});
}
```

3. Add message routing inside `chrome.runtime.onMessage.addListener(...)` without touching `vv:*` or `practicu:*`:
```js
if (msg && typeof msg.type === "string" && msg.type.startsWith("playready:")) {
  (async () => {
    switch (msg.type) {
      case "playready:status":
        return playReadyManager.getStatus();
      case "playready:acquire":
        if (typeof msg.jobId !== "string" || !msg.jobId.trim()) {
          throw new Error("playready:acquire requires a non-empty jobId");
        }
        return playReadyManager.acquire(msg.jobId, msg.options || {});
      case "playready:release":
        if (typeof msg.jobId !== "string" || !msg.jobId.trim()) {
          throw new Error("playready:release requires a non-empty jobId");
        }
        return playReadyManager.release(msg.jobId);
      case "playready:shutdown":
        return playReadyManager.shutdown();
      default:
        throw new Error(`unknown playready op: ${msg.type}`);
    }
  })()
    .then((data) => reply({ ok: true, data }))
    .catch((err) => reply({ ok: false, error: err.message || String(err) }));
  return true;
}
```
