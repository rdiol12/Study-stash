# Study-stash — PRD1 integration notes

The Chrome extension lives in `extension/`. Its manifest loads `extension/background.js` and `extension/options.html`.

## PRD1 files

- `extension/prd-store.js`: PRD1 envelope parsing, size checks, import/status/clear operations, and storage in `chrome.storage.local`.
- `extension/options.html` and `extension/options.js`: settings UI for importing, replacing, inspecting, and clearing a PRD1 file.
- `extension/background.js`: routes the `prd:status`, `prd:import`, and `prd:clear` messages to the store module.
- `tools/make_prd.py`: standalone utility that creates the project's custom PRD1 container from certificate and key input files.

## Important limitations

PRD1 is a **custom container format**, not an official PlayReady provisioning format. The extension currently validates and stores the container; it does not load the contents into a PlayReady CDM, create PlayReady sessions, or implement an authorized license flow.

The complete imported container, including its private-key section, is stored in `chrome.storage.local` without encryption by this feature. Treat the file and browser profile as sensitive.

The packer checks certificate parsing, issuer/subject ordering, and that the supplied private key matches the leaf certificate. It does not verify certificate-chain signatures or establish trust.
