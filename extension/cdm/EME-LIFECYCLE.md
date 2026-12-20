# Browser-native PlayReady EME lifecycle

The extension includes a lifecycle owner for browser-native PlayReady EME controllers: `playready-eme-manager.js`.

## Scope
- Runs in a page/player context where a real `HTMLVideoElement` exists.
- Acquires one EME controller per job ID and coalesces duplicate acquisitions.
- Releases a job controller or closes all controllers during player teardown.
- Handles shutdown racing an in-progress acquisition by closing a late controller.
- Retains a controller if close fails, so the caller can retry.
- Reports active/pending job IDs and lifecycle state.

This is separate from the service-worker manager and legacy Widevine/Practicu paths. It does not start or stop a local pyplayready process, read `.prd` credentials, create license challenges, or extract content keys. The browser/OS trusted CDM owns protected-media work.

## Integration contract
A player with a provider-authorized media source and documented license server can instantiate this manager in the same page context as its video element:
- Call `acquire(jobId, videoElement, { licenseUrl, requestLicense })` when initializing authorized encrypted playback.
- Supply the provider documented HTTPS authorization/token callback as `requestLicense` when plain binary POST is not the provider contract.
- Call `release(jobId)` when the player/job finishes or is cancelled.
- Call `shutdown()` when the player is disposed; it waits for pending acquisition and closes every controller.

Do not guess a provider endpoint, authentication scheme, or request format. The repository currently has no provider-specific PlayReady license contract, so this is a tested lifecycle primitive and is not wired to a downloader.

## Validation
```powershell
node --experimental-default-type=module --test extension/playready-eme.test.mjs
node --experimental-default-type=module --test extension/playready-eme-manager.test.mjs
```
