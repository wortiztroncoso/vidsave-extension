# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Chrome Extension (Manifest V3) that downloads Vimeo videos by detecting HLS (.m3u8), adaptive (master.json), and progressive (.mp4) streams. UI is in Spanish.

## Architecture

**Message flow:** Content Script → Background (service worker) → Offscreen Document

- **background.js** — Service worker. Passively intercepts `.m3u8`, `master.json`, `.mp4` URLs via `webRequest`. Stores detected streams per tab (`detectedStreams` Map). Manages offscreen document lifecycle. Routes messages between popup/offscreen. Handles `chrome.downloads` API calls (offscreen can't access it).
- **popup.js** — UI-only (IIFE). Detects video sources via two methods: (1) `chrome.scripting.executeScript` in MAIN world to extract `playerConfig` from page, (2) direct fetch to `player.vimeo.com/video/{id}/config`. Renders quality picker dropdown that merges progressive/HLS/adaptive options by resolution. Sends `START_DOWNLOAD` to background which forwards to offscreen.
- **offscreen.js** — Persistent download worker (IIFE, survives popup close). Handles three download types: `progressive` (direct MP4), `hls` (HLS segments), `adaptive` (master.json segments). Reports progress via `chrome.runtime.sendMessage` + `chrome.storage.session`.
- **hls-parser.js** — Zero-dependency HLS manifest parser. Handles master playlists (variants + audio renditions via `#EXT-X-MEDIA:TYPE=AUDIO`) and media playlists (segments + `#EXT-X-MAP` init segments). Exposes global `HLSParser` object.
- **fmp4-combiner.js** — Merges separate fMP4 video+audio streams into a single MP4. Parses/rebuilds moov boxes, remaps track IDs if conflicting. Uses combined moofs (both video+audio traf in a single moof with combined mdat) for VLC compatibility (VLC bug #22355). Falls back to raw concatenation on failure. Exposes global `FMP4Combiner` object.
- **content.js** — Minimal. Just sends page title to background via `SET_TITLE`.

**Script loading (globals shared via `<script>` tags, no module system):**
- `popup.html` loads: `hls-parser.js` → `popup.js` (popup uses `HLSParser` global)
- `offscreen.html` loads: `hls-parser.js` → `fmp4-combiner.js` → `offscreen.js` (offscreen uses both `HLSParser` and `FMP4Combiner` globals)

**Message protocol (all via `chrome.runtime.sendMessage`):**
| Message type | Direction | Purpose |
|---|---|---|
| `START_DOWNLOAD` | popup → background | Initiate download (background forwards as `EXEC_DOWNLOAD` to offscreen) |
| `EXEC_DOWNLOAD` | background → offscreen | Execute the actual download |
| `DL_PROGRESS` | offscreen → popup | Progress updates (pct, label, error, info) |
| `SAVE_BLOB` | offscreen → background | Save blob via `chrome.downloads` (offscreen can't access it) |
| `DOWNLOAD_DONE` | background → offscreen | Notify download complete so blob URL can be revoked |
| `GET_STREAMS` | popup → background | Get detected streams for current tab |
| `ADD_SOURCES` | popup → background | Register sources found by active extraction |
| `SET_TITLE` | content → background | Send page title to tag streams |
| `STREAM_DETECTED` | background → popup | Notify new passive detection |
| `CLEAR_STREAMS` | popup → background | Clear detected streams for tab |

**Key data flow for downloads:**
1. Popup sends `START_DOWNLOAD` → background → `EXEC_DOWNLOAD` → offscreen
2. Offscreen downloads segments via `poolDownload` (6 concurrent fetches, 3 retries each)
3. For HLS/adaptive with separate audio: downloads both track segments, then uses `FMP4Combiner.combine()` to merge
4. Offscreen sends blob URL via `SAVE_BLOB` → background calls `chrome.downloads.download()`

**Quality picker logic (`enrichQualities` in popup.js):**
Options are merged by resolution height with a priority system: progressive (3) > adaptive (2) > HLS (1). For each height, only the highest-priority source is shown. This means progressive (already muxed with audio) is preferred when available at the same resolution.

## Development

No build step, no dependencies, no tests. Load as unpacked extension in `chrome://extensions/` with Developer Mode enabled. Reload extension after changes.

To debug: inspect the offscreen document and service worker from `chrome://extensions/`. Console logs are prefixed with `[DL-HLS]`, `[DL-Adaptive]`, `[FMP4Combiner]`.

**Key constants (offscreen.js):** `MAX_CONCURRENT = 6`, `MAX_RETRIES = 3`, `RETRY_DELAY_MS = 1000`.

## Fixed Issues

- **Audio in downloads**: The fMP4 combiner uses combined moofs (both video+audio traf in single moof with shared mdat) instead of separate single-track moofs. VLC bug #22355: separate moofs per track cause audio to be dropped. With `default-base-is-moof`, VLC resolves ALL trafs as `moof_pos + data_offset` (ignoring ISO subsequent-traf rule). So: video `data_offset = moof_size + 8`, audio `data_offset = moof_size + 8 + video_payload_size`. Also: rebuilds tfhd, clears audio non-sync flags, strips sidx/styp.
- **chrome.storage.session TypeError**: The `sendProgress()` function now guards `chrome.storage.session` access with optional chaining.
