# VidSave – Video Manager Extension

Chrome extension (Manifest V3) that detects and saves streaming videos in multiple qualities. Supports HLS (.m3u8) streams, adaptive (master.json), fMP4 muxing, and progressive MP4.

![Chrome](https://img.shields.io/badge/Chrome-Manifest%20V3-blue)
![License](https://img.shields.io/badge/License-MIT-green)

### Keywords
`hls-downloader` `m3u8` `fmp4` `streaming-video` `chrome-extension` `manifest-v3` `video-saver` `adaptive-streaming` `segment-downloader`

<p align="center">
  <img src="screenshots/popup.png" alt="VidSave popup" width="400">
</p>

## Features

- **Auto-detection** — Detects video streams automatically when you visit a video page
- **Multiple qualities** — Choose from all available resolutions (360p to 4K)
- **Three stream types** — Progressive MP4, HLS (.m3u8), and adaptive (master.json)
- **Smart quality picker** — Merges all sources by resolution, prefers progressive (already muxed with audio)
- **Audio merging** — Automatically combines separate video+audio tracks for HLS/adaptive streams
- **Background downloads** — Downloads continue even after closing the popup
- **Embedded videos** — Detects embedded video players on third-party sites
- **No dependencies** — Zero external libraries, pure vanilla JS

## Installation

1. Download or clone this repository:
   ```bash
   git clone https://github.com/wortiztroncoso/vidsave-extension.git
   ```
2. Open Chrome and go to `chrome://extensions/`
3. Enable **Developer mode** (top-right toggle)
4. Click **Load unpacked** and select the cloned folder
5. Navigate to any video and click the extension icon

## How it works

```
Content Script ──> Background (service worker) ──> Offscreen Document
     |                    |                              |
  Page title        Intercepts streams            Downloads segments
                    via webRequest               Merges video+audio
                                                  Saves final file
```

1. **Detection**: The background service worker passively intercepts `.m3u8`, `master.json`, and `.mp4` URLs via `chrome.webRequest`. The popup also actively extracts `playerConfig` from the page.
2. **Quality selection**: All detected sources are merged by resolution height. Progressive sources (already contain audio) are preferred over streaming sources at the same resolution.
3. **Download**: Segments are fetched with 6 concurrent connections and 3 retries each. For HLS/adaptive with separate audio tracks, both are downloaded and merged using the built-in fMP4 combiner.
4. **Muxing**: The fMP4 combiner rebuilds moov boxes, remaps track IDs, and uses combined moofs (video+audio traf in a single moof) for maximum player compatibility.

## Project structure

```
├── manifest.json        # Extension manifest (V3)
├── background.js        # Service worker: stream detection, message routing
├── popup.html/js        # UI: quality picker, download trigger
├── offscreen.html/js    # Download worker: fetches segments, merges tracks
├── content.js           # Sends page title to background
├── hls-parser.js        # Zero-dependency HLS manifest parser
├── fmp4-combiner.js     # fMP4 video+audio merger
├── icons/               # Extension icons
└── privacy-policy.html  # Privacy policy
```

## Debugging

- Open `chrome://extensions/`, find VidSave, and click **service worker** to inspect the background script
- Click **Inspect views: offscreen.html** to debug downloads
- Console logs are prefixed with `[DL-HLS]`, `[DL-Adaptive]`, `[FMP4Combiner]`

## Disclaimer

> This tool is intended for downloading videos you own or have explicit permission to download. Respect copyright laws and the platform's Terms of Service. The developers are not responsible for any misuse of this software.

## License

[MIT](LICENSE)
