# CDM integration status

## Widevine

The extension's existing Widevine path remains separate and unchanged. Load a
Widevine `.wvd` file from the Keyframe page.

## Device-file formats

The Options page recognizes two distinct file formats:

- **Custom PRD1**: the extension's own container. Its importer validates the
  PRD1 envelope, metadata JSON, section lengths, and file boundaries. The
  existing PRD1 storage feature retains the original container, including its
  private-key section, in Chrome extension local storage. That storage is not
  encrypted by this feature.
- **pyplayready PRD v3**: files beginning with the four-byte signature
  `PRD\\x03` are recognized as pyplayready device files. The extension stores
  only identification metadata (format, version, filename, size, and import
  time). It does **not** store the uploaded bytes or inspect/use device
  credentials.

For pyplayready PRD v3, signature recognition is not full structural validation,
credential validation, provisioning, or CDM activation. The Options page reports
these states separately. A recognized file is not loaded into a CDM.

## PlayReady service discovery

The extension currently checks the local service at `http://127.0.0.1:7723/`.
The upstream pyplayready service documents authenticated session routes:
`GET /{device}/open` creates a session and `GET /{device}/close/{session_id}`
closes it; both require `X-Secret-Key`. The root health route is unauthenticated.
The upstream Python CDM API separately documents challenge generation,
license parsing, and key enumeration, but the HTTP endpoint reference inspected
for this integration does not establish a complete remote challenge/license
contract. Do not invent route names or payload shapes.

The current extension adapter does not call the authenticated routes: it only
checks the unauthenticated root health response. A successful health check
confirms reachability only; it does not verify that a configured device can open
a session, that a provider license will be accepted, or that content is authorized.

The Windows bootstrap is in `native/playready-service.ps1`. It installs the
upstream package in a per-user virtual environment, copies the selected PRD v3
file to local application data, writes the upstream `serve.yml` configuration,
and binds the service to `127.0.0.1:7723` by default. It does not place device
bytes or the generated API secret in Chrome extension storage.

The browser's localhost host permission is already present in `manifest.json`.
The current PlayReady health check never sends device files, private
credentials, media data, or license requests.

## Lifecycle manager

The lifecycle manager tracks extension-owned session IDs and job references.
The service adapter fails closed for session creation, status, and close unless
a documented session client is configured. The documented remote interface
does not currently provide a session-status route, so restart recovery cannot
safely infer that a persisted session is still active. No device provisioning,
provider-specific license exchange, or media export pipeline is implemented.

The job-runner is a lifecycle orchestration primitive, not a stream downloader
and is not connected to `vv:*` or `practicu:*`. Widevine and Practicu remain
separate and unchanged.


## Native Messaging session bridge

The native host reads the generated `client.json` under
`%LOCALAPPDATA%\StudyStash\PlayReady` and keeps the shared secret out of
extension storage and JavaScript. It calls only the documented upstream
`GET /{device}/open` and `GET /{device}/close/{session_id}` routes. The
bootstrap restricts ACLs on the secret-bearing configuration and device file
to the current Windows account and SYSTEM.

The extension can now open and close an upstream CDM session through Native
Messaging. Upstream does not document a session-status route, so worker restart
recovery best-effort closes a previously persisted session and starts fresh;
it does not claim that an old session is still active.

**Still not a complete PlayReady downloader:** the documented upstream HTTP
server exposes no challenge-generation, provider-license exchange, license
parsing, or key-enumeration routes. The extension does not yet connect
pyplayready's Python CDM API to the provider's authorized license flow, nor
does it feed PlayReady keys into the existing CENC download pipeline. The
existing Widevine downloader remains separate. No successful PlayReady media
download is claimed by this bridge.
