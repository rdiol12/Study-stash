# PlayReady Lifecycle Integration Bundle (v2)

## Contents
- `extension/playready-service.js` — `playReadyServiceStatus()` + `createPlayReadyServiceAdapter()` (fails closed when no documented `sessionClient` is provided).
- `extension/playready-manager.js` — `PlayReadyManager` state machine (`INACTIVE -> STARTING -> ACTIVE -> STOPPING -> INACTIVE`, plus `ERROR`), ref-counting, and `chrome.storage.local` recovery.
- `extension/playready-manager.test.mjs` — 14 lifecycle tests + 2 adapter tests.
- `extension/cdm/README.md` — Updated documentation separating HTTP health check from CDM session state and noting unencrypted PRD1 storage.
- `extension/background-playready.patch.md` — Exact drop-in changes for `extension/background.js`.
- `extension/keyframe-ui-playready.patch.md` — Exact drop-in changes for `extension/keyframe.html` and `extension/keyframe-ui.js`.

## Files kept unchanged
- `extension/keyframe.js` (Widevine standalone path)
- `extension/offscreen.js` (HLS + Widevine offscreen worker)
- `extension/practicu.js` / `extension/practicu-runner.js` (plain HLS/MP4, no DRM)
- `extension/prd-store.js` / `extension/prd-store.test.mjs` (PRD1 envelope validation/storage)
- `extension/manifest.json`

## Verify
```bash
node --experimental-default-type=module --test extension/prd-store.test.mjs
node --experimental-default-type=module --test extension/playready-manager.test.mjs
```
