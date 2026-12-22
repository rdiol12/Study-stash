<div align="center">

<img src="docs/assets/study-stash-banner.svg" alt="Study Stash" width="100%">

<br>

[![License](https://img.shields.io/github/license/rdiol12/Study-stash?style=for-the-badge&color=blue)](LICENSE)
[![Last Commit](https://img.shields.io/github/last-commit/rdiol12/Study-stash?style=for-the-badge&color=green)](https://github.com/rdiol12/Study-stash/commits/master)
[![Issues](https://img.shields.io/github/issues/rdiol12/Study-stash?style=for-the-badge&color=orange)](https://github.com/rdiol12/Study-stash/issues)
[![Stars](https://img.shields.io/github/stars/rdiol12/Study-stash?style=for-the-badge&color=yellow)](https://github.com/rdiol12/Study-stash/stargazers)

<br>

<a href="https://www.buymeacoffee.com/rdiol12" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" height="60" width="217"></a>

*If my work helped you, a coffee keeps the next project coming.*

<br>

**A Chrome extension + native backend for studying browser media handling, DRM interoperability, and local media-library workflows.**

</div>

---

## Features

| | Feature | Description |
|---|---|---|
| :mag: | **Stream Detection** | Automatically detects HLS & DASH manifest requests from any course page |
| :arrow_down: | **Download Engine** | Queue, monitor, and track media download jobs with progress |
| :shield: | **Widevine Pipeline** | Full DASH/DRM download integration for Widevine-protected streams |
| :key: | **PlayReady Pipeline** | Auto key acquisition via pyplayready CDM, download, decrypt & mux |
| :musical_note: | **Audio + Video Muxing** | Automatic audio/video track assembly and muxing via ffmpeg |
| :file_folder: | **Local File Handling** | Native helper for file operations beyond browser sandbox restrictions |
| :books: | **Course Organization** | Keeps downloads organized and connected to your library |
| :gear: | **Extensible** | Works with any site — global sniffer captures manifests & license URLs |

## Architecture

<div align="center">
<img src="docs/assets/architecture.svg" alt="Architecture" width="90%">
</div>

<br>

The extension detects media sources in the browser, the background worker coordinates jobs, the offscreen worker handles manifest/segment processing, and the native host performs local file operations and DRM key acquisition.

## Screenshots

<div align="center">
<table>
<tr>
<td align="center"><img src="docs/images/popup.png" width="250"><br><sub>Extension Popup</sub></td>
<td align="center"><img src="docs/images/browser-popup.png" width="250"><br><sub>Browser View</sub></td>
<td align="center"><img src="docs/images/library.png" width="250"><br><sub>Library</sub></td>
</tr>
<tr>
<td align="center"><img src="docs/images/player.png" width="250"><br><sub>Player</sub></td>
<td align="center"><img src="docs/images/browser-page.png" width="250"><br><sub>Course Page</sub></td>
<td></td>
</tr>
</table>
</div>

## Project Layout

```
Study-stash/
├── extension/           # Chrome extension (UI, capture, jobs, DRM pipelines)
│   ├── manifest.json    # Extension manifest (MV3)
│   ├── background.js    # Service worker & job coordination
│   ├── keyframe.js      # Download engine (Widevine + PlayReady routing)
│   ├── sniffer.js       # Global stream & license URL capture
│   ├── playready-auto.js# PlayReady auto-decrypt pipeline
│   ├── popup.*          # Extension popup UI
│   └── vendor/          # Third-party libraries
├── native/              # Native messaging host
│   ├── ud_host.py       # Main native host (download, decrypt, mux)
│   ├── playready_license.py # PlayReady CDM license acquisition
│   └── install.ps1      # Windows native host registration
├── playready_decryptor.py # MPD parsing, decryption, verification
├── tests/               # Python test suite
├── docs/                # Documentation & assets
└── server/              # Optional server component
```

## Getting Started

1. **Clone** the repository
2. **Install Python dependencies:**
   ```
   pip install -r requirements.txt
   ```
3. **Load the extension** — open `chrome://extensions`, enable Developer Mode, click "Load unpacked" and select the `extension/` folder
4. **Register the native host** — run `native/install.ps1` in PowerShell
5. **Configure** — open the extension options and set your download directory

## How It Works

```
Browser Tab                Extension                    Native Host
    │                         │                              │
    ├─ plays stream ──────►   │                              │
    │                    sniff manifest +                     │
    │                    license URL                          │
    │                         │                              │
    │                    detect DRM type                      │
    │                    (Widevine / PlayReady)               │
    │                         │                              │
    │                         ├── PlayReady ──────────────►  │
    │                         │                         fetch MPD
    │                         │                         extract PSSH
    │                         │                         acquire keys (CDM)
    │                         │                         download segments
    │                         │                         decrypt (mp4decrypt)
    │                         │                         mux audio+video
    │                         │   ◄──────── done ───────────┤
    │                         │                              │
    │                    update job status                    │
    │                    (done / failed)                      │
```

## Development & Tests

```powershell
# Run Python tests
python -m pytest tests/ -q

# Run JS tests
node --experimental-default-type=module --test extension/playready-service.test.mjs
node --experimental-default-type=module --test extension/playready-manager.test.mjs
```

## Requirements

- **Windows 10/11**
- **Python 3.10+** with `pyplayready`, `requests`
- **Chrome** (Manifest V3)
- **mp4decrypt** (Bento4) — place in `%LOCALAPPDATA%\StudyStash\bin\`
- **ffmpeg** — on PATH or in StudyStash bin

---

<div align="center">

## :warning: Disclaimer

</div>

> **This project is provided strictly for educational and research purposes only.**

By using, downloading, copying, or modifying this software, you acknowledge and agree to the following:

1. **No Warranty.** This software is provided "AS IS", without warranty of any kind, express or implied, including but not limited to the warranties of merchantability, fitness for a particular purpose, and non-infringement.

2. **Research Use Only.** This tool is intended solely for personal research, educational purposes, security analysis, and interoperability testing. It is **not** intended to be used to infringe on the rights of content owners or service providers.

3. **User Responsibility.** You are solely responsible for ensuring that your use of this software complies with all applicable local, state, national, and international laws and regulations, including but not limited to copyright laws, digital rights management (DRM) legislation, and terms of service of any platform you interact with.

4. **No Liability.** The author(s) and contributor(s) of this project shall **not** be held liable for any damages, legal consequences, claims, or losses arising from the use or misuse of this software. This includes, but is not limited to, any direct, indirect, incidental, special, consequential, or exemplary damages, regardless of the cause of action or the theory of liability.

5. **No Encouragement of Piracy.** This project does not endorse, encourage, or promote piracy, circumvention of DRM for unauthorized distribution, or any other illegal activity. Any such use is strictly prohibited and is done entirely at the user's own risk and responsibility.

6. **DRM Research.** Any DRM-related functionality in this project exists solely for the purpose of academic research and interoperability study, as may be permitted under applicable law (e.g., DMCA Section 1201(f) for interoperability research, EU Copyright Directive Article 6 for research purposes). Users must independently verify that their use qualifies under any such exemption.

7. **Indemnification.** By using this software, you agree to indemnify, defend, and hold harmless the author(s) and contributor(s) from any and all claims, damages, obligations, losses, liabilities, costs, or expenses arising from your use of this software.

8. **No Legal Advice.** Nothing in this repository constitutes legal advice. If you are unsure whether your intended use is lawful, consult a qualified legal professional before proceeding.

**If you do not agree with these terms, do not use this software.**

---

<div align="center">

[![License](https://img.shields.io/badge/License-See%20LICENSE-blue?style=flat-square)](LICENSE)

<a href="https://www.buymeacoffee.com/rdiol12" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" height="45" width="162"></a>

<sub>Study Stash — keep your learning materials together.</sub>

</div>
