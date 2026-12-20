Native PlayReady EME adapter

`playready-eme.js` uses the browser/OS `com.microsoft.playready` EME CDM, attaches MediaKeys to a supplied video element, handles CENC encrypted events, forwards CDM license messages to an authorized provider HTTPS endpoint, and passes the license response back to the CDM. The browser/OS performs all protected-media operations; this extension does not extract keys or decrypt media.

API: import `attachPlayReadyEme(video, options)`. Supply `licenseUrl`; optionally supply `requestLicense({url,message,messageType,session})` for the provider's documented authorization/token flow. Without a callback, the adapter POSTs the binary CDM message with credentials omitted and redirects rejected. `persistentLicense` opts into persistent sessions only when supported and authorized. Call the returned controller's `close()` when the player is disposed.

Important: the custom PRD1 import format is not a browser CDM provisioning format. Native EME uses the browser/OS trusted PlayReady provisioning. This adapter does not connect to the legacy Widevine `vv:*` or Practicu clear-HLS/MP4 paths. Actual playback requires a browser/OS exposing the PlayReady key system, supported media codecs, authorized content, and the provider's real license service.

Test with `node --experimental-default-type=module --test extension/playready-eme.test.mjs`.

Player integration

The built-in player exposes a PlayReady button for the currently selected local CENC media file. Configure the provider-approved HTTPS license URL in Settings, open a lecture, then explicitly click PlayReady before playback is restarted with MediaKeys attached. The browser/OS EME CDM owns the protected-media operation. The configured endpoint must accept the raw binary EME message POST used by `playready-eme.js`; provider-specific authentication, signed requests, DASH/HLS manifest parsing, and downloader support are not implemented. The feature does not use imported PRD device credentials. Clear-media playback and existing Widevine/Practicu paths are unchanged.
