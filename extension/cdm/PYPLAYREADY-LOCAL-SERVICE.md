# Local pyplayready service bootstrap

This repository does not vendor or modify pyplayready. This setup installs the
upstream package into a dedicated Python virtual environment under the current
Windows user's %LOCALAPPDATA%\StudyStash\PlayReady directory and launches its
documented serve command.

## Install

In Study Stash Settings, choose your pyplayready PRD v3 file and click
**Install / Start pyplayready**. The extension sends the selected bytes directly
to the already-installed Native Messaging host. They are written under
`%LOCALAPPDATA%\\StudyStash\\PlayReady\\devices` and are never stored in
Chrome extension storage.

The setup creates an isolated Python virtual environment, installs upstream
pyplayready and aiohttp, and starts the service. If Python 3 is missing, the
setup attempts a per-user Python 3.12 installation through Windows `winget`.
If winget is unavailable or installation is blocked, install Python 3.12 once
and click the button again.

The existing Native Messaging host must already be registered with Brave or
Chrome. That one-time Windows registration cannot be performed by an extension
alone; use `native\\install.ps1` and restart the browser if the host is
not connected.

For manual setup from PowerShell:

~~~powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\\native\\playready-service.ps1 -Action Install -DevicePath "C:\\path\\to\\your-device.prd"
~~~

The script:

1. Checks the PRD v3 signature (format identification only; not full structural
   or credential validation).
2. Copies the supplied device file to the user's local application-data folder.
3. Creates an isolated Python virtual environment.
4. Installs upstream pyplayready and aiohttp in the isolated venv.
5. Writes a local serve.yml with a newly generated API secret.
6. Stores the device path and explicitly allowed HTTPS license hostname(s)
   in the protected local client.json.
7. Starts the upstream service bound to 127.0.0.1 and checks its root health
   endpoint.

The original device file is not copied into Chrome extension storage. The local
copy and generated configuration contain sensitive device material and must be
protected as credentials. The secret is stored in plaintext in the user's local
configuration file; do not commit, upload, log, or share that file.

LicenseHost is an exact hostname allowlist, not a URL or wildcard. The Settings
page accepts comma-separated hostnames and writes them to the protected local
configuration when Install / Start is clicked. Leave the field empty to install
and start the runtime without enabling license requests; the license helper
fails closed until a hostname is configured. The one-shot license adapter
rejects HTTP, redirects, non-allowlisted hosts, and non-public DNS answers.

After installation, the extension starts the service when the browser starts and
checks it periodically. If the process has stopped, it attempts to restart it
without reinstalling packages. If the virtual environment is damaged, use
Install / Start again with the PRD file selected.

## Status and stop

~~~powershell
.\native\playready-service.ps1 -Action Status
.\native\playready-service.ps1 -Action Start
.\native\playready-service.ps1 -Action Stop
~~~

Stop only stops the PID recorded by this script. It does not search for or kill
an unrelated process that happens to use the same port.

## Current integration boundary

This bootstrap proves that the upstream service can be installed and reached.
The extension now supports a DASH PlayReady path: it parses the PlayReady PSSH
and license URL from the MPD, invokes the upstream pyplayready Python CDM in
the isolated venv, sends the license challenge to an allowlisted HTTPS host,
and passes returned KID/key pairs into the existing CENC decrypt/mux pipeline.
The .prd remains local. HLS PlayReady is not yet implemented; the existing
plain-HLS path is unchanged. A successful service health check is not proof
that a provider license will be accepted.

The license request currently uses a PlayReady SOAP POST with
Content-Type: text/xml; charset=UTF-8 and forwards configured request headers.
Do not put the generated API secret, PRD contents, private credentials,
license messages, or keys in source control.

## Upstream terms

The upstream pyplayready project currently declares CC BY-NC-ND 4.0. This
repository therefore installs it as an external dependency rather than copying
or modifying its source. Review the upstream license and obtain appropriate
permission before commercial use or redistribution.

Upstream: https://git.gay/ready-dl/pyplayready
