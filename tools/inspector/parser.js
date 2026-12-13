/*
 * TH3 .bin parsers — one function per variant.
 *
 * Classic script (not an ES module) so the page works over file://. All
 * multi-byte fields are big-endian, matching the exporters/players. Every
 * section offset is derived from the header counts exactly as the 6809
 * players compute them (see memory-bank/systemPatterns.md).
 *
 * Each parse function returns:
 *   { variant, magic, header, tempo, orders, directory, patternData,
 *     wavetables, freqTable, [pcmFreqTable], [volTable], [sampleDir],
 *     [sampleData], [effects], [pauseIndex], [warnings], expectedSize,
 *     actualSize, errors, sections }
 * `warnings` is only produced by variants that can be structurally valid yet
 * semantically suspicious (currently v0x06); the UI treats a file with warnings
 * as green, unlike `errors`.
 */
'use strict';

const TH3_MAGIC = 'TH3';

function asBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new TypeError('Expected an ArrayBuffer or Uint8Array');
}

function hexByte(n) {
  return (n & 0xFF).toString(16).toUpperCase().padStart(2, '0');
}

function detectVariant(bytes) {
  const b = asBytes(bytes);
  if (b.length < 3) return { magic: null, variant: null };
  const magic = String.fromCharCode(b[0], b[1], b[2]);
  return { magic: magic, variant: b.length >= 4 ? b[3] : null };
}

/* Bounds-checked big-endian reader. An out-of-range read records an error and
 * returns 0 instead of throwing, so a corrupt file can still be inspected. */
function makeReader(bytes, errors) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = bytes.byteLength;

  function fail(off, len, what) {
    errors.push('Out-of-bounds read: ' + what + ' (offset ' + off + ', ' + len +
      ' byte(s), file is ' + size + ' byte(s))');
  }

  return {
    bytes: bytes,
    size: size,
    u8: function (off, what) {
      if (off < 0 || off + 1 > size) { fail(off, 1, what); return 0; }
      return view.getUint8(off);
    },
    u16: function (off, what) {
      if (off < 0 || off + 2 > size) { fail(off, 2, what); return 0; }
      return view.getUint16(off, false);
    },
    u32FromWords: function (off, what) {
      const lo = this.u16(off, what + '.lo');
      const hi = this.u16(off + 2, what + '.hi');
      return (hi * 0x10000 + lo) >>> 0;
    },
    slice: function (off, len, what) {
      if (off < 0 || len < 0 || off + len > size) {
        fail(off, len, what);
        return new Uint8Array(0);
      }
      return bytes.subarray(off, off + len);
    }
  };
}

/* Header field layouts (offset/size in bytes, big-endian when size is 2). */
const HEADER_LAYOUTS = {
  3: [
    { key: 'orderCount', label: 'orderCount', offset: 4, size: 2 },
    { key: 'patCount0', label: 'patCount0', offset: 6, size: 1 },
    { key: 'patCount1', label: 'patCount1', offset: 7, size: 1 },
    { key: 'patCount2', label: 'patCount2', offset: 8, size: 1 },
    { key: 'N', label: 'N (notes)', offset: 9, size: 1 },
    { key: 'V', label: 'V (volumes)', offset: 10, size: 1 },
    { key: 'I', label: 'I (instruments)', offset: 11, size: 1 },
    { key: 'tempoEventCount', label: 'tempoEventCount', offset: 12, size: 2 }
  ],
  4: [
    { key: 'orderCount', label: 'orderCount', offset: 4, size: 2 },
    { key: 'patCount0', label: 'patCount0', offset: 6, size: 1 },
    { key: 'patCount1', label: 'patCount1', offset: 7, size: 1 },
    { key: 'patCount2', label: 'patCount2', offset: 8, size: 1 },
    { key: 'N', label: 'N (notes)', offset: 9, size: 1 },
    { key: 'V', label: 'V (volumes)', offset: 10, size: 1 },
    { key: 'I', label: 'I (instruments)', offset: 11, size: 1 },
    { key: 'S', label: 'S (samples)', offset: 12, size: 1 },
    { key: 'tempoEventCount', label: 'tempoEventCount', offset: 13, size: 2 }
  ],
  5: [
    { key: 'orderCount', label: 'orderCount', offset: 4, size: 2 },
    { key: 'patCount0', label: 'patCount0', offset: 6, size: 1 },
    { key: 'patCount1', label: 'patCount1', offset: 7, size: 1 },
    { key: 'patCount2', label: 'patCount2', offset: 8, size: 1 },
    { key: 'N', label: 'N (notes)', offset: 9, size: 1 },
    { key: 'tempoEventCount', label: 'tempoEventCount', offset: 10, size: 2 }
  ],
  /* v0x06 keeps the v0x04 15-byte header, but offset 9 is the *fixed*
   * frequency-table entry count (97 = 96 notes + the pause note) instead of a
   * deduplicated note count. */
  6: [
    { key: 'orderCount', label: 'orderCount', offset: 4, size: 2 },
    { key: 'patCount0', label: 'patCount0', offset: 6, size: 1 },
    { key: 'patCount1', label: 'patCount1', offset: 7, size: 1 },
    { key: 'patCount2', label: 'patCount2', offset: 8, size: 1 },
    { key: 'N', label: 'freqTableEntries (fixed 97)', offset: 9, size: 1 },
    { key: 'V', label: 'V (volumes)', offset: 10, size: 1 },
    { key: 'I', label: 'I (instruments)', offset: 11, size: 1 },
    { key: 'S', label: 'S (samples)', offset: 12, size: 1 },
    { key: 'tempoEventCount', label: 'tempoEventCount', offset: 13, size: 2 }
  ]
};

function readHeader(rd, layout, errors) {
  const header = {};
  for (let i = 0; i < layout.length; i++) {
    const f = layout[i];
    header[f.key] = (f.size === 2)
      ? rd.u16(f.offset, 'header.' + f.key)
      : rd.u8(f.offset, 'header.' + f.key);
  }
  return header;
}

function checkHeader(rd, expectedVariant, errors) {
  const magic = String.fromCharCode(
    rd.u8(0, 'magic[0]'), rd.u8(1, 'magic[1]'), rd.u8(2, 'magic[2]'));
  const variant = rd.u8(3, 'variant');
  if (magic !== TH3_MAGIC) {
    errors.push('Bad magic "' + magic + '" (expected "' + TH3_MAGIC + '")');
  }
  if (variant !== expectedVariant) {
    errors.push('Variant byte 0x' + hexByte(variant) +
      ' does not match this parser (expected 0x' + hexByte(expectedVariant) + ')');
  }
  return { magic: magic, variant: variant };
}

/* Tempo / orders / directory have the same layout in every variant; only
 * headerSize and rowSize differ. Returns the shared base plus section offsets. */
function buildBase(rd, headerSize, rowSize, header, errors) {
  const tempoOff = headerSize;
  const tempo = [];
  for (let i = 0; i < header.tempoEventCount; i++) {
    const b = tempoOff + i * 4;
    tempo.push({
      row: rd.u16(b, 'tempo[' + i + '].row'),
      samplesPerRow: rd.u16(b + 2, 'tempo[' + i + '].samplesPerRow')
    });
  }

  const orderOff = tempoOff + header.tempoEventCount * 4;
  const orders = [];
  for (let i = 0; i < header.orderCount; i++) {
    const b = orderOff + i * 4;
    orders.push({
      patId0: rd.u8(b, 'orders[' + i + '].patId0'),
      patId1: rd.u8(b + 1, 'orders[' + i + '].patId1'),
      patId2: rd.u8(b + 2, 'orders[' + i + '].patId2'),
      rowRemain: rd.u8(b + 3, 'orders[' + i + '].rowRemain')
    });
  }

  const dirOff = orderOff + header.orderCount * 4;
  const counts = [header.patCount0, header.patCount1, header.patCount2];
  const dirCount = counts[0] + counts[1] + counts[2];
  const patternDataBase = dirOff + dirCount * 3;

  const directory = [[], [], []];
  let totalPatSize = 0;
  let cursor = dirOff;
  for (let ch = 0; ch < 3; ch++) {
    for (let i = 0; i < counts[ch]; i++) {
      const offset = rd.u16(cursor, 'directory[' + ch + '][' + i + '].offset');
      const length = rd.u8(cursor + 2, 'directory[' + ch + '][' + i + '].length');
      directory[ch].push({ offset: offset, length: length });
      totalPatSize += length * rowSize;
      cursor += 3;
    }
  }

  /* The exporters lay patterns out contiguously right after the directory;
   * a mismatch means the file is structurally inconsistent. */
  let expected = patternDataBase;
  for (let ch = 0; ch < 3; ch++) {
    for (let i = 0; i < directory[ch].length; i++) {
      const e = directory[ch][i];
      if (e.offset !== expected) {
        errors.push('Directory[' + ch + '][' + i + '] points to ' + e.offset +
          ', expected contiguous offset ' + expected);
      }
      expected += e.length * rowSize;
    }
  }

  return {
    tempoOff: tempoOff,
    tempo: tempo,
    orderOff: orderOff,
    orders: orders,
    dirOff: dirOff,
    counts: counts,
    dirCount: dirCount,
    patternDataBase: patternDataBase,
    directory: directory,
    totalPatSize: totalPatSize
  };
}

/* Decode pattern records. The directory's second field is the *physical*
 * record count (see oliv3_relocChannel: totalPatSize += physicalLength * 4),
 * so read exactly that many records.
 *
 * The last byte of a record is an RLE *hold* count, not a duration. In
 * oliv3_NextRow the player does: if repeatCnt != 0 -> DEC repeatCnt and skip
 * the read; if repeatCnt == 0 -> read the next record and copy its last byte
 * into repeatCnt. A record therefore spans repeat + 1 rows, and repeat = 0
 * (the normal case) simply means "one row, read the next record next row".
 * Large repeats are legal as well (a sustained note), so they are reported as
 * avgRepeat / maxRepeat and never treated as an error. */
function decodePatterns(rd, directory, counts, rowSize, variant, errors) {
  const patternData = [[], [], []];

  for (let ch = 0; ch < 3; ch++) {
    for (let i = 0; i < counts[ch]; i++) {
      const entry = directory[ch][i];
      const records = [];
      let totalRows = 0;
      let repeatSum = 0;
      let maxRepeat = 0;

      for (let r = 0; r < entry.length; r++) {
        const p = entry.offset + r * rowSize;
        if (p + rowSize > rd.size) {
          errors.push('Pattern[' + ch + '][' + i + '] runs past the end of the file');
          break;
        }

        let rec;
        if (rowSize === 2) {
          rec = {
            note: rd.u8(p, 'pattern[' + ch + '][' + i + '].note'),
            repeat: rd.u8(p + 1, 'pattern[' + ch + '][' + i + '].repeat')
          };
        } else if (variant === 0x04 && ch === 2) {
          const ins = rd.u8(p + 1, 'pattern[' + ch + '][' + i + '].sample');
          rec = {
            note: rd.u8(p, 'pattern[' + ch + '][' + i + '].note'),
            insOrSample: ins & 0x7F,
            wavetableMode: (ins & 0x80) !== 0,
            volume: rd.u8(p + 2, 'pattern[' + ch + '][' + i + '].volume'),
            repeat: rd.u8(p + 3, 'pattern[' + ch + '][' + i + '].repeat')
          };
        } else {
          rec = {
            note: rd.u8(p, 'pattern[' + ch + '][' + i + '].note'),
            instrument: rd.u8(p + 1, 'pattern[' + ch + '][' + i + '].instrument'),
            volume: rd.u8(p + 2, 'pattern[' + ch + '][' + i + '].volume'),
            repeat: rd.u8(p + 3, 'pattern[' + ch + '][' + i + '].repeat')
          };
        }

        // Keep the bytes as stored: the volume byte of a v0x03 record carries
        // the volume-only flag in a bit the decoded fields deliberately split,
        // and the CLI diff compares records byte for byte.
        rec.raw = Array.from(rd.slice(p, rowSize, 'pattern[' + ch + '][' + i + ']'));

        // repeat = additional rows to hold, so the record spans repeat + 1
        // rows. repeat = 0 is the normal one-row case (see oliv3_NextRow).
        totalRows += rec.repeat + 1;
        repeatSum += rec.repeat;
        if (rec.repeat > maxRepeat) maxRepeat = rec.repeat;
        records.push(rec);
      }

      patternData[ch].push({
        index: i,
        offset: entry.offset,
        length: entry.length,
        totalRows: totalRows,
        avgRepeat: records.length ? Math.round((repeatSum / records.length) * 10) / 10 : 0,
        maxRepeat: maxRepeat,
        records: records
      });
    }
  }

  return patternData;
}

/* ---------------------------------------------------------------------------
 * Volume-only records (0x03, and 0x04 channels 0/1).
 *
 * The record's third byte is the volume row index in bits 0..3 (V <= 16) plus
 * three flag bits:
 *
 *   bit 7     volume only: re-point the volume base and keep the wavetable,
 *             frequency and phase of the note already running, so the row
 *             does not re-attack. The exporters also carry the flag on the
 *             hold rows that follow a fade, which is what makes "fade and
 *             hold" a single RLE run.
 *   bits 6..4 unused, must read 0 (nothing in the format defines them).
 *
 * Every record is therefore one of:
 *
 *   FULL     a note cell is present (or the first row): the player reloads the
 *            wavetable pointer, the frequency and the phase = an attack.
 *   VOLONLY  flagged: volume change only, no attack.
 *   PAUSE    the note index resolves to frequency 0 (the pause entry the
 *            exporter always appends); there is no running note to keep, so
 *            the player takes the full path.
 *
 * The annotation rewrites `volume` to the 4-bit index, keeps the byte as
 * `volByte`, and adds `startRow` / `span` / `kind` so the summary below (and
 * `inspect.js --diff`) can talk about rows instead of file offsets.
 *
 * 0x04 keeps the same 4-byte record on channels 0 and 1 (main_pcm_loop.asm
 * decodes bit 7 there exactly like the 0x03 players), but channel 2 is the PCM
 * channel: the third byte is the volume row index and *only* the volume row
 * index - MainLoop multiplies the raw byte by 22 to index the volume table, so
 * bit 7 is not a flag and would push the pointer past the table. Those records
 * are therefore classified `PCM` and reported as stored, never as VOLONLY.
 * ------------------------------------------------------------------------- */
const VOL_FLAG_BIT = 0x80;
const VOL_INDEX_MASK = 0x0F;
const VOL_UNDEFINED_MASK = 0x70;

/* `options.pcmChannels` lists the channels that carry PCM instead of wavetable
 * records (0x04: [2]). `options.sampleCount` (0x04: header.S) is only used to
 * flag a record that triggers a sample the file does not define. */
function annotateVolumeOnly(patternData, freqTable, warnings, options) {
  const opts = options || {};
  const pcmChannels = opts.pcmChannels || [];
  const sampleCount = (typeof opts.sampleCount === 'number') ? opts.sampleCount : null;
  const channels = [];
  const totals = { patterns: 0, records: 0, full: 0, flagged: 0, pause: 0, pcm: 0, rows: 0 };

  for (let ch = 0; ch < 3; ch++) {
    const isPcm = pcmChannels.indexOf(ch) >= 0;
    const chansum = {
      channel: ch,
      pcm: isPcm,
      patterns: patternData[ch].length,
      records: 0,
      full: 0,
      flagged: 0,
      pause: 0,
      pcmRecords: 0,
      rows: 0,
      runs: []
    };
    const undefinedSeen = {};
    const pcmWarning = { highBits: false, missingSample: false };

    for (let pi = 0; pi < patternData[ch].length; pi++) {
      const pattern = patternData[ch][pi];
      let row = 0;
      let run = null;

      for (let ri = 0; ri < pattern.records.length; ri++) {
        const rec = pattern.records[ri];
        const volByte = rec.volume;
        const volume = volByte & VOL_INDEX_MASK;
        const span = rec.repeat + 1;

        rec.volByte = volByte;
        rec.volume = volume;
        rec.startRow = row;
        rec.span = span;

        /* PCM channel: report the byte as stored. 0xFF = keep the running note,
         * 0x60 = note off, anything else triggers that note index; the second
         * byte is the PCM sample (bit 7 clear) or a wavetable (bit 7 set). */
        if (isPcm) {
          const highBits = volByte & 0xF0;
          rec.volumeOnly = false;
          rec.volHighBits = highBits;
          rec.kind = 'PCM';

          if (highBits && !pcmWarning.highBits) {
            pcmWarning.highBits = true;
            warnings.push('Channel ' + ch + ' is PCM: volume byte 0x' + hexByte(volByte) +
              ' is above 0x0F. There is no volume-only bit on this channel - the ' +
              'player multiplies the raw byte by 22, so the volume pointer leaves ' +
              'the table');
          }
          if (sampleCount !== null && !rec.wavetableMode &&
              rec.insOrSample >= sampleCount && rec.note !== 0xFF && rec.note !== 0x60 &&
              !pcmWarning.missingSample) {
            pcmWarning.missingSample = true;
            warnings.push('Channel ' + ch + ' is PCM: a record triggers sample ' +
              rec.insOrSample + ' but the file defines ' + sampleCount + ' sample(s)');
          }

          chansum.records += 1;
          chansum.pcmRecords += 1;
          chansum.rows += span;
          row += span;
          continue;
        }

        const volumeOnly = (volByte & VOL_FLAG_BIT) !== 0;
        const undefinedBits = volByte & VOL_UNDEFINED_MASK;
        const freq = (rec.note < freqTable.length) ? freqTable[rec.note] : null;
        const pause = freq === 0;

        rec.volumeOnly = volumeOnly;
        rec.undefinedBits = undefinedBits;
        rec.kind = volumeOnly ? 'VOLONLY' : (pause ? 'PAUSE' : 'FULL');

        if (undefinedBits && !undefinedSeen[undefinedBits]) {
          undefinedSeen[undefinedBits] = true;
          warnings.push('Channel ' + ch + ': volume byte 0x' + hexByte(volByte) +
            ' sets undefined bit(s) 0x' + hexByte(undefinedBits) +
            ' (only bit 7 is defined on top of the 0..15 volume index)');
        }

        chansum.records += 1;
        chansum.rows += span;
        if (rec.kind === 'VOLONLY') chansum.flagged += 1;
        else if (rec.kind === 'PAUSE') chansum.pause += 1;
        else chansum.full += 1;

        /* A flagged run is a maximal sequence of flagged records inside one
         * pattern. The run's row span is what the player never leaves the
         * volume-only path for, so a faded note held for N rows shows up as
         * one run of N rows no matter how many records were packed into it. */
        if (volumeOnly) {
          if (!run) {
            run = {
              pattern: pi,
              startRow: row,
              endRow: row + span - 1,
              rows: span,
              records: 0,
              fromVolume: volume,
              toVolume: volume
            };
            chansum.runs.push(run);
          } else {
            run.endRow = row + span - 1;
            run.rows = run.endRow - run.startRow + 1;
          }
          run.records += 1;
          run.toVolume = volume;
        } else {
          run = null;
        }

        row += span;
      }
    }

    totals.patterns += chansum.patterns;
    totals.records += chansum.records;
    totals.full += chansum.full;
    totals.flagged += chansum.flagged;
    totals.pause += chansum.pause;
    totals.pcm += chansum.pcmRecords;
    totals.rows += chansum.rows;
    channels.push(chansum);
  }

  return {
    channels: channels,
    totals: totals,
    anyFlagged: totals.flagged > 0,
    anyPcm: totals.pcm > 0
  };
}

/* ---------------------------------------------------------------------------
 * v0x06 — 2 wavetable channels + 1 PCM channel, with per-row effects.
 *
 * Record layout is 6 bytes with the RLE hold count at offset 5:
 *   ch 0/1 : (noteIdx 0..96, insIdx, volIdx, fxType, fxParam, repeat)
 *   ch 2   : (noteByte, sampleIdx|0x80, volIdx, fxType, fxParam, repeat)
 *
 * ch 0/1 store the *fixed* frequency-table index directly (96 = pause) and
 * there is no note dedup. ch 2 keeps the v0x04 sentinels: 0x60 = note off,
 * 0xFF = keep previous note, bit 7 of the second byte selects wavetable
 * instead of a PCM sample. The fx bytes exist on ch 2 as well but the player
 * ignores them there, so effects on ch 2 are reported as a warning.
 * ------------------------------------------------------------------------- */
const V06_RECORD_SIZE = 6;
const V06_REPEAT_OFFSET = 5;
const V06_FREQ_TABLE_ENTRIES = 97;
const V06_PAUSE_INDEX = 96;
const V06_NOTE_OFF = 0x60;
const V06_NOTE_KEEP = 0xFF;

const V06_FX_ARPEGGIO = 0x00;
const V06_FX_SLIDE_UP = 0x01;
const V06_FX_SLIDE_DOWN = 0x02;

/* Decode one fx byte pair. "No effect" is (0x00, 0x00); arpeggio shares
 * fxType 0x00 and is distinguished by a nonzero param, whose nibbles are the
 * two semitone offsets (high nibble / low nibble). */
function decodeFx06(fxType, fxParam) {
  if (fxType === V06_FX_ARPEGGIO) {
    if (fxParam === 0x00) return { type: 'none', label: '–' };
    const x = (fxParam >> 4) & 0x0F;
    const y = fxParam & 0x0F;
    return { type: 'arp', label: 'arp +' + x + '/+' + y, x: x, y: y };
  }
  if (fxType === V06_FX_SLIDE_UP) {
    return { type: 'slideUp', label: 'slide up ' + fxParam, value: fxParam };
  }
  if (fxType === V06_FX_SLIDE_DOWN) {
    return { type: 'slideDown', label: 'slide down ' + fxParam, value: fxParam };
  }
  return {
    type: 'unknown',
    label: 'fx 0x' + hexByte(fxType) + ' 0x' + hexByte(fxParam)
  };
}

function decodePatternsV06(rd, directory, counts, errors, warnings) {
  const patternData = [[], [], []];
  const effects = {
    any: false,
    ch2HasEffect: false,
    channels: [
      { arp: 0, slideUp: 0, slideDown: 0, unknown: 0 },
      { arp: 0, slideUp: 0, slideDown: 0, unknown: 0 },
      { arp: 0, slideUp: 0, slideDown: 0, unknown: 0 }
    ]
  };
  /* Unknown fx types are aggregated per (channel, type) so a corrupt file
   * cannot flood the banner with one warning per row. */
  const unknownFx = {};
  const unknownFxOrder = [];

  for (let ch = 0; ch < 3; ch++) {
    for (let i = 0; i < counts[ch]; i++) {
      const entry = directory[ch][i];
      const records = [];
      let totalRows = 0;
      let repeatSum = 0;
      let maxRepeat = 0;
      let badNoteBytes = 0;
      let firstBadNoteByte = null;

      for (let r = 0; r < entry.length; r++) {
        const p = entry.offset + r * V06_RECORD_SIZE;
        if (p + V06_RECORD_SIZE > rd.size) {
          errors.push('Pattern[' + ch + '][' + i + '] runs past the end of the file');
          break;
        }

        const note = rd.u8(p, 'pattern[' + ch + '][' + i + '].note');
        const ins = rd.u8(p + 1, 'pattern[' + ch + '][' + i + '].instrument');
        const volume = rd.u8(p + 2, 'pattern[' + ch + '][' + i + '].volume');
        const fxType = rd.u8(p + 3, 'pattern[' + ch + '][' + i + '].fxType');
        const fxParam = rd.u8(p + 4, 'pattern[' + ch + '][' + i + '].fxParam');
        const repeat = rd.u8(p + V06_REPEAT_OFFSET, 'pattern[' + ch + '][' + i + '].repeat');
        const rows = repeat + 1;
        const fx = decodeFx06(fxType, fxParam);

        let rec;
        if (ch === 2) {
          /* ch 2: 0..95 = note, 0x60 = note off, 0xFF = keep. Anything else is
           * not producible by the exporter and breaks the player's dispatch. */
          if (note > 95 && note !== V06_NOTE_OFF && note !== V06_NOTE_KEEP) {
            badNoteBytes++;
            if (firstBadNoteByte === null) firstBadNoteByte = note;
          }
          rec = {
            note: note,
            insOrSample: ins & 0x7F,
            wavetableMode: (ins & 0x80) !== 0,
            volume: volume,
            fxType: fxType,
            fxParam: fxParam,
            fx: fx,
            repeat: repeat
          };
        } else {
          rec = {
            note: note,
            instrument: ins,
            volume: volume,
            fxType: fxType,
            fxParam: fxParam,
            fx: fx,
            repeat: repeat
          };
        }

        rec.raw = Array.from(rd.slice(p, V06_RECORD_SIZE,
          'pattern[' + ch + '][' + i + ']'));

        if (fx.type !== 'none') {
          effects.any = true;
          if (ch === 2) effects.ch2HasEffect = true;
        }
        if (fx.type === 'arp') effects.channels[ch].arp += rows;
        else if (fx.type === 'slideUp') effects.channels[ch].slideUp += rows;
        else if (fx.type === 'slideDown') effects.channels[ch].slideDown += rows;
        else if (fx.type === 'unknown') {
          effects.channels[ch].unknown += rows;
          const key = ch + ':' + fxType;
          if (!unknownFx[key]) {
            unknownFx[key] = { ch: ch, type: fxType, rows: 0 };
            unknownFxOrder.push(key);
          }
          unknownFx[key].rows += rows;
        }

        totalRows += rows;
        repeatSum += repeat;
        if (repeat > maxRepeat) maxRepeat = repeat;
        records.push(rec);
      }

      if (badNoteBytes) {
        errors.push('Pattern[2][' + i + ']: ' + badNoteBytes + ' record(s) have an ' +
          'invalid ch2 note byte (first is 0x' + hexByte(firstBadNoteByte) +
          '); allowed are 0..95, 0x60 (off) and 0xFF (keep)');
      }

      patternData[ch].push({
        index: i,
        offset: entry.offset,
        length: entry.length,
        totalRows: totalRows,
        avgRepeat: records.length ? Math.round((repeatSum / records.length) * 10) / 10 : 0,
        maxRepeat: maxRepeat,
        records: records
      });
    }
  }

  for (let k = 0; k < unknownFxOrder.length; k++) {
    const u = unknownFx[unknownFxOrder[k]];
    warnings.push('Channel ' + u.ch + ': ' + u.rows + ' row(s) use unknown fxType 0x' +
      hexByte(u.type) + ' (only 0x00 arp, 0x01 slide up, 0x02 slide down are defined)');
  }
  if (effects.ch2HasEffect) {
    warnings.push('Channel 2 carries effect rows; the player ignores fx on the PCM channel');
  }

  return { patternData: patternData, effects: effects };
}

function parseV03(data) {
  const bytes = asBytes(data);
  const errors = [];
  const rd = makeReader(bytes, errors);
  const ident = checkHeader(rd, 0x03, errors);
  const header = readHeader(rd, HEADER_LAYOUTS[3], errors);
  const base = buildBase(rd, 14, 4, header, errors);
  const patternData = decodePatterns(rd, base.directory, base.counts, 4, 0x03, errors);

  const waveOff = base.patternDataBase + base.totalPatSize;
  const wavetables = [];
  for (let i = 0; i < header.I; i++) {
    wavetables.push(Array.from(rd.slice(waveOff + i * 256, 256, 'wavetable[' + i + ']')));
  }

  const freqOff = waveOff + header.I * 256;
  const freqTable = [];
  for (let i = 0; i < header.N; i++) {
    freqTable.push(rd.u16(freqOff + i * 2, 'freqTable[' + i + ']'));
  }

  const volOff = freqOff + header.N * 2;
  const volTable = [];
  for (let i = 0; i < header.V; i++) {
    volTable.push(Array.from(rd.slice(volOff + i * 22, 22, 'volTable[' + i + ']')));
  }

  /* Decode the volume byte (bit 7 = volume only) and summarise the flagged
   * runs. This needs the frequency table: a record whose note index resolves
   * to frequency 0 is the pause, and the flag only means something on a note
   * that is actually sounding. */
  const warnings = [];
  const volumeOnly = annotateVolumeOnly(patternData, freqTable, warnings);

  const expectedSize = volOff + header.V * 22;
  const actualSize = bytes.byteLength;
  if (expectedSize !== actualSize) {
    errors.push('Size mismatch: header counts imply ' + expectedSize +
      ' bytes, file is ' + actualSize + ' bytes');
  }

  const sections = [
    { name: 'header', start: 0, end: 14 },
    { name: 'tempo', start: base.tempoOff, end: base.orderOff },
    { name: 'orders', start: base.orderOff, end: base.dirOff },
    { name: 'directory', start: base.dirOff, end: base.patternDataBase },
    { name: 'patternData', start: base.patternDataBase, end: waveOff },
    { name: 'wavetables', start: waveOff, end: freqOff },
    { name: 'freqTable', start: freqOff, end: volOff },
    { name: 'volTable', start: volOff, end: expectedSize }
  ];

  return {
    variant: ident.variant,
    magic: ident.magic,
    header: header,
    tempo: base.tempo,
    orders: base.orders,
    directory: base.directory,
    patternData: patternData,
    wavetables: wavetables,
    freqTable: freqTable,
    volTable: volTable,
    volumeOnly: volumeOnly,
    expectedSize: expectedSize,
    actualSize: actualSize,
    errors: errors,
    warnings: warnings,
    sections: sections
  };
}

function parseV04(data) {
  const bytes = asBytes(data);
  const errors = [];
  const rd = makeReader(bytes, errors);
  const ident = checkHeader(rd, 0x04, errors);
  const header = readHeader(rd, HEADER_LAYOUTS[4], errors);
  const base = buildBase(rd, 15, 4, header, errors);
  const patternData = decodePatterns(rd, base.directory, base.counts, 4, 0x04, errors);

  const waveOff = base.patternDataBase + base.totalPatSize;
  const wavetables = [];
  for (let i = 0; i < header.I; i++) {
    wavetables.push(Array.from(rd.slice(waveOff + i * 256, 256, 'wavetable[' + i + ']')));
  }

  const freqOff = waveOff + header.I * 256;
  const freqTable = [];
  for (let i = 0; i < header.N; i++) {
    freqTable.push(rd.u16(freqOff + i * 2, 'freqTable[' + i + ']'));
  }

  /* PCM increment is stored as two big-endian words, low word first. */
  const pcmFreqOff = freqOff + header.N * 2;
  const pcmFreqTable = [];
  for (let i = 0; i < header.N; i++) {
    pcmFreqTable.push(rd.u32FromWords(pcmFreqOff + i * 4, 'pcmFreqTable[' + i + ']'));
  }

  const volOff = pcmFreqOff + header.N * 4;
  const volTable = [];
  for (let i = 0; i < header.V; i++) {
    volTable.push(Array.from(rd.slice(volOff + i * 22, 22, 'volTable[' + i + ']')));
  }

  /* Sample directory offsets are relative to the sample-data block. */
  const sampleDirOff = volOff + header.V * 22;
  const sampleDir = [];
  for (let i = 0; i < header.S; i++) {
    const b = sampleDirOff + i * 6;
    sampleDir.push({
      offset: rd.u16(b, 'sampleDir[' + i + '].offset'),
      length: rd.u16(b + 2, 'sampleDir[' + i + '].length'),
      loopStart: rd.u16(b + 4, 'sampleDir[' + i + '].loopStart')
    });
  }

  const sampleDataOff = sampleDirOff + header.S * 6;
  let sampleDataSize = 0;
  for (let i = 0; i < sampleDir.length; i++) {
    const s = sampleDir[i];
    s.dataOffset = sampleDataOff + s.offset;
    s.bytes = Array.from(rd.slice(s.dataOffset, s.length, 'sample[' + i + ']'));
    if (s.offset + s.length > sampleDataSize) sampleDataSize = s.offset + s.length;
    /* 0xFFFF is the "no loop" sentinel. */
    if (s.loopStart !== 0xFFFF && s.loopStart > s.length) {
      errors.push('Sample[' + i + '] loopStart ' + s.loopStart +
        ' is beyond its length ' + s.length);
    }
  }
  const sampleData = Array.from(rd.slice(sampleDataOff, sampleDataSize, 'sampleData'));

  /* Channels 0/1 use the same volume-only decode as 0x03 (main_pcm_loop.asm
   * tests bit 7 of the volume byte before it resolves the volume pointer).
   * Channel 2 is PCM: its volume byte has no flag bit, so it is reported as
   * stored instead of being classified FULL / VOLONLY / PAUSE. */
  const warnings = [];
  const volumeOnly = annotateVolumeOnly(patternData, freqTable, warnings, {
    pcmChannels: [2],
    sampleCount: header.S
  });


  const expectedSize = sampleDataOff + sampleDataSize;
  const actualSize = bytes.byteLength;
  if (expectedSize !== actualSize) {
    errors.push('Size mismatch: header counts imply ' + expectedSize +
      ' bytes, file is ' + actualSize + ' bytes');
  }

  const sections = [
    { name: 'header', start: 0, end: 15 },
    { name: 'tempo', start: base.tempoOff, end: base.orderOff },
    { name: 'orders', start: base.orderOff, end: base.dirOff },
    { name: 'directory', start: base.dirOff, end: base.patternDataBase },
    { name: 'patternData', start: base.patternDataBase, end: waveOff },
    { name: 'wavetables', start: waveOff, end: freqOff },
    { name: 'freqTable', start: freqOff, end: pcmFreqOff },
    { name: 'pcmFreqTable', start: pcmFreqOff, end: volOff },
    { name: 'volTable', start: volOff, end: sampleDirOff },
    { name: 'sampleDir', start: sampleDirOff, end: sampleDataOff },
    { name: 'sampleData', start: sampleDataOff, end: expectedSize }
  ];

  return {
    variant: ident.variant,
    magic: ident.magic,
    header: header,
    tempo: base.tempo,
    orders: base.orders,
    directory: base.directory,
    patternData: patternData,
    wavetables: wavetables,
    freqTable: freqTable,
    pcmFreqTable: pcmFreqTable,
    volTable: volTable,
    sampleDir: sampleDir,
    sampleData: sampleData,
    volumeOnly: volumeOnly,
    expectedSize: expectedSize,
    actualSize: actualSize,
    errors: errors,
    warnings: warnings,
    sections: sections
  };
}

function parseV05(data) {
  const bytes = asBytes(data);
  const errors = [];
  const rd = makeReader(bytes, errors);
  const ident = checkHeader(rd, 0x05, errors);
  const header = readHeader(rd, HEADER_LAYOUTS[5], errors);
  const base = buildBase(rd, 12, 2, header, errors);
  const patternData = decodePatterns(rd, base.directory, base.counts, 2, 0x05, errors);

  /* This variant always carries exactly three wavetables. */
  const waveOff = base.patternDataBase + base.totalPatSize;
  const wavetables = [];
  for (let i = 0; i < 3; i++) {
    wavetables.push(Array.from(rd.slice(waveOff + i * 256, 256, 'wavetable[' + i + ']')));
  }

  const freqOff = waveOff + 3 * 256;
  const freqTable = [];
  for (let i = 0; i < header.N; i++) {
    freqTable.push(rd.u16(freqOff + i * 2, 'freqTable[' + i + ']'));
  }

  const expectedSize = freqOff + header.N * 2;
  const actualSize = bytes.byteLength;
  if (expectedSize !== actualSize) {
    errors.push('Size mismatch: header counts imply ' + expectedSize +
      ' bytes, file is ' + actualSize + ' bytes');
  }

  const sections = [
    { name: 'header', start: 0, end: 12 },
    { name: 'tempo', start: base.tempoOff, end: base.orderOff },
    { name: 'orders', start: base.orderOff, end: base.dirOff },
    { name: 'directory', start: base.dirOff, end: base.patternDataBase },
    { name: 'patternData', start: base.patternDataBase, end: waveOff },
    { name: 'wavetables', start: waveOff, end: freqOff },
    { name: 'freqTable', start: freqOff, end: expectedSize }
  ];

  return {
    variant: ident.variant,
    magic: ident.magic,
    header: header,
    tempo: base.tempo,
    orders: base.orders,
    directory: base.directory,
    patternData: patternData,
    wavetables: wavetables,
    freqTable: freqTable,
    expectedSize: expectedSize,
    actualSize: actualSize,
    errors: errors,
    sections: sections
  };
}

/* v0x06 — 2 wavetable channels + 1 PCM channel with arp/slide effects.
 * Same section order as v0x04, but the record stride is 6, the frequency and
 * PCM-increment tables are the fixed 97 entries, and every record carries a
 * (fxType, fxParam) pair. */
function parseV06(data) {
  const bytes = asBytes(data);
  const errors = [];
  const warnings = [];
  const rd = makeReader(bytes, errors);
  const ident = checkHeader(rd, 0x06, errors);
  const header = readHeader(rd, HEADER_LAYOUTS[6], errors);

  /* Both the frequency table and the PCM increment table are the fixed
   * 96 notes + pause-note layout; a different count shifts every later
   * section, so it is a hard structural error. */
  if (header.N !== V06_FREQ_TABLE_ENTRIES) {
    errors.push('freqTableEntries (header byte 9) must be ' + V06_FREQ_TABLE_ENTRIES +
      ', found ' + header.N);
  }

  const base = buildBase(rd, 15, V06_RECORD_SIZE, header, errors);
  const decoded = decodePatternsV06(rd, base.directory, base.counts, errors, warnings);
  const patternData = decoded.patternData;
  const effects = decoded.effects;

  const waveOff = base.patternDataBase + base.totalPatSize;
  const wavetables = [];
  for (let i = 0; i < header.I; i++) {
    wavetables.push(Array.from(rd.slice(waveOff + i * 256, 256, 'wavetable[' + i + ']')));
  }

  const freqOff = waveOff + header.I * 256;
  const freqTable = [];
  for (let i = 0; i < header.N; i++) {
    freqTable.push(rd.u16(freqOff + i * 2, 'freqTable[' + i + ']'));
  }

  /* PCM increment is stored as two big-endian words, low word first. */
  const pcmFreqOff = freqOff + header.N * 2;
  const pcmFreqTable = [];
  for (let i = 0; i < header.N; i++) {
    pcmFreqTable.push(rd.u32FromWords(pcmFreqOff + i * 4, 'pcmFreqTable[' + i + ']'));
  }

  const volOff = pcmFreqOff + header.N * 4;
  const volTable = [];
  for (let i = 0; i < header.V; i++) {
    volTable.push(Array.from(rd.slice(volOff + i * 22, 22, 'volTable[' + i + ']')));
  }

  /* Sample directory offsets are relative to the sample-data block. */
  const sampleDirOff = volOff + header.V * 22;
  const sampleDir = [];
  for (let i = 0; i < header.S; i++) {
    const b = sampleDirOff + i * 6;
    sampleDir.push({
      offset: rd.u16(b, 'sampleDir[' + i + '].offset'),
      length: rd.u16(b + 2, 'sampleDir[' + i + '].length'),
      loopStart: rd.u16(b + 4, 'sampleDir[' + i + '].loopStart')
    });
  }

  const sampleDataOff = sampleDirOff + header.S * 6;
  let sampleDataSize = 0;
  for (let i = 0; i < sampleDir.length; i++) {
    const s = sampleDir[i];
    s.dataOffset = sampleDataOff + s.offset;
    s.bytes = Array.from(rd.slice(s.dataOffset, s.length, 'sample[' + i + ']'));
    if (s.offset + s.length > sampleDataSize) sampleDataSize = s.offset + s.length;
    /* 0xFFFF is the "no loop" sentinel. */
    if (s.loopStart !== 0xFFFF && s.loopStart > s.length) {
      errors.push('Sample[' + i + '] loopStart ' + s.loopStart +
        ' is beyond its length ' + s.length);
    }
  }
  const sampleData = Array.from(rd.slice(sampleDataOff, sampleDataSize, 'sampleData'));

  const expectedSize = sampleDataOff + sampleDataSize;
  const actualSize = bytes.byteLength;
  if (expectedSize !== actualSize) {
    errors.push('Size mismatch: header counts imply ' + expectedSize +
      ' bytes, file is ' + actualSize + ' bytes');
  }

  const sections = [
    { name: 'header', start: 0, end: 15 },
    { name: 'tempo', start: base.tempoOff, end: base.orderOff },
    { name: 'orders', start: base.orderOff, end: base.dirOff },
    { name: 'directory', start: base.dirOff, end: base.patternDataBase },
    { name: 'patternData', start: base.patternDataBase, end: waveOff },
    { name: 'wavetables', start: waveOff, end: freqOff },
    { name: 'freqTable', start: freqOff, end: pcmFreqOff },
    { name: 'pcmFreqTable', start: pcmFreqOff, end: volOff },
    { name: 'volTable', start: volOff, end: sampleDirOff },
    { name: 'sampleDir', start: sampleDirOff, end: sampleDataOff },
    { name: 'sampleData', start: sampleDataOff, end: expectedSize }
  ];

  return {
    variant: ident.variant,
    magic: ident.magic,
    header: header,
    tempo: base.tempo,
    orders: base.orders,
    directory: base.directory,
    patternData: patternData,
    wavetables: wavetables,
    freqTable: freqTable,
    pcmFreqTable: pcmFreqTable,
    volTable: volTable,
    sampleDir: sampleDir,
    sampleData: sampleData,
    effects: effects,
    pauseIndex: V06_PAUSE_INDEX,
    expectedSize: expectedSize,
    actualSize: actualSize,
    errors: errors,
    warnings: warnings,
    sections: sections
  };
}

function emptyResult(bytes, ident, message) {
  return {
    variant: ident.variant,
    magic: ident.magic,
    header: null,
    tempo: [],
    orders: [],
    directory: [[], [], []],
    patternData: [[], [], []],
    wavetables: [],
    freqTable: [],
    expectedSize: null,
    actualSize: bytes.byteLength,
    errors: [message],
    sections: [],
    knownVariants: [0x03, 0x04, 0x05, 0x06]
  };
}

/* Detect the variant byte and dispatch. Never throws: malformed input comes
 * back with a non-empty `errors` array so the UI can show a red banner. */
function parseBin(data) {
  const bytes = asBytes(data);
  const ident = detectVariant(bytes);

  if (bytes.length < 4) {
    return emptyResult(bytes, ident, 'File is too short (' + bytes.byteLength +
      ' byte(s)) to contain a TH3 header');
  }
  if (ident.magic !== TH3_MAGIC) {
    return emptyResult(bytes, ident, 'Not a TH3 file: magic is "' + ident.magic +
      '" (expected "' + TH3_MAGIC + '")');
  }

  if (ident.variant === 0x03) return parseV03(bytes);
  if (ident.variant === 0x04) return parseV04(bytes);
  if (ident.variant === 0x05) return parseV05(bytes);
  if (ident.variant === 0x06) return parseV06(bytes);

  return emptyResult(bytes, ident, 'Unknown variant ID 0x' + hexByte(ident.variant) +
    ' (known variants: 0x03, 0x04, 0x05, 0x06)');
}

/* Node test hook. In a browser `module` is undefined and this is skipped. */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    parseV03: parseV03,
    parseV04: parseV04,
    parseV05: parseV05,
    parseV06: parseV06,
    decodeFx06: decodeFx06,
    annotateVolumeOnly: annotateVolumeOnly,
    parseBin: parseBin,
    detectVariant: detectVariant,
    HEADER_LAYOUTS: HEADER_LAYOUTS,
    VOL_FLAG_BIT: VOL_FLAG_BIT,
    VOL_INDEX_MASK: VOL_INDEX_MASK
  };
}







