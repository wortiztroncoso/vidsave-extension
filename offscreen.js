/**
 * Offscreen Document — handles all video downloads.
 * Persists independently of the popup lifecycle.
 * Communicates progress via chrome.runtime messages + chrome.storage.session.
 */
(function () {
  'use strict';

  const MAX_CONCURRENT = 6;
  const MAX_RETRIES = 3;
  const RETRY_DELAY_MS = 1000;

  // Throttle storage writes per download id
  const storageTimers = new Map();
  // Track blob URLs pending download completion
  const pendingBlobs = new Map();

  function sendProgress(id, pct, label, error, info) {
    let status = 'downloading';
    if (error) status = 'error';
    else if (pct >= 100) status = 'complete';

    const state = { pct, label, error: error || null, info: info || null, status };

    chrome.runtime.sendMessage({ type: 'DL_PROGRESS', id, ...state }).catch(() => {});

    if (status === 'complete' || status === 'error') {
      clearTimeout(storageTimers.get(id));
      storageTimers.delete(id);
      if (chrome.storage?.session) chrome.storage.session.set({ [`dl_${id}`]: state }).catch(() => {});
    } else if (!storageTimers.has(id)) {
      storageTimers.set(id, setTimeout(() => {
        storageTimers.delete(id);
        if (chrome.storage?.session) chrome.storage.session.set({ [`dl_${id}`]: state }).catch(() => {});
      }, 400));
    }
  }

  // ─── Message listener ───

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'EXEC_DOWNLOAD') {
      runDownload(msg);
      sendResponse({ ok: true });
      return true;
    }
    if (msg.type === 'DOWNLOAD_DONE') {
      const pending = pendingBlobs.get(msg.downloadId);
      if (pending) {
        clearTimeout(pending.timer);
        URL.revokeObjectURL(pending.url);
        pendingBlobs.delete(msg.downloadId);
      }
      return false;
    }
    return false;
  });

  async function runDownload({ id, downloadType, url, title, variantUrl, audioUrl, videoIndex }) {
    console.log('[DL-Start]', { downloadType, url: url?.substring(0, 100), variantUrl: variantUrl?.substring(0, 100), audioUrl: audioUrl?.substring(0, 100), videoIndex });
    try {
      if (downloadType === 'progressive') {
        await downloadDirect(url, title, id);
      } else if (downloadType === 'hls') {
        await downloadHLS(url, title, id, variantUrl, audioUrl);
      } else if (downloadType === 'adaptive') {
        await downloadMasterJson(url, title, id, videoIndex);
      }
    } catch (err) {
      sendProgress(id, 0, '', err.message);
    }
  }

  // ═══════════════════════════════════════════════
  // ─── Download: Direct MP4 (progressive, muxed) ─
  // ═══════════════════════════════════════════════

  async function downloadDirect(url, title, id) {
    sendProgress(id, 2, 'Descargando MP4 (video + audio)...');
    const resp = await fetchRetry(url);

    const total = parseInt(resp.headers.get('content-length')) || 0;
    const reader = resp.body.getReader();
    const chunks = [];
    let received = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      if (total > 0) {
        const pct = Math.floor((received / total) * 90) + 5;
        sendProgress(id, pct, `Descargando... ${fmtMB(received)} / ${fmtMB(total)}`);
      } else {
        sendProgress(id, 50, `Descargando... ${fmtMB(received)}`);
      }
    }

    sendProgress(id, 95, 'Guardando...');
    const blob = new Blob(chunks, { type: 'video/mp4' });
    await saveBlob(blob, sanitize(title || 'vimeo-video') + '.mp4');
    sendProgress(id, 100, 'Descarga completada', null, 'Ruta: Progressive MP4 (' + fmtMB(received) + ')');
  }

  // ═══════════════════════════════════════════════════════════════
  // ─── Download: HLS (with separate audio track detection) ──────
  // ═══════════════════════════════════════════════════════════════

  async function downloadHLS(url, title, id, variantUrl, audioUrl) {
    sendProgress(id, 2, 'Obteniendo manifiesto HLS...');

    let videoSegments = [];
    let audioSegments = [];

    if (variantUrl) {
      sendProgress(id, 5, 'Descargando variante seleccionada...');
      const vResp = await fetchRetry(variantUrl);
      const vText = await vResp.text();
      videoSegments = HLSParser.parseMediaPlaylist(vText, variantUrl).segments;

      if (audioUrl) {
        sendProgress(id, 7, 'Obteniendo pista de audio...');
        const aResp = await fetchRetry(audioUrl);
        const aText = await aResp.text();
        audioSegments = HLSParser.parseMediaPlaylist(aText, audioUrl).segments;
      } else {
        // audioUrl not provided — try to find it from master playlist
        try {
          sendProgress(id, 6, 'Buscando pista de audio...');
          const masterResp = await fetchRetry(url);
          const masterText = await masterResp.text();
          if (HLSParser.isMasterPlaylist(masterText)) {
            const { audioTracks, variants } = HLSParser.parseMasterPlaylist(masterText, url);
            if (audioTracks.length > 0) {
              const matchedVariant = variants.find(v => v.url === variantUrl);
              const at = audioTracks.find(a => matchedVariant?.audioGroup && a.groupId === matchedVariant.audioGroup && a.isDefault)
                || audioTracks.find(a => matchedVariant?.audioGroup && a.groupId === matchedVariant.audioGroup)
                || audioTracks[0];
              console.log('[DL-HLS] Audio fallback found:', at.url?.substring(0, 100));
              sendProgress(id, 7, 'Obteniendo pista de audio...');
              const aResp2 = await fetchRetry(at.url);
              const aText2 = await aResp2.text();
              audioSegments = HLSParser.parseMediaPlaylist(aText2, at.url).segments;
            } else {
              console.log('[DL-HLS] No separate audio tracks in master playlist (audio muxed in TS)');
            }
          }
        } catch (e) {
          console.warn('[DL-HLS] Audio fallback failed:', e.message);
        }
      }
    } else {
      const resp = await fetchRetry(url);
      const text = await resp.text();

      if (HLSParser.isMasterPlaylist(text)) {
        const { variants, audioTracks } = HLSParser.parseMasterPlaylist(text, url);
        if (!variants.length) throw new Error('Sin variantes en master playlist');

        const bestVariant = variants[0];
        sendProgress(id, 5, `Video: ${bestVariant.resolution || 'max'}`);

        const vResp = await fetchRetry(bestVariant.url);
        const vText = await vResp.text();
        videoSegments = HLSParser.parseMediaPlaylist(vText, bestVariant.url).segments;

        if (audioTracks.length > 0) {
          let audioTrack = audioTracks.find(a =>
            bestVariant.audioGroup && a.groupId === bestVariant.audioGroup && a.isDefault
          ) || audioTracks.find(a =>
            bestVariant.audioGroup && a.groupId === bestVariant.audioGroup
          ) || audioTracks[0];

          sendProgress(id, 7, 'Obteniendo pista de audio...');
          const aResp = await fetchRetry(audioTrack.url);
          const aText = await aResp.text();
          audioSegments = HLSParser.parseMediaPlaylist(aText, audioTrack.url).segments;
        }
      } else {
        videoSegments = HLSParser.parseMediaPlaylist(text, url).segments;
      }
    }

    if (!videoSegments.length) throw new Error('Sin segmentos de video');

    const totalSegs = videoSegments.length + audioSegments.length;
    const hasAudio = audioSegments.length > 0;
    console.log('[DL-HLS]', videoSegments.length, 'video segs,', audioSegments.length, 'audio segs, hasInit:',
      videoSegments[0]?.isInit, audioSegments[0]?.isInit);
    sendProgress(id, 10, `${totalSegs} segmentos${hasAudio ? ' (video + audio)' : ''}...`);

    const vBufs = await poolDownload(videoSegments.map(s => s.url), (d, t, b) => {
      sendProgress(id, 10 + Math.floor(d / totalSegs * 78), `Video ${d}/${videoSegments.length} (${fmtMB(b)})`);
    });

    let aBufs = [];
    if (hasAudio) {
      aBufs = await poolDownload(audioSegments.map(s => s.url), (d, t, b) => {
        const base = 10 + Math.floor(videoSegments.length / totalSegs * 78);
        sendProgress(id, base + Math.floor(d / totalSegs * 78), `Audio ${d}/${audioSegments.length} (${fmtMB(b)})`);
      });
    }

    const fn = sanitize(title || 'vimeo');

    // Detect segment format from first downloaded buffer
    const firstSeg = vBufs[0] instanceof Uint8Array ? vBufs[0] : new Uint8Array(vBufs[0]);
    const format = detectFormat(firstSeg);
    console.log('[DL-HLS] Format:', format, 'videoSegs:', vBufs.length, 'audioSegs:', aBufs.length, 'hasAudio:', hasAudio);

    if (format === 'ts') {
      // MPEG-TS segments: audio is already muxed in each segment.
      // Concatenate and save as .ts (valid container, plays with audio).
      sendProgress(id, 92, 'Guardando archivo...');
      const blob = new Blob(
        vBufs.map(b => b instanceof Uint8Array ? b : new Uint8Array(b)),
        { type: 'video/mp2t' }
      );
      await saveBlob(blob, fn + '.ts');
      sendProgress(id, 100, 'Descarga completada (video + audio)', null, 'Ruta: HLS-TS, ' + vBufs.length + ' segs, audio muxeado');
    } else if (hasAudio) {
      // fMP4 with separate audio — merge tracks
      sendProgress(id, 90, 'Combinando video + audio...');
      const parts = FMP4Combiner.combine(
        vBufs.map(b => b instanceof Uint8Array ? b : new Uint8Array(b)),
        aBufs.map(b => b instanceof Uint8Array ? b : new Uint8Array(b))
      );
      const blob = new Blob(parts, { type: 'video/mp4' });
      await saveBlob(blob, fn + '.mp4');
      if (FMP4Combiner._lastMergeFailed) {
        // Merge failed — save audio separately as fallback
        try {
          const audioParts = aBufs.map(b => b instanceof Uint8Array ? b : new Uint8Array(b));
          const audioBlob = new Blob(audioParts, { type: 'audio/mp4' });
          await saveBlob(audioBlob, fn + '_audio.m4a');
        } catch (e) { console.warn('[DL-HLS] Audio fallback save failed:', e.message); }
        sendProgress(id, 100, 'Descarga completada', null, 'Ruta: HLS-fMP4. Merge falló — audio guardado como _audio.m4a');
      } else {
        sendProgress(id, 100, 'Descarga completada (video + audio)', null, 'Ruta: HLS-fMP4, merge OK, ' + vBufs.length + 'V + ' + aBufs.length + 'A');
      }
    } else {
      // fMP4 without separate audio (audio may be muxed in video stream)
      sendProgress(id, 90, 'Guardando...');
      const blob = assemble(vBufs);
      await saveBlob(blob, fn + '.mp4');
      sendProgress(id, 100, 'Descarga completada', null, 'Ruta: HLS-fMP4, sin audio separado (format: ' + format + ')');
    }
  }

  // ══════════════════════════════════════════════════════════════
  // ─── Download: master.json (separate video+audio tracks) ─────
  // ══════════════════════════════════════════════════════════════

  async function downloadMasterJson(url, title, id, videoIndex) {
    sendProgress(id, 2, 'Obteniendo master.json...');
    const resp = await fetchRetry(url);
    const data = await resp.json();
    const videos = (data.video || []).sort((a, b) => (b.height || 0) - (a.height || 0));
    if (!videos.length) throw new Error('Sin pistas de video');

    const best = videos[videoIndex != null ? videoIndex : 0];
    const baseUrl = url.substring(0, url.lastIndexOf('/') + 1);
    const masterBase = data.base_url ? new URL(data.base_url, baseUrl).href : baseUrl;
    const res = best.width && best.height ? `${best.width}x${best.height}` : 'best';
    sendProgress(id, 5, `Calidad: ${res}`);

    const vBase = new URL(best.base_url, masterBase).href;
    const vInits = best.init_segment ? [b64decode(best.init_segment)] : [];
    const vUrls = (best.segments || []).map(s => new URL(s.url, vBase).href);

    const audios = (data.audio || []).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
    let aInits = [], aUrls = [];
    if (audios.length) {
      const a = audios[0];
      const aBase = new URL(a.base_url, masterBase).href;
      if (a.init_segment) aInits.push(b64decode(a.init_segment));
      aUrls = (a.segments || []).map(s => new URL(s.url, aBase).href);
    }

    const total = vUrls.length + aUrls.length;
    console.log('[DL-Adaptive]', vUrls.length, 'video segs,', aUrls.length, 'audio segs,',
      'vInit:', vInits.length > 0 ? vInits[0].length + 'b' : 'none',
      'aInit:', aInits.length > 0 ? aInits[0].length + 'b' : 'none');
    sendProgress(id, 10, `${total} segmentos (V+A)...`);

    const vBufs = await poolDownload(vUrls, (d, t, b) => {
      sendProgress(id, 10 + Math.floor(d / total * 75), `Video ${d}/${vUrls.length} (${fmtMB(b)})`);
    });

    let aBufs = [];
    if (aUrls.length) {
      aBufs = await poolDownload(aUrls, (d, t, b) => {
        const base = 10 + Math.floor(vUrls.length / total * 75);
        sendProgress(id, base + Math.floor(d / total * 75), `Audio ${d}/${aUrls.length} (${fmtMB(b)})`);
      });
    }

    sendProgress(id, 90, 'Combinando video + audio...');
    const fn = sanitize(title || 'vimeo');

    if (aBufs.length) {
      let parts;
      if (vInits.length && aInits.length) {
        // FMP4Combiner.combine has internal fallback — never throws
        parts = FMP4Combiner.combine(
          [vInits[0], ...vBufs.map(b => new Uint8Array(b))],
          [aInits[0], ...aBufs.map(b => new Uint8Array(b))]
        );
      } else {
        // No init segments, concat raw buffers
        parts = [...vInits, ...vBufs.map(b => new Uint8Array(b)),
                 ...aInits, ...aBufs.map(b => new Uint8Array(b))];
      }

      const blob = new Blob(parts, { type: 'video/mp4' });
      await saveBlob(blob, fn + '.mp4');
      if (FMP4Combiner._lastMergeFailed) {
        // Merge failed — save audio as separate file so user gets audio
        try {
          const audioParts = [aInits[0], ...aBufs.map(b => new Uint8Array(b))];
          const audioBlob = new Blob(audioParts, { type: 'audio/mp4' });
          await saveBlob(audioBlob, fn + '_audio.m4a');
        } catch (e) { console.warn('[DL-Adaptive] Audio fallback save failed:', e.message); }
        sendProgress(id, 100, 'Descarga completada', null, 'Ruta: Adaptive. Merge falló — audio guardado como _audio.m4a');
      } else {
        sendProgress(id, 100, 'Descarga completada (video + audio)', null, 'Ruta: Adaptive, merge OK, ' + vBufs.length + 'V + ' + aBufs.length + 'A');
      }
    } else {
      await saveBlob(assemble([...vInits, ...vBufs]), fn + '.mp4');
      sendProgress(id, 100, 'Completado', null, 'Ruta: Adaptive, solo video (sin audio en master.json)');
    }
  }

  // ─── Worker Pool ───

  function poolDownload(urls, onProgress) {
    return new Promise((resolve, reject) => {
      const results = new Array(urls.length);
      let next = 0, completed = 0, bytes = 0, failed = false;
      function launch() {
        if (failed || next >= urls.length) { if (completed === urls.length) resolve(results); return; }
        const i = next++;
        dlSegment(urls[i])
          .then(buf => {
            if (failed) return;
            results[i] = buf; completed++; bytes += buf.byteLength;
            onProgress(completed, urls.length, bytes);
            launch();
          })
          .catch(err => { if (!failed) { failed = true; reject(err); } });
      }
      for (let i = 0; i < Math.min(MAX_CONCURRENT, urls.length); i++) launch();
    });
  }

  async function dlSegment(url) {
    let last;
    for (let a = 0; a <= MAX_RETRIES; a++) {
      try {
        const r = await fetch(url);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return await r.arrayBuffer();
      } catch (e) { last = e; if (a < MAX_RETRIES) await delay(RETRY_DELAY_MS * (a + 1)); }
    }
    throw last;
  }

  function assemble(buffers) {
    return new Blob(buffers.map(b => b instanceof Uint8Array ? b : new Uint8Array(b)), { type: 'video/mp4' });
  }

  // ─── Save ───

  async function saveBlob(blob, filename) {
    const u = URL.createObjectURL(blob);
    const resp = await chrome.runtime.sendMessage({ type: 'SAVE_BLOB', url: u, filename });
    if (resp?.error) {
      URL.revokeObjectURL(u);
      throw new Error(resp.error);
    }
    // Revoke after download completes (background sends DOWNLOAD_DONE)
    // Fallback: revoke after 5 minutes for very large files
    const timer = setTimeout(() => URL.revokeObjectURL(u), 300000);
    if (resp?.id) {
      pendingBlobs.set(resp.id, { url: u, timer });
    }
  }

  async function fetchRetry(url, retries = MAX_RETRIES) {
    let last;
    for (let a = 0; a <= retries; a++) {
      try {
        const r = await fetch(url, { headers: { 'Referer': 'https://vimeo.com/' } });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r;
      } catch (e) { last = e; if (a < retries) await delay(RETRY_DELAY_MS * (a + 1)); }
    }
    throw last;
  }

  // ─── Format Detection ───

  function detectFormat(buf) {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    // MPEG-TS: sync byte 0x47 at start (188-byte packets)
    if (u8.length >= 1 && u8[0] === 0x47) return 'ts';
    // TS with 4-byte timestamp prefix (192-byte packets, e.g. BDAV)
    if (u8.length >= 5 && u8[4] === 0x47) return 'ts';
    // fMP4: 4-byte size + 4-byte box type
    if (u8.length >= 8) {
      const type = String.fromCharCode(u8[4], u8[5], u8[6], u8[7]);
      if (['ftyp', 'styp', 'moof', 'moov', 'free', 'skip', 'mdat', 'sidx'].includes(type)) return 'fmp4';
    }
    return 'unknown';
  }

  // ─── Utils ───

  function b64decode(str) {
    const bin = atob(str);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }

  function delay(ms) { return new Promise(r => setTimeout(r, ms)); }
  function fmtMB(b) { return (b / 1048576).toFixed(1) + ' MB'; }
  function sanitize(s) { return s.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, '_').replace(/_+/g, '_').substring(0, 200); }
})();
