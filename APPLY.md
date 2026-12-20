# PlayReady lifecycle integration status

The v2 patch bundle has been applied to the extension directory.

## Integrated files
- `extension/playready-service.js` — health check plus fail-closed adapter requiring an explicitly supplied, documented session client.
- `extension/playready-manager.js` — client-side session lifecycle state manager.
- `extension/playready-manager.test.mjs` — lifecycle tests using a mock service.
- `extension/playready-service.test.mjs` — service adapter health-check tests.
- `extension/background.js` — manager initialization, recovery hook, and `playready:*` message routing.
- `extension/keyframe.html` / `extension/keyframe-ui.js` — separate service and session indicators.
- `extension/cdm/README.md` — current limitations and lifecycle API notes.

## Deliberately not integrated
- No PlayReady session client or backend session API is present in this repository.
- No CDM provisioning, license challenge/response, or content decryption is implemented.
- No existing job runner acquires/releases PlayReady sessions; current PracticU HLS/MP4 jobs are plain-media jobs and must remain separate.
- Widevine files and behavior remain unchanged.

## Verification
Run:
```bash
node --experimental-default-type=module --test extension/prd-store.test.mjs
node --experimental-default-type=module --test extension/playready-service.test.mjs
node --experimental-default-type=module --test extension/playready-manager.test.mjs
```

These tests have not yet been executed against this branch. The manager tests use a mock backend and do not establish real CDM compatibility.
