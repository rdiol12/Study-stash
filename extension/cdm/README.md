# CDM integration status

## Widevine

The extension's existing Widevine path remains separate and unchanged. Load a
Widevine `.wvd` file from the Keyframe page.

## PRD1 import state

The Options page reports three distinct facts:

- **Imported**: a PRD1 container is stored in extension local storage.
- **Structurally validated**: the custom PRD1 envelope, metadata JSON, section
  lengths, and file boundaries passed validation.
- **Provisioned**: **not implemented**. Importing this custom PRD1 container
  does not load a device into pyplayready or establish a CDM session.

PRD1 is the extension's custom storage envelope. Do not assume it is the same
format as a pyplayready device `.prd` file. The status API deliberately does
not expose the private-key section or its bytes. The existing storage record
still contains the original imported file; Chrome extension local storage is
not encrypted by this feature. Clear the stored file when it is no longer
needed and do not share the profile directory.

## PlayReady service discovery

The extension checks the local pyplayready HTTP service at:

`http://127.0.0.1:7723/`

The check is a simple GET to the documented root ping endpoint. A successful
response means only that the service is reachable. It does not verify a device,
open a CDM session, request a license, or indicate that content is authorized.

Start the service separately using the configuration and instructions supplied
with your pyplayready installation. The extension does not bundle pyplayready
or device credentials. The PRD1 importer is file storage and validation only;
it does not load a device into a CDM.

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
not a CDM session API. No device provisioning, license exchange, or media
decryption is implemented by this integration.

`playready-job-runner.js` is a lifecycle orchestration primitive. It checks
that PRD1 metadata is present, acquires a manager session, invokes a callback
provided by a separately reviewed authorized integration, and releases the
job reference in `finally`. It does not implement a stream downloader and is
not connected to `vv:*` or `practicu:*`. No `playready:run-job` message route
is registered until a documented authorized backend and playback handler
exist.

The Options page displays service reachability separately from PRD1 import and
session-manager state. A reachable service is not a provisioned CDM.
