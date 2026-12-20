# PlayReady implementation handoff

This document describes the current repository state and the remaining work for a provider-authorized, browser-native PlayReady implementation. It is intended as a code-review checklist and implementation brief.

## Current implementation (already present on master)

| File | Current responsibility | Important limitation |
|---|---|---|
| `extension/playready-eme.js` | Uses EME key system `com.microsoft.playready`, attaches browser/OS MediaKeys, handles CENC `encrypted` events, forwards binary EME messages, updates sessions, restores persistent sessions with `load()`, and reports session IDs after license updates | Persistent mode requires the provider to issue a persistent license and the browser/OS CDM to support persistent state. The default request is a raw binary POST with credentials omitted. |
| `extension/playready-eme-manager.js` | Tracks browser-native EME controllers by player job ID; handles duplicate acquisition, release, and shutdown | It is a page-context EME lifecycle manager, not a Windows process/service manager. |
| `extension/player.js` | Imports the EME manager, loads `playReadyLicenseUrl`, has a PlayReady button, requests persistent-license mode, stores returned EME session IDs per course item in extension storage, restores them on later playback, reloads the source, and releases active sessions on stop/back/unload | Extension storage contains session identifiers only; the CDM retains the license and keys. Offline playback still depends on provider policy, CDM persistence support, and the license remaining valid. |
| `extension/options.js` / `extension/options.html` | Stores the optional provider license URL and displays PlayReady status/device-file information | A URL alone is insufficient if the provider requires tokens, signed headers, cookies, challenge transformation, or a custom response format. |
| `extension/playready-service.js` | Checks the legacy local HTTP health endpoint at `127.0.0.1:7723` and `localhost:7723` | Health-only. It deliberately has no invented session endpoints. |
| `extension/playready-manager.js` | Legacy service-session lifecycle wrapper | Session calls fail closed until a documented and authorized session API is supplied. |
| `extension/native.js`, `native/ud_host.py`, `native/install.ps1` | Native Messaging for local file operations and helper diagnostics | This is not the PlayReady EME CDM and does not expose a PlayReady session API. |
| `extension/prd-device.js` | Recognizes the pyplayready PRD v3 signature and stores identification metadata | Recognition is not full validation, provisioning, or CDM readiness. The v3 file bytes and credentials are not stored or consumed. |
| `extension/prd-store.js` | Imports the extension's separate custom PRD1 envelope | The custom PRD1 format is not the browser's PlayReady provisioning format. Its current storage path retains the original file, including its private-key section, in unencrypted extension local storage. |

## Persistent offline-session experiment (initial implementation)

The player now requests EME `persistent-license` sessions when PlayReady is enabled. After a successful `MediaKeySession.update()`, it stores the returned `sessionId` under a per-course-item key in `chrome.storage.local`. On later playback, it asks the browser/OS CDM to restore each saved session with `MediaKeySession.load()` before reloading the media source. The actual license and content keys remain in the CDM license store; extension storage holds identifiers only. A restored session suppresses a duplicate license request for that asset. If the provider issues only non-persistent licenses, the browser rejects persistent state, or the license expires, offline playback will fail and the player must report that result. This is an initial experiment, not yet a verified offline-playback success: it requires a manual test with provider-approved content, a supported PlayReady browser/OS, and network disabled on the second playback.

## Intended supported architecture

1. The extension player detects an encrypted CENC media source and confirms that the browser exposes `com.microsoft.playready`.
2. The player attaches the browser/OS EME CDM to the video element.
3. The browser CDM emits a standard EME license message.
4. A provider-specific request adapter applies only the provider's documented authorization and transport requirements.
5. The provider license response is passed unchanged (or decoded exactly as the provider documents) to `MediaKeySession.update()`.
6. The player releases the EME controller on source switch, stop, error, navigation, and unload.
7. Existing Widevine, clear HLS/MP4, Practicu, and ordinary download code paths remain isolated and unchanged.

The browser/OS trusted CDM owns protected-media operations. Do not route device private credentials into extension code or a local proxy to create license challenges, extract content keys, or decrypt protected media outside the provider-authorized CDM.

## Required provider information before implementing the request adapter

Do not infer or fabricate these values. Obtain them from the content provider's official integration documentation:

- Exact PlayReady license endpoint for this content/account.
- Whether the endpoint accepts the raw binary EME message produced by `MediaKeyMessageEvent.message`.
- Required HTTP method, content type, accept header, and response content type.
- Authentication method: documented bearer token, signed request, cookie/session, client certificate, or other provider-specific mechanism.
- How any token is obtained, its scope, expiry, refresh behavior, and whether it is bound to a user/session.
- Whether request/response bodies are raw PlayReady objects or require a documented envelope.
- Required request headers and any correlation/session identifiers.
- Supported key system strings, robustness values, codecs, container, and encryption scheme (for example CENC).
- Whether temporary sessions are supported; persistent-license requirements and policy if applicable.
- A provider-approved test account and test asset, or a documented conformance fixture.

Never put account passwords, bearer tokens, private keys, device files, or real license messages into source control, issue comments, or this handoff document.

## Remaining implementation tasks

### A. Provider-specific EME transport adapter

Files expected to change:
- `extension/playready-eme.js`
- likely a new `extension/playready-license-client.js`
- `extension/playready-eme.test.mjs`
- `extension/cdm/NATIVE-EME.md`

Requirements:
- Implement only the exact documented provider request/response contract.
- Keep credentials out of URLs and logs.
- Use HTTPS, reject redirects, set bounded timeouts, and support cancellation when the player closes.
- Do not silently retry non-idempotent license requests unless the provider explicitly documents retry semantics.
- Return the exact license response bytes required by EME.
- Surface actionable HTTP/auth/content-format errors without logging sensitive payloads.
- Add tests with synthetic fixtures and mocked fetch; no real license payloads or keys in tests.

### B. Player integration hardening

Files expected to change:
- `extension/player.js`
- `extension/playready-eme-manager.js`
- `extension/playready-eme-manager.test.mjs`

Review and test:
- Switching between clear and encrypted sources.
- Repeated PlayReady button clicks.
- A source change while EME acquisition is pending.
- Media error while a license request is pending.
- User navigation/back/stop during a request.
- Browser shutdown and page unload cleanup.
- Unsupported key system and unsupported codec messages.
- Ensure the PlayReady button is not presented as a downloader or as proof that a license was granted.
- Preserve existing Widevine, Practicu, and clear-media behavior.

### C. Honest capability/status UI

Files expected to change:
- `extension/options.js`
- `extension/options.html`
- possibly `extension/playready-service.js`

The UI must keep these independent:
- native file-helper connectivity;
- optional localhost diagnostic service reachability;
- browser-native PlayReady EME availability;
- provider endpoint configuration;
- current EME session state;
- PRD v3 signature identification.

Do not report “provisioned” based on file signature recognition or a successful HTTP health check. Do not label the Native Messaging file helper as the PlayReady CDM service.

### D. Validation

Run from the repository root:

```powershell
node --experimental-default-type=module --test extension/playready-eme.test.mjs
node --experimental-default-type=module --test extension/playready-eme-manager.test.mjs
node --experimental-default-type=module --test extension/playready-service.test.mjs
node --experimental-default-type=module --test extension/playready-manager.test.mjs
```

Also perform a manual test on a browser/OS that actually exposes `com.microsoft.playready`, using provider-authorized test content and the provider's documented license endpoint. Chromium-based browsers on Windows do not necessarily expose the PlayReady key system; detect support at runtime instead of assuming it.

## Explicit non-goals

- Do not install, launch, or expose pyplayready as a local license-challenge/key-extraction proxy.
- Do not consume the user's pyplayready `.prd` private credentials from the extension.
- Do not extract content keys, unwrap licenses, bypass authorization, or decrypt protected media outside the browser/OS trusted CDM.
- Do not claim that a PlayReady EME playback session enables protected-stream downloading. EME authorizes playback in the CDM; a separate provider-authorized download/export API would be required for downloads.
- Do not change Widevine or Practicu flows as part of this work.

## Definition of done

- Provider's written EME request/response/auth contract is linked in the PR description (no secrets).
- Automated tests cover success, HTTP errors, auth expiry, cancellation, source switching, duplicate activation, and cleanup.
- Manual test succeeds with a provider-authorized test asset on a platform reporting PlayReady EME support.
- UI accurately distinguishes helper connectivity, EME support, provider configuration, and session state.
- Existing non-PlayReady tests and workflows remain green.
