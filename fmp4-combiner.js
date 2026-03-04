/**
 * fMP4 Combiner — merges separate video and audio fMP4 streams into one file.
 *
 * Input:  videoChunks = [initSegment, mediaSeg1, mediaSeg2, ...]
 *         audioChunks = [initSegment, mediaSeg1, mediaSeg2, ...]
 * Output: array of Uint8Array parts (caller wraps in Blob)
 *
 * Works by:
 *  1. Parsing both init segments to extract moov/trak boxes
 *  2. Building a combined moov with both video and audio tracks
 *  3. Remapping audio track_ID if it conflicts with video
 *  4. Renumbering audio moof sequence numbers to continue after video
 *  5. Returning combined init + video segments + audio segments
 *
 * If the proper merge fails, falls back to raw concatenation
 * (technically invalid but produces ONE file that VLC can play).
 */
const FMP4Combiner = {

  _lastMergeFailed: false,

  combine(videoChunks, audioChunks) {
    this._lastMergeFailed = false;
    try {
      const result = this._merge(videoChunks, audioChunks);
      console.log('[FMP4Combiner] merge OK —', videoChunks.length, 'video +', audioChunks.length, 'audio chunks →', result.length, 'parts');
      return result;
    } catch (e) {
      this._lastMergeFailed = true;
      console.warn('[FMP4Combiner] merge FAILED:', e.message);
      // Diagnostic info for debugging
      try {
        const v0 = toU8(videoChunks[0]);
        const a0 = toU8(audioChunks[0]);
        const vType = v0.length >= 8 ? String.fromCharCode(v0[4], v0[5], v0[6], v0[7]) : '?';
        const aType = a0.length >= 8 ? String.fromCharCode(a0[4], a0[5], a0[6], a0[7]) : '?';
        console.warn('[FMP4Combiner] vInit:', v0.length, 'bytes, first box:', vType,
                     '| aInit:', a0.length, 'bytes, first box:', aType);
      } catch {}
      // Fallback: concatenate all chunks sequentially.
      // Two moov boxes is technically invalid — audio may be missing in strict players.
      console.warn('[FMP4Combiner] Using raw concat fallback — audio may be missing');
      const parts = [];
      for (const c of videoChunks) parts.push(toU8(c));
      for (const c of audioChunks) parts.push(toU8(c));
      return parts;
    }
  },

  _merge(videoChunks, audioChunks) {
    const videoInit = toU8(videoChunks[0]);
    const audioInit = toU8(audioChunks[0]);

    const vBoxes = parseBoxes(videoInit);
    const aBoxes = parseBoxes(audioInit);

    console.log('[FMP4Combiner] video init boxes:', vBoxes.map(b => b.type + '(' + b.data.length + ')').join(', '));
    console.log('[FMP4Combiner] audio init boxes:', aBoxes.map(b => b.type + '(' + b.data.length + ')').join(', '));

    const ftyp = find(vBoxes, 'ftyp') || find(aBoxes, 'ftyp');
    const vMoov = find(vBoxes, 'moov');
    const aMoov = find(aBoxes, 'moov');
    if (!vMoov || !aMoov) throw new Error('Missing moov in init segments (v:' + !!vMoov + ' a:' + !!aMoov + ')');

    const vMoovKids = parseBoxes(vMoov.data.subarray(8));
    const aMoovKids = parseBoxes(aMoov.data.subarray(8));

    console.log('[FMP4Combiner] video moov children:', vMoovKids.map(b => b.type).join(', '));
    console.log('[FMP4Combiner] audio moov children:', aMoovKids.map(b => b.type).join(', '));

    // mvhd can come from either moov
    const mvhd  = find(vMoovKids, 'mvhd') || find(aMoovKids, 'mvhd');
    const vTrak = find(vMoovKids, 'trak');
    const vMvex = find(vMoovKids, 'mvex');
    const aTrak = find(aMoovKids, 'trak');
    const aMvex = find(aMoovKids, 'mvex');
    if (!mvhd || !vTrak || !aTrak) throw new Error('Missing mvhd/trak (mvhd:' + !!mvhd + ' vTrak:' + !!vTrak + ' aTrak:' + !!aTrak + ')');

    // Resolve track IDs
    const vId = getTrackId(vTrak.data);
    let aId = getTrackId(aTrak.data);
    let aTrakData = aTrak.data;
    let needsRemap = false;

    if (aId === vId) {
      aId = vId + 1;
      needsRemap = true;
      aTrakData = cloneAndSetTrackId(aTrak.data, aId);
    }
    console.log('[FMP4Combiner] trackIDs — video:', vId, 'audio:', aId, 'remap:', needsRemap);

    // Update mvhd.next_track_ID
    const mvhdData = new Uint8Array(mvhd.data);
    setNextTrackId(mvhdData, Math.max(vId, aId) + 1);

    // Build combined mvex
    const mvexParts = [];
    if (vMvex) {
      for (const b of parseBoxes(vMvex.data.subarray(8))) mvexParts.push(b.data);
    }
    if (aMvex) {
      const vHasMehd = mvexParts.some(p => p.length >= 8 &&
        String.fromCharCode(p[4], p[5], p[6], p[7]) === 'mehd');
      for (const b of parseBoxes(aMvex.data.subarray(8))) {
        if (b.type === 'mehd' && vHasMehd) continue; // skip duplicate mehd
        if (b.type === 'trex') {
          const d = new Uint8Array(b.data); // clone for safe mutation
          if (needsRemap) {
            new DataView(d.buffer, d.byteOffset).setUint32(12, aId);
          }
          // Fix default_sample_flags: clear sample_is_non_sync_sample for audio
          // trex layout: [4 size][4 'trex'][4 ver+flags][4 track_ID]
          //   [4 default_sample_description_index][4 default_sample_duration]
          //   [4 default_sample_size][4 default_sample_flags]
          if (d.length >= 32) {
            const dsf = readU32(d, 28);
            if (dsf & 0x00010000) {
              const fixed = dsf & ~0x00010000;
              console.log('[FMP4Combiner] Audio trex default_sample_flags: 0x' +
                dsf.toString(16).padStart(8, '0') + ' → 0x' +
                fixed.toString(16).padStart(8, '0') + ' (cleared sample_is_non_sync_sample)');
              writeU32(d, 28, fixed);
            }
          }
          mvexParts.push(d);
        } else {
          mvexParts.push(b.data);
        }
      }
    }

    // Diagnostic: log all trex boxes in combined mvex
    for (const p of mvexParts) {
      if (p.length >= 32 && String.fromCharCode(p[4], p[5], p[6], p[7]) === 'trex') {
        const tid = readU32(p, 12);
        const descIdx = readU32(p, 16);
        const dur = readU32(p, 20);
        const sz = readU32(p, 24);
        const dsf = readU32(p, 28);
        const isNonSync = !!(dsf & 0x00010000);
        console.log('[FMP4Combiner] trex trackId=' + tid +
          ' desc_idx=' + descIdx + ' dur=' + dur + ' size=' + sz +
          ' sample_flags=0x' + dsf.toString(16).padStart(8, '0') +
          (isNonSync ? ' ⚠ NON-SYNC' : ' ✓ sync'));
      }
    }

    // Build combined moov preserving extra children (udta, meta, etc.)
    const moovChildren = [mvhdData, vTrak.data, aTrakData];
    for (const b of vMoovKids) {
      if (b.type !== 'mvhd' && b.type !== 'trak' && b.type !== 'mvex') {
        moovChildren.push(b.data);
      }
    }
    if (mvexParts.length) moovChildren.push(box('mvex', ...mvexParts));
    const combinedMoov = box('moov', ...moovChildren);

    const combinedInit = ftyp ? concat([ftyp.data, combinedMoov]) : combinedMoov;

    // Validate combined init
    const valBoxes = parseBoxes(combinedInit);
    const valMoov = find(valBoxes, 'moov');
    if (valMoov) {
      const valKids = parseBoxes(valMoov.data.subarray(8));
      const trakCount = valKids.filter(b => b.type === 'trak').length;
      console.log('[FMP4Combiner] Combined init OK: ftyp=' + !!find(valBoxes, 'ftyp') +
        ', moov=' + valMoov.data.length + 'b, traks=' + trakCount +
        ', children=' + valKids.map(b => b.type).join(','));
    }

    // Collect all parts — combine video+audio into single moof+mdat per fragment
    // VLC bug #22355: separate moofs per track cause audio to be dropped with
    // default-base-is-moof. Combined moofs ensure both trafs share one mdat.
    const parts = [combinedInit];
    const vCount = videoChunks.length - 1;
    const aCount = audioChunks.length - 1;
    const maxCount = Math.max(vCount, aCount);
    let seqNum = 1;

    let fragmentsCombined = 0;

    for (let i = 0; i < maxCount; i++) {
      const hasVideo = i < vCount;
      const hasAudio = i < aCount;

      if (hasVideo && hasAudio) {
        // Both tracks present — combine into single moof+mdat
        let vSeg = stripSidx(toU8(videoChunks[i + 1]));
        let aSeg = stripSidx(toU8(audioChunks[i + 1]));
        if (needsRemap) aSeg = remapMoofTrackId(aSeg, vId, aId);

        const vFragBoxes = parseBoxes(vSeg);
        const aFragBoxes = parseBoxes(aSeg);
        const vMoofBox = find(vFragBoxes, 'moof');
        const aMoofBox = find(aFragBoxes, 'moof');
        const vMdatBox = find(vFragBoxes, 'mdat');
        const aMdatBox = find(aFragBoxes, 'mdat');

        if (!vMoofBox || !aMoofBox || !vMdatBox || !aMdatBox) {
          // Fallback: push individually if parsing fails
          if (vMoofBox && vMdatBox) {
            let seg = concat([vMoofBox.data, vMdatBox.data]);
            seg = remapMoofSeqNum(seg, seqNum++);
            parts.push(fixFragment(seg, false));
          }
          if (aMoofBox && aMdatBox) {
            let seg = concat([aMoofBox.data, aMdatBox.data]);
            seg = remapMoofSeqNum(seg, seqNum++);
            parts.push(fixFragment(seg, true));
          }
          fragmentsCombined++;
          continue;
        }

        // Extract mfhd from video moof, rebuild trafs from both
        const vMoofKids = parseBoxes(vMoofBox.data.subarray(8));
        const aMoofKids = parseBoxes(aMoofBox.data.subarray(8));

        const mfhd = find(vMoofKids, 'mfhd');
        const mfhdData = mfhd ? new Uint8Array(mfhd.data) : null;
        if (mfhdData && mfhdData.length >= 16) {
          writeU32(mfhdData, 12, seqNum++);
        }

        // Rebuild video trafs (fix tfhd flags)
        const vTrafs = vMoofKids.filter(b => b.type === 'traf').map(b => rebuildTraf(b.data));
        // Rebuild audio trafs + clear non-sync flags
        const aTrafs = aMoofKids.filter(b => b.type === 'traf').map(b => {
          const traf = rebuildTraf(b.data);
          clearNonSyncInTraf(traf, 8, traf.length);
          return traf;
        });

        // Build combined moof: mfhd + video traf(s) + audio traf(s)
        const combinedMoof = box('moof', ...([mfhdData, ...vTrafs, ...aTrafs].filter(Boolean)));

        // Extract mdat payloads and build combined mdat
        const vPayload = extractMdatPayload(vMdatBox.data);
        const aPayload = extractMdatPayload(aMdatBox.data);
        const combinedMdat = box('mdat', vPayload, aPayload);

        // Patch differentiated data_offsets:
        // Video trun.data_offset = combinedMoof.length + 8 (mdat header)
        // Audio trun.data_offset = combinedMoof.length + 8 + videoPayload.length
        const videoDataOffset = combinedMoof.length + 8;
        const audioDataOffset = combinedMoof.length + 8 + vPayload.length;
        // Pass vId/aId so traf identification is by track_ID, not position
        patchTrafTrunInCombinedMoof(combinedMoof, videoDataOffset, audioDataOffset, vId, aId);

        const fragment = concat([combinedMoof, combinedMdat]);
        if (i === 0) logFragmentDiag('Combined', fragment);
        parts.push(fragment);
        fragmentsCombined++;
      } else if (hasVideo) {
        // Only video — push as individual fixed fragment
        let seg = stripSidx(toU8(videoChunks[i + 1]));
        seg = remapMoofSeqNum(seg, seqNum++);
        seg = fixFragment(seg, false);
        if (i === 0) logFragmentDiag('Video', seg);
        parts.push(seg);
        fragmentsCombined++;
      } else if (hasAudio) {
        // Only audio — push as individual fixed fragment
        let seg = stripSidx(toU8(audioChunks[i + 1]));
        if (needsRemap) seg = remapMoofTrackId(seg, vId, aId);
        seg = remapMoofSeqNum(seg, seqNum++);
        seg = fixFragment(seg, true);
        if (i === 0) logFragmentDiag('Audio', seg);
        parts.push(seg);
        fragmentsCombined++;
      }
    }

    let totalSize = 0;
    for (const p of parts) totalSize += p.byteLength;
    console.log('[FMP4Combiner]', fragmentsCombined, 'fragments combined (combined moofs + default-base-is-moof),',
      'output:', (totalSize / 1048576).toFixed(1), 'MB');

    return parts;
  },
};

// ─── MP4 box parsing ───

function parseBoxes(buf) {
  const boxes = [];
  let off = 0;
  while (off + 8 <= buf.length) {
    let size = readU32(buf, off);
    const type = String.fromCharCode(buf[off+4], buf[off+5], buf[off+6], buf[off+7]);
    if (size === 0) size = buf.length - off;
    if (size < 8 || off + size > buf.length) break;
    boxes.push({ type, data: buf.subarray(off, off + size) });
    off += size;
  }
  return boxes;
}

function find(boxes, type) { return boxes.find(b => b.type === type); }

// ─── Box construction ───

function box(type, ...children) {
  const parts = children.filter(Boolean);
  let total = 8;
  for (const c of parts) total += c.byteLength;
  const out = new Uint8Array(total);
  writeU32(out, 0, total);
  out[4] = type.charCodeAt(0); out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2); out[7] = type.charCodeAt(3);
  let off = 8;
  for (const c of parts) { out.set(c, off); off += c.byteLength; }
  return out;
}

// ─── Track ID helpers ───

function getTrackId(trakData) {
  for (const b of parseBoxes(trakData.subarray(8))) {
    if (b.type === 'tkhd') {
      const v = b.data[8]; // version
      const off = v === 0 ? 20 : 28;
      if (off + 4 > b.data.length) return 1;
      return readU32(b.data, off);
    }
  }
  return 1;
}

function cloneAndSetTrackId(trakData, newId) {
  const out = new Uint8Array(trakData);
  setTrackIdRecursive(out, 8, newId);
  return out;
}

function setTrackIdRecursive(buf, start, newId) {
  let off = start;
  while (off + 8 <= buf.length) {
    let size = readU32(buf, off);
    const type = String.fromCharCode(buf[off+4], buf[off+5], buf[off+6], buf[off+7]);
    if (size === 0) size = buf.length - off;
    if (size < 8) break;

    if (type === 'tkhd') {
      const v = buf[off + 8];
      const idOff = v === 0 ? off + 20 : off + 28;
      writeU32(buf, idOff, newId);
    } else if (['mdia', 'minf', 'stbl', 'trak'].includes(type)) {
      setTrackIdRecursive(buf, off + 8, newId);
    }

    off += size;
  }
}

function setNextTrackId(mvhdData, nextId) {
  const v = mvhdData[8];
  const off = v === 0 ? 104 : 116;
  if (off + 4 <= mvhdData.length) writeU32(mvhdData, off, nextId);
}

// ─── Remap moof track_ID ───

function remapMoofTrackId(buf, oldId, newId) {
  const out = new Uint8Array(buf);
  let off = 0;
  while (off + 8 <= out.length) {
    let size = readU32(out, off);
    const type = String.fromCharCode(out[off+4], out[off+5], out[off+6], out[off+7]);
    if (size === 0) size = out.length - off;
    if (size < 8) break;
    if (type === 'moof') remapTraf(out, off + 8, off + size, oldId, newId);
    off += size;
  }
  return out;
}

function remapTraf(buf, start, end, oldId, newId) {
  let off = start;
  while (off + 8 <= end) {
    let size = readU32(buf, off);
    const type = String.fromCharCode(buf[off+4], buf[off+5], buf[off+6], buf[off+7]);
    if (size === 0) size = end - off;
    if (size < 8) break;

    if (type === 'traf') {
      let inner = off + 8;
      const trafEnd = off + size;
      while (inner + 8 <= trafEnd) {
        let isize = readU32(buf, inner);
        const itype = String.fromCharCode(buf[inner+4], buf[inner+5], buf[inner+6], buf[inner+7]);
        if (isize === 0) isize = trafEnd - inner;
        if (isize < 8) break;
        if (itype === 'tfhd') {
          if (readU32(buf, inner + 12) === oldId) {
            writeU32(buf, inner + 12, newId);
          }
        }
        inner += isize;
      }
    }

    off += size;
  }
}

// ─── Remap moof sequence number ───

function remapMoofSeqNum(buf, seqNum) {
  const out = new Uint8Array(buf);
  let off = 0;
  while (off + 8 <= out.length) {
    let size = readU32(out, off);
    const type = String.fromCharCode(out[off+4], out[off+5], out[off+6], out[off+7]);
    if (size === 0) size = out.length - off;
    if (size < 8) break;
    if (type === 'moof') {
      // Find mfhd inside moof
      let inner = off + 8;
      const moofEnd = off + size;
      while (inner + 8 <= moofEnd) {
        let isize = readU32(out, inner);
        const itype = String.fromCharCode(out[inner+4], out[inner+5], out[inner+6], out[inner+7]);
        if (isize === 0) isize = moofEnd - inner;
        if (isize < 8) break;
        if (itype === 'mfhd' && inner + 16 <= out.length) {
          // mfhd: 8 header + 4 version/flags + 4 sequence_number
          writeU32(out, inner + 12, seqNum);
        }
        inner += isize;
      }
    }
    off += size;
  }
  return out;
}

// ─── Fix fragment: rebuild moof with correct tfhd flags + trun data_offset ───
//
// Each fragment is [moof][mdat]. This function:
// 1. Rebuilds tfhd: sets default-base-is-moof (0x020000), removes
//    base-data-offset-present (0x000001) and its 8-byte field if present
// 2. Recalculates trun.data_offset = new_moof_size + mdat_header_size
//    so it correctly points from moof start to sample data in mdat
//
// This matches how ffmpeg (-movflags separate_moof+default_base_moof)
// and mp4-muxer compute fragment offsets.

function fixFragment(segBuf, isAudio) {
  const boxes = parseBoxes(segBuf);
  const moofBox = find(boxes, 'moof');
  const mdatBox = find(boxes, 'mdat');
  if (!moofBox || !mdatBox) return segBuf;

  // Rebuild moof with fixed tfhd (remove base_data_offset, set default-base-is-moof)
  const newMoof = rebuildMoof(moofBox.data);

  // mdat header: 8 bytes normally, 16 if extended size (size field == 1)
  const mdatHeaderSize = readU32(mdatBox.data, 0) === 1 ? 16 : 8;

  // trun.data_offset = offset from moof start to first sample byte in mdat
  const targetOffset = newMoof.length + mdatHeaderSize;
  patchTrunDataOffset(newMoof, targetOffset);

  // For audio: ensure default_sample_flags and first_sample_flags don't mark
  // samples as non-sync. Audio samples (AAC) are always sync/keyframes.
  if (isAudio) {
    clearNonSyncInMoof(newMoof);
  }

  return concat([newMoof, mdatBox.data]);
}

function rebuildMoof(moofData) {
  const children = parseBoxes(moofData.subarray(8));
  const newChildren = [];
  for (const child of children) {
    newChildren.push(child.type === 'traf' ? rebuildTraf(child.data) : child.data);
  }
  return box('moof', ...newChildren);
}

function rebuildTraf(trafData) {
  const children = parseBoxes(trafData.subarray(8));
  const newChildren = [];
  for (const child of children) {
    newChildren.push(child.type === 'tfhd' ? rebuildTfhd(child.data) : child.data);
  }
  return box('traf', ...newChildren);
}

function rebuildTfhd(tfhdData) {
  // tfhd layout: [4 size][4 'tfhd'][1 version][3 flags][4 track_ID][optional...]
  const flags = (tfhdData[9] << 16) | (tfhdData[10] << 8) | tfhdData[11];
  const hasBaseDataOffset = !!(flags & 0x000001);
  const hasDefaultBaseIsMoof = !!(flags & 0x020000);

  // Already correct — no rebuild needed
  if (hasDefaultBaseIsMoof && !hasBaseDataOffset) return tfhdData;

  // New flags: +default-base-is-moof, -base-data-offset-present
  const newFlags = (flags | 0x020000) & ~0x000001;

  // Optional fields start after track_ID (offset 16). Skip 8-byte
  // base_data_offset field if it was present — this is why we rebuild
  // rather than just flipping flag bits (removing the field changes box size)
  const optStart = hasBaseDataOffset ? 24 : 16;
  const remaining = tfhdData.length > optStart ? tfhdData.subarray(optStart) : new Uint8Array(0);

  if (hasBaseDataOffset) {
    console.log('[FMP4Combiner] Removed base-data-offset-present from tfhd (was 0x' + flags.toString(16) + ')');
  }

  const newSize = 16 + remaining.length;
  const out = new Uint8Array(newSize);
  writeU32(out, 0, newSize);
  out[4] = 0x74; out[5] = 0x66; out[6] = 0x68; out[7] = 0x64; // 'tfhd'
  out[8] = tfhdData[8]; // version
  out[9] = (newFlags >> 16) & 0xff;
  out[10] = (newFlags >> 8) & 0xff;
  out[11] = newFlags & 0xff;
  out[12] = tfhdData[12]; out[13] = tfhdData[13]; // track_ID (preserved,
  out[14] = tfhdData[14]; out[15] = tfhdData[15]; //  including any remap)
  if (remaining.length) out.set(remaining, 16);
  return out;
}

// Set trun.data_offset in-place in an already-built moof buffer.
// trun layout: [4 size][4 'trun'][1 ver][3 flags][4 sample_count]
//              (if data-offset-present 0x01): [4 data_offset] ...
function patchTrunDataOffset(moofBuf, targetOffset) {
  let off = 8; // skip moof header
  while (off + 8 <= moofBuf.length) {
    let size = readU32(moofBuf, off);
    const type = String.fromCharCode(moofBuf[off+4], moofBuf[off+5], moofBuf[off+6], moofBuf[off+7]);
    if (size === 0) size = moofBuf.length - off;
    if (size < 8) break;
    if (type === 'traf') {
      let inner = off + 8;
      const trafEnd = off + size;
      while (inner + 8 <= trafEnd) {
        let isize = readU32(moofBuf, inner);
        const itype = String.fromCharCode(moofBuf[inner+4], moofBuf[inner+5], moofBuf[inner+6], moofBuf[inner+7]);
        if (isize === 0) isize = trafEnd - inner;
        if (isize < 8) break;
        if (itype === 'trun' && inner + 20 <= moofBuf.length) {
          const trunFlags = (moofBuf[inner + 9] << 16) | (moofBuf[inner + 10] << 8) | moofBuf[inner + 11];
          if (trunFlags & 0x000001) { // data-offset-present
            writeU32(moofBuf, inner + 16, targetOffset);
          }
        }
        inner += isize;
      }
    }
    off += size;
  }
}

// Patch trun.data_offset per traf in a combined moof, identified by track_ID.
// With default-base-is-moof, offsets are relative to moof start:
//   video data_offset = moof_size + 8 (mdat header)
//   audio data_offset = moof_size + 8 + video_payload_size
// FIX: use track_ID from tfhd to identify video vs audio traf instead of
// positional index — order of trafs is not guaranteed by the spec.
function patchTrafTrunInCombinedMoof(moofBuf, videoOffset, audioOffset, vId, aId) {
  let off = 8; // skip moof header
  while (off + 8 <= moofBuf.length) {
    let size = readU32(moofBuf, off);
    const type = String.fromCharCode(moofBuf[off+4], moofBuf[off+5], moofBuf[off+6], moofBuf[off+7]);
    if (size === 0) size = moofBuf.length - off;
    if (size < 8) break;
    if (type === 'traf') {
      // Identify traf by reading tfhd.track_ID
      const trafKids = parseBoxes(moofBuf.subarray(off + 8, off + size));
      const tfhd = trafKids.find(b => b.type === 'tfhd');
      const trackId = tfhd && tfhd.data.length >= 16 ? readU32(tfhd.data, 12) : 0;
      // If vId/aId not provided fall back to: first encountered = video
      const isVideo = (vId !== undefined) ? (trackId === vId) : (trackId !== aId);
      const targetOffset = isVideo ? videoOffset : audioOffset;

      let inner = off + 8;
      const trafEnd = off + size;
      while (inner + 8 <= trafEnd) {
        let isize = readU32(moofBuf, inner);
        const itype = String.fromCharCode(moofBuf[inner+4], moofBuf[inner+5], moofBuf[inner+6], moofBuf[inner+7]);
        if (isize === 0) isize = trafEnd - inner;
        if (isize < 8) break;
        if (itype === 'trun' && inner + 20 <= moofBuf.length) {
          const trunFlags = (moofBuf[inner + 9] << 16) | (moofBuf[inner + 10] << 8) | moofBuf[inner + 11];
          if (trunFlags & 0x000001) { // data-offset-present
            writeU32(moofBuf, inner + 16, targetOffset);
          }
        }
        inner += isize;
      }
    }
    off += size;
  }
}

// ─── Clear sample_is_non_sync_sample in audio moof ───
//
// Walks moof → traf and fixes:
// 1. tfhd default_sample_flags (if default-sample-flags-present 0x000020)
// 2. trun first_sample_flags (if first-sample-flags-present 0x000004)
// Audio frames (AAC/Opus) are always sync — marking them non-sync causes
// strict players (VLC, Android MediaCodec) to drop/mute all audio.

function clearNonSyncInMoof(moofBuf) {
  let off = 8; // skip moof header
  while (off + 8 <= moofBuf.length) {
    let size = readU32(moofBuf, off);
    const type = String.fromCharCode(moofBuf[off+4], moofBuf[off+5], moofBuf[off+6], moofBuf[off+7]);
    if (size === 0) size = moofBuf.length - off;
    if (size < 8) break;
    if (type === 'traf') {
      clearNonSyncInTraf(moofBuf, off + 8, off + size);
    }
    off += size;
  }
}

function clearNonSyncInTraf(buf, start, end) {
  let off = start;
  while (off + 8 <= end) {
    let size = readU32(buf, off);
    const type = String.fromCharCode(buf[off+4], buf[off+5], buf[off+6], buf[off+7]);
    if (size === 0) size = end - off;
    if (size < 8) break;

    if (type === 'tfhd') {
      const flags = (buf[off+9] << 16) | (buf[off+10] << 8) | buf[off+11];
      if (flags & 0x000020) { // default-sample-flags-present
        // Walk optional fields to find default_sample_flags offset
        let fOff = off + 16; // after [size][type][ver+flags][track_ID]
        if (flags & 0x000001) fOff += 8; // base_data_offset (unlikely after rebuild)
        if (flags & 0x000002) fOff += 4; // sample_description_index
        if (flags & 0x000008) fOff += 4; // default_sample_duration
        if (flags & 0x000010) fOff += 4; // default_sample_size
        if (fOff + 4 <= off + size) {
          const dsf = readU32(buf, fOff);
          if (dsf & 0x00010000) {
            console.log('[FMP4Combiner] Audio tfhd default_sample_flags: 0x' +
              dsf.toString(16).padStart(8, '0') + ' → cleared non-sync');
            writeU32(buf, fOff, dsf & ~0x00010000);
          }
        }
      }
    }

    if (type === 'trun') {
      const trunFlags = (buf[off+9] << 16) | (buf[off+10] << 8) | buf[off+11];
      if (trunFlags & 0x000004) { // first-sample-flags-present
        // first_sample_flags is after [size][type][ver+flags][sample_count] = offset 16,
        // PLUS 4 bytes for data_offset if data-offset-present (0x01) is set.
        // spec: data_offset comes before first_sample_flags in the optional fields.
        let fOff = off + 16; // after sample_count
        if (trunFlags & 0x000001) fOff += 4; // skip data_offset if present
        if (fOff + 4 <= off + size) {
          const fsf = readU32(buf, fOff);
          if (fsf & 0x00010000) {
            console.log('[FMP4Combiner] Audio trun first_sample_flags: 0x' +
              fsf.toString(16).padStart(8, '0') + ' → cleared non-sync');
            writeU32(buf, fOff, fsf & ~0x00010000);
          }
        }
      }
    }

    off += size;
  }
}

// ─── Diagnostic: log structure of first fragment ───

function logFragmentDiag(label, segBuf) {
  const boxes = parseBoxes(segBuf);
  const parts = boxes.map(b => b.type + '(' + b.data.length + ')');
  console.log('[FMP4Combiner] ' + label + ' frag[0]: ' + parts.join(' + '));

  const moofBox = find(boxes, 'moof');
  if (!moofBox) return;
  const moofKids = parseBoxes(moofBox.data.subarray(8));
  for (const kid of moofKids) {
    if (kid.type === 'traf') {
      const trafKids = parseBoxes(kid.data.subarray(8));
      for (const tk of trafKids) {
        if (tk.type === 'tfhd' && tk.data.length >= 16) {
          const flags = (tk.data[9] << 16) | (tk.data[10] << 8) | tk.data[11];
          const tid = readU32(tk.data, 12);
          console.log('[FMP4Combiner]   ' + label + ' tfhd: trackId=' + tid +
            ' flags=0x' + flags.toString(16).padStart(6, '0') +
            (flags & 0x020000 ? ' default-base-is-moof' : '') +
            (flags & 0x000001 ? ' base-data-offset' : '') +
            (flags & 0x000020 ? ' default-sample-flags' : ''));
          // Log default_sample_flags value if present
          if (flags & 0x000020) {
            let fOff = 16;
            if (flags & 0x000001) fOff += 8;
            if (flags & 0x000002) fOff += 4;
            if (flags & 0x000008) fOff += 4;
            if (flags & 0x000010) fOff += 4;
            if (fOff + 4 <= tk.data.length) {
              const dsf = readU32(tk.data, fOff);
              console.log('[FMP4Combiner]   ' + label + ' tfhd default_sample_flags=0x' +
                dsf.toString(16).padStart(8, '0') +
                (dsf & 0x00010000 ? ' ⚠ NON-SYNC' : ' ✓ sync'));
            }
          }
        }
        if (tk.type === 'trun' && tk.data.length >= 16) {
          const flags = (tk.data[9] << 16) | (tk.data[10] << 8) | tk.data[11];
          const sampleCount = readU32(tk.data, 12);
          let dataOffset = '(none)';
          if (flags & 0x000001) {
            dataOffset = readU32(tk.data, 16);
            // Read as signed
            if (dataOffset > 0x7FFFFFFF) dataOffset = dataOffset - 0x100000000;
          }
          console.log('[FMP4Combiner]   ' + label + ' trun: flags=0x' + flags.toString(16).padStart(6, '0') +
            ' samples=' + sampleCount + ' data_offset=' + dataOffset);
        }
        if (tk.type === 'tfdt' && tk.data.length >= 16) {
          const ver = tk.data[8];
          let dts;
          if (ver === 0) {
            dts = readU32(tk.data, 12);
          } else {
            dts = readU32(tk.data, 12) * 0x100000000 + readU32(tk.data, 16);
          }
          console.log('[FMP4Combiner]   ' + label + ' tfdt: baseMediaDecodeTime=' + dts);
        }
      }
    }
  }
}

// ─── Strip sidx/styp boxes from a segment ───

function stripSidx(buf) {
  const kept = [];
  let off = 0;
  let stripped = false;
  while (off + 8 <= buf.length) {
    let size = readU32(buf, off);
    const type = String.fromCharCode(buf[off+4], buf[off+5], buf[off+6], buf[off+7]);
    if (size === 0) size = buf.length - off;
    if (size < 8) break;
    if (type === 'sidx' || type === 'styp') {
      stripped = true;
    } else {
      kept.push(buf.subarray(off, off + size));
    }
    off += size;
  }
  if (!stripped) return buf;
  return concat(kept);
}

// Extract payload bytes from mdat box (strip header).
// Normal mdat: 8-byte header [4 size][4 'mdat']. Extended: 16-byte [4=1][4 'mdat'][8 size64].
function extractMdatPayload(mdatData) {
  const size = readU32(mdatData, 0);
  if (size === 1 && mdatData.length >= 16) {
    return mdatData.subarray(16);
  }
  return mdatData.subarray(8);
}

// ─── Byte helpers ───

function readU32(buf, off) {
  return (buf[off] << 24 | buf[off+1] << 16 | buf[off+2] << 8 | buf[off+3]) >>> 0;
}

function writeU32(buf, off, val) {
  buf[off]   = (val >>> 24) & 0xff;
  buf[off+1] = (val >>> 16) & 0xff;
  buf[off+2] = (val >>> 8)  & 0xff;
  buf[off+3] =  val         & 0xff;
}

function toU8(buf) {
  if (buf instanceof Uint8Array) return buf;
  return new Uint8Array(buf instanceof ArrayBuffer ? buf : buf.buffer || buf);
}

function concat(arrays) {
  let total = 0;
  for (const a of arrays) total += a.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) { out.set(a instanceof Uint8Array ? a : new Uint8Array(a), off); off += a.byteLength; }
  return out;
}