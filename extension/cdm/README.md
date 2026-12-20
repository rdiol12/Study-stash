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

The extension checks the local service at `http://127.0.0.1:7723/`. A successful
health check confirms only reachability. It does not verify a device, open a CDM
session, request a license, or indicate that content is authorized.

The browser's localhost host permission is already present in `manifest.json`.
The PlayReady health check never sends device files, private credentials, media
data, or license requests.

## Lifecycle manager

The lifecycle manager tracks extension-owned session IDs and job references.
The service adapter fails closed for session creation, status, and close unless
a documented, authorized session client is configured. No device provisioning,
license exchange, key extraction, or media decryption is implemented.

The job-runner is a lifecycle orchestration primitive, not a stream downloader
and is not connected to `vv:*` or `practicu:*`. Widevine and Practicu remain
separate and unchanged.
