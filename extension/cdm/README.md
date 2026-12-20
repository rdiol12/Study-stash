# CDM integration status

## Widevine

The extension's existing Widevine path remains separate and unchanged. Load a
Widevine `.wvd` file from the Keyframe page.

## PlayReady service discovery

The extension checks the local pyplayready HTTP service at:

`http://127.0.0.1:7723/`

The check is a simple GET to the documented root ping endpoint. A successful
response means only that the service is reachable. It does not verify a device,
open a CDM session, request a license, or indicate that content is authorized.

Start the service separately using the configuration and instructions supplied
with your pyplayready installation. The extension does not bundle pyplayready
or device credentials. The PRD1 importer in Options is file storage and
validation only; it does not load a device into a CDM.

The browser's localhost host permission is already present in
`manifest.json`. The PlayReady health check uses a short timeout and never
sends device files, private credentials, media data, or license requests.


## Lifecycle manager

The extension includes a client-side lifecycle manager in
`playready-manager.js`. It tracks extension-owned session IDs and job
references, and can reconcile a previously recorded session after the service
worker wakes **only if** the configured backend implements the corresponding
session-status operation.

The current service adapter intentionally fails closed for session creation,
status, and close operations unless an explicitly supplied `sessionClient`
implements those documented operations. The localhost root health endpoint is
not a CDM session API. No license challenge, license response, device
provisioning, or content decryption is implemented by this integration.

The Keyframe page now shows service reachability separately from manager
session state. A session remains inactive until a supported backend adapter is
provided. The new message routes are `playready:status`,
`playready:acquire`, `playready:release`, and `playready:shutdown`.
