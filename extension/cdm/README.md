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
