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
The upstream pyplayready service also documents authenticated device-session
routes (including session open and close) using the `X-Secret-Key` header.
The current extension adapter does not call those routes: it only checks the
unauthenticated root health response. A successful health check confirms
reachability only; it does not verify that a configured device can open a
session, that a provider license will be accepted, or that content is authorized.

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
a documented, authorized session client is configured. No device provisioning,
license exchange, key extraction, or media decryption is implemented.

The job-runner is a lifecycle orchestration primitive, not a stream downloader
and is not connected to `vv:*` or `practicu:*`. Widevine and Practicu remain
separate and unchanged.
