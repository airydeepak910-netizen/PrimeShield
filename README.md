# PrimeShield — Prime Video Ad Blocker & Netflix-Style Auto-Next

A lightweight Manifest V3 Chrome extension that blocks Amazon Prime Video pre-roll, mid-roll, and pause ads, and adds a Netflix-style **Next Episode** button with a 5-second auto-play countdown before end credits.

## Features

- **Network-Level Ad Blocking (`declarativeNetRequest`):** Blocks known Prime Video ad endpoints (`/cdp/getVideoAds`, `amazon.dev/getVideoAds`, `amazon.dev/getAds`, `videorolls.row.aiv-cdn.net`, `mads.amazon.com`, and `amazon-adsystem.com` on Prime Video) and strips `deviceAdInsertionTypeOverride` / `CuepointPlaylist` parameters.
- **Playback API & Cuepoint Pruning:** Intercepts `GetPlaybackResources` / `GetVodPlaybackResources` responses in the `MAIN` world at `document_start` to prune `cuepointPlaylist`, `cuepoints`, pause ads (`pauseBehavior`, `pauseAdsResolution`), and ad playlist entries without affecting video quality or subtitles.
- **DASH (`.mpd`) & HLS (`.m3u8`) Manifest Stripping:** Strips `Ad`, `Draper`, and `/interstitial/` periods from streaming manifests (including `ArrayBuffer` XHR responses) with safety guards so playback never stalls.
- **Smart Fallback Ad-Skipper & Muter:** Auto-clicks pre-roll/promo skip buttons and mutes, hides, and fast-forwards any server-side ad that slips through, restoring exact audio/speed when the show resumes.
- **Netflix-Style Next Episode + Auto-Next (5s):** Reads Prime Video end-credits timestamps (`transitionTimecodes` / `skipElements`) and displays a floating **Next Episode** button in both normal and fullscreen modes right when credits start, with a 5-second auto-play countdown, **Watch Credits** cancel button, and `Shift + N` shortcut.
- **Granular Controls Popup:** Toggle every protection layer independently and view live blocked statistics.

## Installation (Chrome / Chromium)

1. Clone or download this repository.
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (top-right).
4. Click **Load unpacked** and select the `extension/` folder inside this repo.
5. Open or refresh [primevideo.com](https://www.primevideo.com) (or `amazon.in` / `amazon.com`).

## Running Tests

```bash
node tests/verify.mjs
```
