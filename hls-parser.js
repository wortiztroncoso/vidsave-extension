/**
 * HLS Manifest Parser
 * Parses master playlists (with separate audio track detection) and media playlists.
 * No external dependencies.
 */

const HLSParser = {
  isMasterPlaylist(content) {
    return content.includes('#EXT-X-STREAM-INF');
  },

  /**
   * Parse a master playlist.
   * Returns: {
   *   variants: [{ bandwidth, resolution, codecs, audioGroup, url }],
   *   audioTracks: [{ groupId, name, url, isDefault }]
   * }
   */
  parseMasterPlaylist(content, baseUrl) {
    const lines = content.split('\n').map(l => l.trim()).filter(Boolean);
    const variants = [];
    const audioTracks = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // Parse audio renditions: #EXT-X-MEDIA:TYPE=AUDIO,...
      if (line.startsWith('#EXT-X-MEDIA:')) {
        const attrs = this._parseAttributes(line.substring('#EXT-X-MEDIA:'.length));
        if (attrs.TYPE === 'AUDIO' && attrs.URI) {
          audioTracks.push({
            groupId: attrs['GROUP-ID'] || '',
            name: attrs.NAME || '',
            url: this._resolveUrl(attrs.URI, baseUrl),
            isDefault: attrs.DEFAULT === 'YES',
          });
        }
        continue;
      }

      // Parse video variants: #EXT-X-STREAM-INF:...
      if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
      const attrs = this._parseAttributes(line.substring('#EXT-X-STREAM-INF:'.length));
      const urlLine = lines[i + 1];
      if (!urlLine || urlLine.startsWith('#')) continue;

      variants.push({
        bandwidth: parseInt(attrs.BANDWIDTH) || 0,
        resolution: attrs.RESOLUTION || null,
        codecs: attrs.CODECS || null,
        audioGroup: attrs.AUDIO || null,
        url: this._resolveUrl(urlLine, baseUrl),
      });
    }

    variants.sort((a, b) => b.bandwidth - a.bandwidth);
    return { variants, audioTracks };
  },

  /**
   * Parse a media playlist.
   * Returns: { targetDuration, segments: [{ url, duration, isInit }] }
   */
  parseMediaPlaylist(content, baseUrl) {
    const lines = content.split('\n').map(l => l.trim()).filter(Boolean);
    const segments = [];
    let targetDuration = 0;
    let currentDuration = 0;
    let initSegment = null;

    for (const line of lines) {
      if (line.startsWith('#EXT-X-TARGETDURATION:')) {
        targetDuration = parseFloat(line.split(':')[1]);
        continue;
      }
      if (line.startsWith('#EXTINF:')) {
        currentDuration = parseFloat(line.split(':')[1].split(',')[0]);
        continue;
      }
      if (line.startsWith('#EXT-X-MAP:')) {
        const attrs = this._parseAttributes(line.substring('#EXT-X-MAP:'.length));
        if (attrs.URI) {
          initSegment = {
            url: this._resolveUrl(attrs.URI, baseUrl),
            duration: 0,
            isInit: true,
          };
        }
        continue;
      }
      if (line.startsWith('#')) continue;

      segments.push({
        url: this._resolveUrl(line, baseUrl),
        duration: currentDuration,
        isInit: false,
      });
      currentDuration = 0;
    }

    if (initSegment) segments.unshift(initSegment);
    return { targetDuration, segments };
  },

  _parseAttributes(str) {
    const attrs = {};
    const regex = /([A-Z0-9\-]+)=(?:"([^"]*)"|([^,]*))/g;
    let match;
    while ((match = regex.exec(str)) !== null) {
      attrs[match[1]] = match[2] !== undefined ? match[2] : match[3];
    }
    return attrs;
  },

  _resolveUrl(url, baseUrl) {
    if (url.startsWith('http://') || url.startsWith('https://')) return url;
    try { return new URL(url, baseUrl).href; } catch {}
    return baseUrl.substring(0, baseUrl.lastIndexOf('/') + 1) + url;
  },
};
