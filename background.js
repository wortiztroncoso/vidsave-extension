/**
 * Background Service Worker
 * - Passive interception of .m3u8 / master.json / .mp4 via webRequest
 * - Stores detected streams per tab
 * - Manages offscreen document for persistent downloads
 * - Handles messages from popup, offscreen, and content scripts
 */

const detectedStreams = new Map(); // tabId -> Map<key, streamInfo>

// ─── WebRequest: passive interception ───

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    const { url, tabId, type } = details;
    if (tabId < 0) return;

    const lower = url.toLowerCase();

    if (lower.includes('.m3u8')) {
      addStream(tabId, { key: url, url, sourceType: 'hls', label: 'HLS Stream', resolution: parseRes(url) });
    } else if (lower.includes('master.json')) {
      addStream(tabId, { key: url, url, sourceType: 'master_json', label: 'Vimeo Adaptive', resolution: null });
    } else if (
      (lower.includes('vimeo') || lower.includes('akamaized') || lower.includes('fastly')) &&
      lower.includes('.mp4') && type === 'media'
    ) {
      addStream(tabId, { key: url, url, sourceType: 'progressive', label: 'MP4 Progresivo', resolution: parseRes(url) });
    }
  },
  { urls: ['<all_urls>'] }
);

function addStream(tabId, info) {
  if (!detectedStreams.has(tabId)) detectedStreams.set(tabId, new Map());
  const map = detectedStreams.get(tabId);
  if (map.has(info.key)) return;
  info.timestamp = Date.now();
  if (!info.title) info.title = null;
  map.set(info.key, info);
  updateBadge(tabId);
  chrome.runtime.sendMessage({ type: 'STREAM_DETECTED', tabId, stream: info }).catch(() => {});
}

function parseRes(url) {
  const m = url.match(/[\/_\-.](\d{3,4})[pP][\/_\-\.?]/);
  if (m) return m[1] + 'p';
  const d = url.match(/(\d{3,4})x(\d{3,4})/);
  if (d) return d[1] + 'x' + d[2];
  return null;
}

function updateBadge(tabId) {
  const map = detectedStreams.get(tabId);
  const n = map ? map.size : 0;
  chrome.action.setBadgeText({ text: n > 0 ? String(n) : '', tabId });
  chrome.action.setBadgeBackgroundColor({ color: '#00adef', tabId });
}

// ─── Download completion: notify offscreen to revoke blob URLs ───

chrome.downloads.onChanged.addListener((delta) => {
  if (delta.state && (delta.state.current === 'complete' || delta.state.current === 'interrupted')) {
    chrome.runtime.sendMessage({ type: 'DOWNLOAD_DONE', downloadId: delta.id }).catch(() => {});
  }
});

// ─── Tab lifecycle ───

chrome.tabs.onRemoved.addListener((tabId) => detectedStreams.delete(tabId));
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading') {
    detectedStreams.delete(tabId);
    chrome.action.setBadgeText({ text: '', tabId });
  }
});

// ─── Offscreen document management ───

async function ensureOffscreen() {
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Download and assemble video segments',
    });
  } catch {
    // Already exists
  }
}

// ─── Messages ───

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Route download commands to offscreen document
  if (msg.type === 'START_DOWNLOAD') {
    const id = `${msg.tabId}:${msg.idx}`;
    (async () => {
      await ensureOffscreen();
      chrome.runtime.sendMessage({
        type: 'EXEC_DOWNLOAD',
        id,
        downloadType: msg.downloadType,
        url: msg.url,
        title: msg.title,
        variantUrl: msg.variantUrl || null,
        audioUrl: msg.audioUrl || null,
        videoIndex: msg.videoIndex != null ? msg.videoIndex : null,
      }).catch(() => {});
    })();
    sendResponse({ ok: true });
    return true;
  }

  // Save blob — offscreen can't use chrome.downloads, so it delegates here
  if (msg.type === 'SAVE_BLOB') {
    chrome.downloads.download({ url: msg.url, filename: msg.filename, saveAs: false }, (id) => {
      if (chrome.runtime.lastError) {
        sendResponse({ error: chrome.runtime.lastError.message });
      } else {
        sendResponse({ ok: true, id });
      }
    });
    return true;
  }

  // DL_PROGRESS — just let it pass through (popup listens directly)
  if (msg.type === 'DL_PROGRESS') {
    return false;
  }

  if (msg.type === 'GET_STREAMS') {
    const map = detectedStreams.get(msg.tabId);
    sendResponse({ streams: map ? Array.from(map.values()) : [] });
    return true;
  }

  if (msg.type === 'ADD_SOURCES') {
    // Accept tabId from the message (sent by popup or content script)
    const tabId = msg.tabId || sender.tab?.id;
    if (!tabId) { sendResponse({ ok: false }); return true; }
    for (const src of (msg.sources || [])) {
      addStream(tabId, {
        key: src.url,
        url: src.url,
        sourceType: src.sourceType || 'progressive',
        label: src.label || 'Video',
        resolution: src.resolution || null,
        title: src.title || null,
        quality: src.quality || null,
        fileSize: src.fileSize || null,
      });
    }
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'SET_TITLE') {
    const tabId = msg.tabId || sender.tab?.id;
    if (tabId && detectedStreams.has(tabId)) {
      for (const [, s] of detectedStreams.get(tabId)) {
        if (!s.title) s.title = msg.title;
      }
    }
    return false;
  }

  if (msg.type === 'CLEAR_STREAMS') {
    detectedStreams.delete(msg.tabId);
    chrome.action.setBadgeText({ text: '', tabId: msg.tabId });
    sendResponse({ ok: true });
    return true;
  }

  return false;
});
