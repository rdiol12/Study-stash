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
credential validation, provisioning, or CDM activation. **Identify / Import**
stores metadata only. The separate **Install / Start pyplayready** action sends
the selected bytes directly to the Native Messaging host, which stores the PRD
under `%LOCALAPPDATA%\\StudyStash\\PlayReady\\devices` and configures the
upstream service. Device loading is performed by pyplayready when a CDM
operation is requested; the UI distinguishes file recognition, local file
installation, package installation, and service health.

## PlayReady service discovery

The extension currently checks the local service at `http://127.0.0.1:7723/`.
The upstream pyplayready service documents authenticated session routes:
`GET /{device}/open` creates a session and `GET /{device}/close/{session_id}`
closes it; both require `X-Secret-Key`. The root health route is unauthenticated.
The upstream Python CDM API separately documents challenge generation,
license parsing, and key enumeration, but the HTTP endpoint reference inspected
for this integration does not establish a complete remote challenge/license
contract. Do not invent route names or payload shapes.

The extension status check confirms local-service reachability only; it does
not verify that a provider license will be accepted or that content is authorized.

The Windows bootstrap is in `native/playready-service.ps1`. The Settings
page invokes it through Native Messaging. It creates a per-user virtual
environment, installs upstream pyplayready, copies the selected PRD v3 file to
local application data, writes the upstream `serve.yml` configuration, and
binds the service to `127.0.0.1:7723` by default. If Python is absent, it
attempts a per-user Python 3.12 install through winget. After setup, the
extension attempts service startup on browser launch and periodically to
recover from a stopped process. The first-time Native Messaging host
registration remains a one-time Windows installation step. Device bytes and
the generated API secret are not placed in Chrome extension storage.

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

## PlayReady DASH download path

The Keyframe downloader now supports PlayReady-protected DASH manifests. It
extracts the PlayReady PSSH and license URL, then calls the native host's
one-shot playready-license operation. The native host starts
native/playready_license.py in the isolated pyplayready virtual environment.
That helper loads the locally installed PRD, opens a CDM session, creates the
license challenge, posts it to an HTTPS license hostname explicitly allowlisted
in client.json, parses the response, returns KID/key pairs, and always closes
the session. The extension passes those keys to the existing CENC decrypt/mux
pipeline. Keys are held only in the active extension job and are not persisted.

Install with -LicenseHost "license.example.com" (repeat the parameter for
additional exact hostnames). The PlayReady path rejects non-HTTPS URLs,
redirects, hosts outside the local allowlist, and non-public DNS answers.
This is defense in depth, not a substitute for a controlled egress proxy
against DNS rebinding or a compromised allowlisted hostname.

This first integration covers DASH/CENC. PlayReady HLS is not implemented;
the existing plain-HLS downloader remains unchanged. Widevine remains on its
existing separate CDM path. Do not use the downloader for content unless you
own it or have explicit permission to export it.
