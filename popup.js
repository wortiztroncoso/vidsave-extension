/**
 * Popup Script — v1.6
 *
 * UI only — detection, rendering, quality picker (progressive MP4 only).
 * Downloads run in offscreen document (persist when popup closes).
 * Progress is received via chrome.runtime messages + chrome.storage.session.
 */
(function () {
  'use strict';

  const streamList = document.getElementById('streamList');
  const emptyState = document.getElementById('emptyState');
  const statusBar = document.getElementById('statusBar');

  let currentTabId = null;
  let currentTabUrl = '';

  // ─── Init ───

  async function init() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) return;
    currentTabId = tab.id;
    currentTabUrl = tab.url || '';

    statusBar.textContent = 'Buscando videos...';

    await Promise.allSettled([
      activeExtraction(tab),
      loadPassiveStreams(),
    ]);

    // Load again after active extraction may have added new sources
    await loadPassiveStreams();

    // Restore any active/completed downloads from session storage
    await restoreDownloadStates();

    // Clear button handler
    const clearBtn = document.getElementById('clearBtn');
    if (clearBtn) {
      clearBtn.addEventListener('click', async () => {
        await chrome.runtime.sendMessage({ type: 'CLEAR_STREAMS', tabId: currentTabId });
        try {
          const data = await chrome.storage.session.get(null);
          const keysToRemove = Object.keys(data).filter(k => k.startsWith(`dl_${currentTabId}:`));
          if (keysToRemove.length) await chrome.storage.session.remove(keysToRemove);
        } catch {}
        clearItems();
        emptyState.style.display = 'block';
        statusBar.textContent = 'Cache limpiado. Reproduce un video para detectar.';
      });
    }
  }

  // ═══════════════════════════════════════════════════
  // ─── Download progress: listen + restore ──────────
  // ═══════════════════════════════════════════════════

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'DL_PROGRESS') {
      const parts = msg.id.split(':');
      const tabId = parseInt(parts[0]);
      const idx = parseInt(parts[1]);
      if (tabId === currentTabId && !isNaN(idx)) {
        applyDownloadState(idx, msg);
      }
    }
  });

  function applyDownloadState(idx, state) {
    const p = prog(idx);
    if (!p.container) return;

    p.container.classList.add('active');
    const errEl = document.getElementById(`error-${idx}`);

    if (state.error) {
      showErr(idx, state.error);
      enableBtns(idx);
    } else if (state.pct >= 100) {
      setProgress(p, 100, state.label);
      markDone(idx);
      if (state.info) showInfo(idx, state.info);
    } else {
      disableBtns(idx);
      if (errEl) { errEl.style.display = 'none'; errEl.className = 'error-msg'; }
      setProgress(p, state.pct, state.label);
    }
  }

  async function restoreDownloadStates() {
    try {
      const data = await chrome.storage.session.get(null);
      const prefix = `dl_${currentTabId}:`;
      for (const [key, state] of Object.entries(data)) {
        if (!key.startsWith(prefix)) continue;
        const idx = parseInt(key.substring(prefix.length));
        if (!isNaN(idx) && state) applyDownloadState(idx, state);
      }
    } catch {}
  }

  // ─── Active Extraction ───

  async function activeExtraction(tab) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        world: 'MAIN',
        func: extractConfigFromPage,
      });
      for (const frame of results) {
        if (frame.result?.length > 0) {
          await chrome.runtime.sendMessage({ type: 'ADD_SOURCES', tabId: tab.id, sources: frame.result });
        }
      }
    } catch (e) { console.log('Scripting injection failed:', e.message); }

    const videoId = extractVimeoVideoId(currentTabUrl);
    if (videoId) {
      try {
        const sources = await fetchPlayerConfig(videoId);
        if (sources.length > 0) {
          await chrome.runtime.sendMessage({ type: 'ADD_SOURCES', tabId: tab.id, sources });
        }
      } catch (e) { console.log('Direct config fetch failed:', e.message); }
    }
  }

  // ─── Page-level config extraction (MAIN world) ───

  function extractConfigFromPage() {
    const sources = [];
    const seen = new Set();

    function addSource(src) {
      if (!src.url || seen.has(src.url)) return;
      seen.add(src.url);
      sources.push(src);
    }

    function extractFromConfig(config) {
      const title = config.video?.title || config.name || document.title || '';

      const prog = config.request?.files?.progressive;
      if (Array.isArray(prog)) {
        for (const p of prog) {
          if (p.url) {
            addSource({
              url: p.url, sourceType: 'progressive',
              label: 'MP4 ' + (p.quality || (p.height ? p.height + 'p' : '')),
              resolution: p.quality || (p.height ? p.height + 'p' : null),
              quality: p.quality || null, fileSize: p.size || null, title,
            });
          }
        }
      }

      const hls = config.request?.files?.hls;
      if (hls?.cdns) {
        for (const k in hls.cdns) {
          const u = hls.cdns[k].url || hls.cdns[k].avc_url;
          if (u) addSource({ url: u, sourceType: 'hls', label: 'HLS (' + k + ')', resolution: null, title });
        }
      }

      const dash = config.request?.files?.dash;
      if (dash?.cdns) {
        for (const k in dash.cdns) {
          const u = dash.cdns[k].url || dash.cdns[k].avc_url;
          if (u) addSource({ url: u, sourceType: 'master_json', label: 'Adaptive (' + k + ')', resolution: null, title });
        }
      }
    }

    try {
      if (typeof window !== 'undefined') {
        const candidates = [
          window.playerConfig, window.vimeo?.clip_page_config?.player,
          window.__player_config, window.config,
        ];
        for (const c of candidates) {
          if (c?.request?.files) extractFromConfig(c);
        }
      }
    } catch {}

    try {
      const scripts = document.querySelectorAll('script:not([src])');
      for (const s of scripts) {
        const t = s.textContent;
        if (!t || t.length < 100 || !t.includes('"request"') || !t.includes('"files"')) continue;
        const patterns = [/(?:var\s+)?config\s*=\s*\{/, /playerConfig\s*=\s*\{/, /(?:window\.)?vimeo_esi\s*=\s*\{/];
        for (const pat of patterns) {
          const match = pat.exec(t);
          if (!match) continue;
          const braceStart = t.indexOf('{', match.index);
          if (braceStart === -1) continue;
          let depth = 0, inStr = false, esc2 = false, end = -1;
          for (let i = braceStart; i < t.length; i++) {
            const ch = t[i];
            if (esc2) { esc2 = false; continue; }
            if (ch === '\\' && inStr) { esc2 = true; continue; }
            if (ch === '"') { inStr = !inStr; continue; }
            if (inStr) continue;
            if (ch === '{') depth++;
            else if (ch === '}') { depth--; if (depth === 0) { end = i; break; } }
          }
          if (end > braceStart) {
            try {
              const obj = JSON.parse(t.substring(braceStart, end + 1));
              if (obj.request?.files) extractFromConfig(obj);
            } catch {}
          }
        }
      }
    } catch {}

    return sources;
  }

  function extractVimeoVideoId(url) {
    if (!url) return null;
    try {
      const u = new URL(url);
      if (u.hostname === 'player.vimeo.com') { const m = u.pathname.match(/\/video\/(\d+)/); return m ? m[1] : null; }
      if (u.hostname.endsWith('vimeo.com')) { const m = u.pathname.match(/\/(\d{5,})/); return m ? m[1] : null; }
    } catch {}
    return null;
  }

  async function fetchPlayerConfig(videoId) {
    for (const configUrl of [
      `https://player.vimeo.com/video/${videoId}/config`,
      `https://player.vimeo.com/video/${videoId}?app_id=122963`,
    ]) {
      try {
        const resp = await fetch(configUrl, { headers: { 'Referer': 'https://vimeo.com/' } });
        if (!resp.ok) continue;
        const ct = resp.headers.get('content-type') || '';
        if (ct.includes('application/json')) {
          const config = await resp.json();
          if (config.request?.files) return extractSourcesFromConfig(config);
        }
        const html = await resp.text();
        const ex = extractConfigFromHtml(html);
        if (ex.length > 0) return ex;
      } catch {}
    }
    return [];
  }

  function extractConfigFromHtml(html) {
    const marker = '"request":';
    let idx = html.indexOf(marker);
    if (idx === -1) return [];
    let braceStart = html.lastIndexOf('{', idx);
    if (braceStart === -1) return [];
    for (let attempt = 0; attempt < 5 && braceStart >= 0; attempt++) {
      let depth = 0, inStr = false, esc2 = false;
      for (let i = braceStart; i < html.length; i++) {
        const ch = html[i];
        if (esc2) { esc2 = false; continue; }
        if (ch === '\\' && inStr) { esc2 = true; continue; }
        if (ch === '"') { inStr = !inStr; continue; }
        if (inStr) continue;
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            try {
              const obj = JSON.parse(html.substring(braceStart, i + 1));
              if (obj.request?.files) return extractSourcesFromConfig(obj);
            } catch {}
            break;
          }
        }
      }
      braceStart = html.lastIndexOf('{', braceStart - 1);
    }
    return [];
  }

  function extractSourcesFromConfig(config) {
    const sources = [], seen = new Set();
    const title = config.video?.title || '';
    function add(src) { if (!src.url || seen.has(src.url)) return; seen.add(src.url); sources.push(src); }

    const prog = config.request?.files?.progressive;
    if (Array.isArray(prog)) {
      for (const p of prog) {
        if (p.url) add({
          url: p.url, sourceType: 'progressive',
          label: 'MP4 ' + (p.quality || (p.height ? p.height + 'p' : '')),
          resolution: p.quality || (p.height ? p.height + 'p' : null),
          quality: p.quality || null, fileSize: p.size || null, title,
        });
      }
    }
    const hls = config.request?.files?.hls;
    if (hls?.cdns) { for (const k in hls.cdns) { const u = hls.cdns[k].url || hls.cdns[k].avc_url; if (u) add({ url: u, sourceType: 'hls', label: 'HLS (' + k + ')', resolution: null, title }); } }
    const dash = config.request?.files?.dash;
    if (dash?.cdns) { for (const k in dash.cdns) { const u = dash.cdns[k].url || dash.cdns[k].avc_url; if (u) add({ url: u, sourceType: 'master_json', label: 'Adaptive (' + k + ')', resolution: null, title }); } }
    return sources;
  }

  // ─── Passive streams ───

  async function loadPassiveStreams() {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_STREAMS', tabId: currentTabId });
    renderStreams(resp?.streams || []);
  }

  // ═══════════════════════════════════════════════════════════════
  // ─── Rendering — Group by video, <select> quality picker ───
  // ═══════════════════════════════════════════════════════════════

  function renderStreams(streams) {
    if (!streams.length) {
      emptyState.style.display = 'block';
      statusBar.textContent = 'No se detectaron streams. Reproduce un video.';
      clearItems();
      return;
    }

    const groups = groupByVideo(streams);
    emptyState.style.display = 'none';
    statusBar.textContent = `${groups.length} video(s) detectado(s)`;
    clearItems();
    groups.forEach((g, i) => streamList.appendChild(createVideoCard(g, i)));
    enrichQualities(groups);
  }

  function clearItems() {
    Array.from(streamList.children).forEach(c => { if (c !== emptyState) c.remove(); });
  }

  function groupByVideo(streams) {
    const map = new Map();
    for (const s of streams) {
      const key = (s.title || '').trim() || s.url;
      if (!map.has(key)) map.set(key, { title: s.title || '', progressive: [], hls: null, adaptive: null });
      const g = map.get(key);
      if (s.sourceType === 'progressive') g.progressive.push(s);
      else if (s.sourceType === 'hls' && !g.hls) g.hls = s;
      else if (s.sourceType === 'master_json' && !g.adaptive) g.adaptive = s;
    }
    const result = [];
    for (const [, g] of map) {
      g.progressive.sort((a, b) => (parseInt(b.resolution) || 0) - (parseInt(a.resolution) || 0));
      result.push(g);
    }
    return result;
  }

  // ═══════════════════════════════════════════════════════════════
  // ─── Quality enrichment: unified dropdown by resolution ───────
  // ═══════════════════════════════════════════════════════════════

  const qualityMeta = new Map();

  function parseResHeight(res) {
    if (!res) return 0;
    const m = res.match(/(\d+)x(\d+)/);
    if (m) return parseInt(m[2]);
    return parseInt(res) || 0;
  }

  async function enrichQualities(groups) {
    for (let gi = 0; gi < groups.length; gi++) {
      const group = groups[gi];
      const select = document.getElementById(`quality-${gi}`);
      if (!select || (!group.hls && !group.adaptive)) continue;
      if (!qualityMeta.has(gi)) qualityMeta.set(gi, new Map());

      // Priority: 3=progressive (con audio), 2=adaptive, 1=hls
      const all = [];

      for (let i = 0; i < group.progressive.length; i++) {
        const p = group.progressive[i];
        const height = parseInt(p.resolution) || 0;
        const size = p.fileSize ? ` (${(p.fileSize / 1048576).toFixed(0)} MB)` : '';
        all.push({ height, label: `${p.resolution || '?'}${size} - con audio`, value: `prog:${i}`, priority: 3 });
      }

      if (group.adaptive) {
        try {
          const resp = await fetch(group.adaptive.url, { headers: { 'Referer': 'https://vimeo.com/' } });
          if (resp.ok) {
            const data = await resp.json();
            const videos = (data.video || []).sort((a, b) => (b.height || 0) - (a.height || 0));
            for (let vi = 0; vi < videos.length; vi++) {
              const v = videos[vi];
              const height = v.height || 0;
              const bw = v.bitrate ? ` (${(v.bitrate / 1000).toFixed(0)} kbps)` : '';
              all.push({ height, label: `${height}p${bw}`, value: `adaptv:${vi}`, priority: 2 });
              qualityMeta.get(gi).set(`adaptv:${vi}`, { videoIndex: vi });
            }
          }
        } catch (e) { console.log('Adaptive enrich failed:', e.message); }
      }

      if (group.hls) {
        try {
          const resp = await fetch(group.hls.url, { headers: { 'Referer': 'https://vimeo.com/' } });
          if (resp.ok) {
            const text = await resp.text();
            if (HLSParser.isMasterPlaylist(text)) {
              const { variants, audioTracks } = HLSParser.parseMasterPlaylist(text, group.hls.url);
              for (let vi = 0; vi < variants.length; vi++) {
                const v = variants[vi];
                const height = parseResHeight(v.resolution);
                const bw = v.bandwidth ? ` (${(v.bandwidth / 1000000).toFixed(1)} Mbps)` : '';
                all.push({ height, label: `${height}p${bw}`, value: `hlsv:${vi}`, priority: 1 });

                let audioUrl = null;
                if (audioTracks.length > 0) {
                  const at = audioTracks.find(a => v.audioGroup && a.groupId === v.audioGroup && a.isDefault)
                    || audioTracks.find(a => v.audioGroup && a.groupId === v.audioGroup)
                    || audioTracks[0];
                  audioUrl = at.url;
                }
                qualityMeta.get(gi).set(`hlsv:${vi}`, { variantUrl: v.url, audioUrl });
              }
            }
          }
        } catch (e) { console.log('HLS enrich failed:', e.message); }
      }

      const byHeight = new Map();
      const noHeight = [];
      for (const q of all) {
        if (!q.height) { noHeight.push(q); continue; }
        const existing = byHeight.get(q.height);
        if (!existing || q.priority > existing.priority) byHeight.set(q.height, q);
      }

      const sorted = [...byHeight.values()].sort((a, b) => b.height - a.height);
      sorted.push(...noHeight);

      if (sorted.length > 0) {
        select.innerHTML = '';
        for (const q of sorted) {
          const opt = document.createElement('option');
          opt.value = q.value;
          opt.textContent = q.label;
          select.appendChild(opt);
        }
      } else {
        const loadOpt = select.querySelector('option[value="_loading"]');
        if (loadOpt) {
          loadOpt.value = group.adaptive ? 'adaptive:0' : 'hls:0';
          loadOpt.textContent = 'Mejor calidad';
          loadOpt.disabled = false;
        }
      }
    }
  }

  /**
   * Build a video card with a <select> quality picker.
   * Progressive options shown immediately, streaming options loaded async.
   */
  function createVideoCard(group, index) {
    const item = document.createElement('div');
    item.className = 'stream-item';
    item.id = `stream-${index}`;

    const title = group.title || `Video #${index + 1}`;

    let optionsHtml = '';
    let defaultValue = '';
    for (let i = 0; i < group.progressive.length; i++) {
      const p = group.progressive[i];
      const sizeStr = p.fileSize ? ` (${(p.fileSize / 1048576).toFixed(0)} MB)` : '';
      const val = `prog:${i}`;
      optionsHtml += `<option value="${val}">${esc(p.resolution || '?')}${esc(sizeStr)} - con audio</option>`;
      if (!defaultValue) defaultValue = val;
    }
    if (group.hls || group.adaptive) {
      optionsHtml += '<option value="_loading" disabled>Cargando calidades...</option>';
      if (!defaultValue) defaultValue = '_loading';
    }

    const bestRes = group.progressive.length ? (group.progressive[0].resolution || '') : '';

    item.innerHTML = `
      <div class="stream-info">
        <span class="stream-title" title="${esc(title)}">${esc(title)}</span>
        <div class="stream-meta">
          ${bestRes ? `<span class="badge badge-resolution">${bestRes}</span>` : ''}
        </div>
      </div>
      <div class="stream-actions">
        <select class="quality-select" id="quality-${index}">
          ${optionsHtml}
        </select>
        <button class="btn btn-primary" data-act="dl" id="dlbtn-${index}">Descargar</button>
      </div>
      <div class="progress-container" id="progress-${index}">
        <div class="progress-bar-bg"><div class="progress-bar-fill" id="bar-${index}"></div></div>
        <div class="progress-text">
          <span id="plabel-${index}">Preparando...</span>
          <span id="ppct-${index}">0%</span>
        </div>
      </div>
      <div class="error-msg" id="error-${index}" style="display:none"></div>
    `;

    item.querySelector(`#dlbtn-${index}`).addEventListener('click', () => {
      const select = document.getElementById(`quality-${index}`);
      const val = select.value;
      if (val === '_loading') return;
      const [type, subIdx] = val.split(':');
      const i = parseInt(subIdx);

      let downloadType, url, variantUrl, audioUrl, videoIndex;
      if (type === 'prog') {
        downloadType = 'progressive';
        url = group.progressive[i].url;
      } else if (type === 'hls') {
        downloadType = 'hls';
        url = group.hls.url;
      } else if (type === 'hlsv') {
        const meta = qualityMeta.get(index)?.get(val);
        if (meta) { downloadType = 'hls'; url = group.hls.url; variantUrl = meta.variantUrl; audioUrl = meta.audioUrl; }
      } else if (type === 'adaptive') {
        downloadType = 'adaptive';
        url = group.adaptive.url;
      } else if (type === 'adaptv') {
        const meta = qualityMeta.get(index)?.get(val);
        if (meta) { downloadType = 'adaptive'; url = group.adaptive.url; videoIndex = meta.videoIndex; }
      }

      if (downloadType && url) {
        disableBtns(index);
        const p = prog(index);
        p.container.classList.add('active');
        p.error.style.display = 'none';
        setProgress(p, 1, 'Iniciando descarga...');

        chrome.runtime.sendMessage({
          type: 'START_DOWNLOAD',
          tabId: currentTabId,
          idx: index,
          downloadType,
          url,
          title,
          variantUrl: variantUrl || null,
          audioUrl: audioUrl || null,
          videoIndex: videoIndex != null ? videoIndex : null,
        });
      }
    });

    return item;
  }

  // ─── UI helpers ───

  function prog(idx) {
    return {
      bar: document.getElementById(`bar-${idx}`),
      label: document.getElementById(`plabel-${idx}`),
      pct: document.getElementById(`ppct-${idx}`),
      container: document.getElementById(`progress-${idx}`),
      error: document.getElementById(`error-${idx}`),
    };
  }

  function setProgress(p, val, txt) {
    if (p.bar) p.bar.style.width = val + '%';
    if (p.label) p.label.textContent = txt;
    if (p.pct) p.pct.textContent = val + '%';
  }

  function disableBtns(idx) {
    const item = document.getElementById(`stream-${idx}`);
    if (item) item.querySelectorAll('button, select').forEach(el => el.disabled = true);
  }

  function enableBtns(idx) {
    const item = document.getElementById(`stream-${idx}`);
    if (item) item.querySelectorAll('button, select').forEach(el => el.disabled = false);
  }

  function markDone(idx) {
    const btn = document.getElementById(`dlbtn-${idx}`);
    if (btn) { btn.textContent = 'Completado'; btn.style.background = '#00d4aa'; }
  }

  function showErr(idx, msg) {
    const el = document.getElementById(`error-${idx}`);
    if (el) { el.className = 'error-msg'; el.textContent = 'Error: ' + msg; el.style.display = 'block'; }
  }

  function showInfo(idx, msg) {
    const el = document.getElementById(`error-${idx}`);
    if (el) {
      el.className = 'info-msg';
      el.textContent = msg;
      el.style.display = 'block';
    }
  }

  // ─── Utils ───

  function esc(s) { const d = document.createElement('div'); d.textContent = s; return d.innerHTML; }

  init();
})();
