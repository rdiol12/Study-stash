# CDM integration status

## Widevine

The extension's existing Widevine path remains separate and unchanged. Load a
Widevine `.wvd` file from the Keyframe page.

## PlayReady service discovery

The extension checks the local pyplayready HTTP service at:

`http://127.0.0.1:7723/` (and fallback `http://localhost:7723/`)

The check is a simple `GET /` to the documented root ping endpoint expecting:

```json
{ "message": "OK" }
```

A successful response means **only** that the HTTP service is reachable. It
does not verify a device, open a CDM session, request a license, or indicate
that content is authorized.

## Session lifecycle integration

- `extension/playready-service.js` preserves `playReadyServiceStatus()` and
  provides `createPlayReadyServiceAdapter()`. When no authorized
  `sessionClient` is supplied, `createSession`, `getSessionStatus`, and
  `closeSession` fail closed instead of inventing undocumented backend routes.
- `extension/playready-manager.js` implements the single state machine:
  `INACTIVE -> STARTING -> ACTIVE -> STOPPING -> INACTIVE` (plus `ERROR`),
  with reference counting for overlapping jobs and recovery via
  `chrome.storage.local` (`playready.owner`).
- `extension/background.js` routes `playready:status`, `playready:acquire`,
  `playready:release`, and `playready:shutdown` separately from `vv:*`
  (Widevine) and `practicu:*` (plain HLS/MP4).
- `extension/keyframe.html` and `extension/keyframe-ui.js` show service
  reachability (`pPlayReady`) separately from session state
  (`pPlayReadySession`).

## PRD1 storage notice

The PRD1 importer in `extension/prd-store.js` stores the imported file in
`chrome.storage.local` **without encryption**. It is structural validation and
local storage only — it is not secure secret storage and is not an official
PlayReady device-provisioning format.

## Running tests

```bash
node --experimental-default-type=module --test extension/prd-store.test.mjs
node --experimental-default-type=module --test extension/playready-manager.test.mjs
```
