<!--suppress HtmlUnknownTarget -->
<div align="center">

<img src="docs/assets/study-stash-banner.svg" alt="Study Stash — Your learning library, organized" width="100%">

<a href="https://www.buymeacoffee.com/rdiol12" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" height="60" width="217"></a>

*If my work helped you, a coffee keeps the next project coming.*

[![License](https://img.shields.io/github/license/rdiol12/Study-stash?style=flat-square)](LICENSE)
[![Last commit](https://img.shields.io/github/last-commit/rdiol12/Study-stash?style=flat-square)](https://github.com/rdiol12/Study-stash/commits/master)
[![Issues](https://img.shields.io/github/issues/rdiol12/Study-stash?style=flat-square)](https://github.com/rdiol12/Study-stash/issues)

**A personal toolkit for collecting, organizing, and keeping course materials available for study.**

<img src="https://upload.wikimedia.org/wikipedia/commons/e/e6/%22Work_in_progress%22%2C_animated.gif" alt="Animated work in progress indicator" width="260">

<sub>Development is ongoing · Animation: Mattes, public domain (Wikimedia Commons).</sub>

</div>

---

## What is Study Stash?

Study Stash combines a browser extension with local helper services and a course-library workflow. It is designed to help you collect course media and supporting materials, manage download jobs, and keep the resulting files organized on your own computer.

## Highlights

- **Browser-based stream detection** — watches supported course pages for HLS and DASH manifest requests and lets you review detected stream information.
- **Download job management** — queue, monitor, and track media jobs from the extension, including progress and job status.
- **HLS workflows** — handles supported HLS playlists and media segments, with encrypted HLS rejected rather than treated as clear media.
- **DASH and DRM integration** — parses MPD manifests, identifies audio/video tracks, and handles DRM-aware stream workflows. The existing Widevine pipeline is part of the download engine; PlayReady support currently includes device/service and license diagnostics, with browser support dependent on the platform.
- **Local file handling** — the native helper supports file operations beyond the browser's normal download-folder restrictions.
- **Course organization** — keeps course-related downloads and names connected to the library workflow.
- **Widevine** — includes the existing Widevine DASH/DRM download integration for supported streams.
- **PlayReady diagnostics** — includes PRD device discovery/status, native-service health checks, EME capability checks, MP4/PSSH inspection, and a Microsoft test-license diagnostic.
- **Automated checks** — includes regression tests for PlayReady key-field normalization and extension-side lifecycle/service behavior.

## How the pieces fit together

<img src="docs/assets/architecture.svg" alt="Study Stash architecture diagram" width="100%">

At a high level, the extension detects and presents supported media sources, the background worker coordinates jobs, the offscreen worker handles supported manifest/segment work, and the local helper performs approved local file operations.

## Media and DRM notes

Study Stash includes DRM-aware download integrations as well as diagnostic tooling. The two DRM systems currently documented by the project have different maturity levels:

- **Widevine:** the repository includes an existing Widevine DASH/DRM download pipeline for supported streams.
- **PlayReady:** the current work adds PRD device discovery, native-service checks, EME capability reporting, MP4/PSSH inspection, and Microsoft test-license diagnostics. These checks do not by themselves establish end-to-end protected-stream download support.
- Clear HLS/DASH media uses the supported download and assembly paths.
- Actual playback and access to protected content remain dependent on the provider's authorization, license policy, and supported browser/device configuration. Use the integrations only with content you are authorized to access and save.

## Project layout

| Path | Purpose |
| --- | --- |
| `extension/` | Chrome extension UI, capture, job coordination, HLS/DASH workflows, Widevine integration, and DRM diagnostics |
| `native/` | Local native-messaging helper and PlayReady diagnostic integration |
| `tests/` | Automated regression and integration tests |
| `docs/` | Project documentation and README artwork |
| `main.py` | Main Python application entry point |
| `udemy_drm.py` | Udemy-related media/DRM metadata and integration code |

## Getting started

1. Download or clone this repository.
2. Follow the setup instructions and platform-specific notes in the project documentation.
3. Load the `extension/` directory as an unpacked extension in Chrome (enable **Developer mode** on the Extensions page).
4. Install/configure the native helper if you need local file operations or PlayReady diagnostics.
5. Open the extension, review its settings, and test first with media you are authorized to download.

> **Windows note:** The native helper and its registration manifest must be installed for the current Windows user, and the extension ID in the native-host manifest must match the installed extension.

## Development and tests

The repository contains Python and JavaScript tests. Examples:

```powershell
# Python regression tests
python -m pytest

# Extension-side PlayReady service/lifecycle tests
node --experimental-default-type=module --test extension/playready-service.test.mjs
node --experimental-default-type=module --test extension/playready-manager.test.mjs
```

Run the specific test files relevant to your change when possible. A passing unit test does not replace an end-to-end test in Chrome with the native helper installed.

## Current status

Study Stash is actively developed. Some integrations are diagnostics or partial workflows rather than complete end-to-end media support. In particular, PlayReady service health, EME support, test-license acceptance, and protected-stream playback are separate capabilities; one should not be inferred from another.

For implementation status and known PlayReady integration boundaries, see [APPLY.md](APPLY.md).

## Disclaimer, user responsibility, and notices

**Research and educational purpose.** Study Stash is intended for research, development, testing, and educational purposes, including the study of browser media handling and local media-library workflows. This stated purpose does not grant permission to access, download, copy, decrypt, or redistribute content, and does not authorize bypassing DRM, access controls, or provider restrictions. Use it only with content and systems you are authorized to test.

**Use Study Stash at your own risk.** The software is provided **“AS IS” and “AS AVAILABLE,”** without warranties or guarantees of any kind, to the maximum extent permitted by applicable law.

By using, installing, modifying, or distributing Study Stash, you are responsible for:

- Ensuring that your use complies with all applicable laws, regulations, copyright rules, and the terms that apply to the websites, courses, and services you access.
- Obtaining any permission or authorization required before downloading, copying, storing, or sharing course materials or other media.
- Using your own accounts and access rights appropriately, and protecting your credentials and downloaded files.
- Checking that downloads are permitted by the relevant content provider and that you have the right to keep or use the resulting files.
- Any consequences arising from your use, configuration, modification, or distribution of the software.

**No responsibility for user activity or content.** The maintainers and contributors are not responsible for how users operate the software, what content users access or save, or any claims, losses, damages, account actions, or legal issues arising from a user's conduct. To the maximum extent permitted by applicable law, the maintainers and contributors disclaim liability for damages arising from the use of, inability to use, or reliance on this software. Nothing in this notice excludes liability that cannot legally be excluded.

**No guarantee of operation.** Features may be incomplete, change without notice, or stop working because of browser updates, provider changes, network conditions, or third-party services. You are responsible for backups and for verifying the integrity and safety of files produced by the software.

**Third-party services and trademarks.** Study Stash is an independent project. Unless explicitly stated otherwise, it is not affiliated with, endorsed by, or sponsored by Udemy, Microsoft, Google, or any course provider. Third-party names and trademarks belong to their respective owners.

**Protected media notice.** DRM, EME, manifest, and license-related features have provider- and platform-specific limitations. A technical diagnostic or successful test-license response does not grant permission to access, copy, decrypt, or redistribute protected content. Do not use the project to bypass access controls or license restrictions. Follow the content provider's authorized playback and download options.

**Not legal advice.** This README is a general project notice, not legal advice, and may not be sufficient for every jurisdiction or distribution model. If you distribute the software or need legally enforceable terms, obtain advice from a qualified lawyer and publish a license/terms document appropriate to your situation.

## Contributing

Bug reports and focused pull requests are welcome. Include:
- Chrome and Windows versions (when relevant).
- The affected course/media type (clear HLS, clear DASH, or protected stream).
- Relevant extension/native-helper logs with cookies, authorization headers, license payloads, and content keys removed.
- The exact test command and result.

---

<div align="center">

<sub>Study Stash — keep your learning materials together.</sub>

</div>
