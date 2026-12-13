#!/usr/bin/env node
/*
 * Headless TH3 .bin inspector.
 *
 * The browser page (index.html) shows the same decode interactively; this CLI
 * exists so a .bin can be inspected from a terminal, from a test, or compared
 * with another .bin record by record (`--diff`), which is how two exporters
 * are compared for the same song.
 *
 * For 0x03 (and 0x04 channels 0/1, which main_pcm_loop.asm decodes the same
 * way) every record is decoded as
 *
 *     FULL      a note is loaded (an attack: wavetable/frequency/phase reset)
 *     VOLONLY   bit 7 of the volume byte: volume change only, no attack
 *     PAUSE     the note index resolves to frequency 0
 *
 * and the flagged records are grouped into runs so the rows a fade (and its
 * hold) covers are visible at a glance. The 0x04 PCM channel (2) has no flag
 * bit, so its records are printed as stored (`PCM`).
 *
 * Usage:
 *     node tools/inspector/inspect.js <file.bin> [--channel N] [--quiet]
 *     node tools/inspector/inspect.js --diff <a.bin> <b.bin> [--limit N]
 *
 * Exit codes: 0 = clean (for --diff: identical), 1 = structural errors (for
 * --diff: differences), 2 = usage or I/O problem.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const parser = require('./parser.js');

const VARIANTS = {
  0x03: '3ch wavetable + volume',
  0x04: '2ch wavetable + 1ch PCM',
  0x05: '3ch wavetable, no volume',
  0x06: '2ch wavetable + 1ch PCM + fx'
};

const USAGE = [
  'usage: node tools/inspector/inspect.js <file.bin> [--channel N] [--quiet]',
  '       node tools/inspector/inspect.js --diff <a.bin> <b.bin> [--limit N]'
].join('\n');

function hex2(n) {
  return (n & 0xFF).toString(16).toUpperCase().padStart(2, '0');
}

function hex4(n) {
  return (n & 0xFFFF).toString(16).toUpperCase().padStart(4, '0');
}

function bytes(list) {
  return list.map(hex2).join(' ');
}

function pad(s, n) {
  s = String(s);
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
}

function padLeft(s, n) {
  s = String(s);
  return s.length >= n ? s : ' '.repeat(n - s.length) + s;
}

function load(file) {
  const buf = fs.readFileSync(file);
  return parser.parseBin(new Uint8Array(buf));
}

function variantLabel(result) {
  const desc = VARIANTS[result.variant];
  return '0x' + hex2(result.variant) + (desc ? ' (' + desc + ')' : '');
}

/* ---------------------------------------------------------------------------
 * Single-file report
 * ------------------------------------------------------------------------- */

function printHeader(result, name) {
  const h = result.header;
  const out = [];
  out.push('== ' + name + ' ==');
  out.push('variant      ' + variantLabel(result));
  if (!h) {
    out.push('size         ' + result.actualSize + ' bytes');
    return out;
  }
  out.push('size         ' + result.actualSize + ' bytes (header counts imply ' +
    result.expectedSize + ')');
  out.push('orderCount   ' + h.orderCount + '  patterns ' + h.patCount0 + '/' +
    h.patCount1 + '/' + h.patCount2);
  const fields = ['N=' + h.N, 'V=' + h.V];
  if (h.I !== undefined) fields.push('I=' + h.I);
  if (h.S !== undefined) fields.push('S=' + h.S);
  out.push('counts       ' + fields.join(' · ') + ' · tempo events ' + h.tempoEventCount);
  return out;
}

function printTempo(result) {
  if (!result.tempo.length) return ['tempo        (none)'];
  return result.tempo.map(function (t, i) {
    return 'tempo[' + i + ']     row ' + padLeft(t.row, 3) + ' → ' +
      padLeft(t.samplesPerRow, 6) + ' samples/row (0x' + hex4(t.samplesPerRow) + ')';
  });
}

function printOrders(result) {
  if (!result.orders.length) return ['orders       (none)'];
  return result.orders.map(function (o, i) {
    return 'order[' + i + ']      patIds ' + o.patId0 + '/' + o.patId1 + '/' +
      o.patId2 + ' · rowRemain ' + o.rowRemain;
  });
}

/* One table row per record: the volume byte is split into the flag, the 4-bit
 * index and the unused bits. Used for 0x03 and for 0x04 channels 0/1; the 0x04
 * PCM channel goes through the same loop but is labelled `PCM` and its note /
 * sample bytes are printed as the sentinels the player reads. */
function printRecordsVolumeOnly(result, onlyChannel) {
  const out = [];

  for (let ch = 0; ch < 3; ch++) {
    if (onlyChannel !== null && ch !== onlyChannel) continue;
    const summary = result.volumeOnly.channels[ch];
    out.push('');
    out.push('-- channel ' + ch + ' — ' + summary.patterns + ' pattern(s), ' +
      summary.records + ' record(s), ' + summary.rows + ' row(s)' +
      (summary.pcm ? ', PCM: no volume-only decode' : '') + ' --');
    if (summary.pcm) {
      out.push('    note: keep = 0xFF (keep running note) · off = 0x60 (note off) ' +
        '· else note index · smp: P = PCM sample, W = wavetable');
    }

    for (let pi = 0; pi < result.patternData[ch].length; pi++) {
      const pattern = result.patternData[ch][pi];
      out.push('');
      out.push('  pattern ' + pattern.index + ' @ ' + pattern.offset + ' (0x' +
        hex4(pattern.offset) + '), ' + pattern.length + ' record(s), ' +
        pattern.totalRows + ' row(s) when played');
      out.push('    ' + pad('#', 4) + pad('row', 5) + pad('kind', 9) +
        pad('note', 6) + pad(summary.pcm ? 'smp' : 'ins', 5) + pad('volbyte', 9) +
        pad('vol', 5) + pad('rep', 5) + pad('rows', 6) + 'bytes');
      for (let ri = 0; ri < pattern.records.length; ri++) {
        const r = pattern.records[ri];
        if (summary.pcm) {
          out.push('    ' + pad(ri, 4) + pad(r.startRow, 5) + pad(r.kind, 9) +
            pad(pcmNoteLabel(r.note), 6) +
            pad((r.wavetableMode ? 'W' : 'P') + r.insOrSample, 5) +
            pad('0x' + hex2(r.volByte), 9) + pad(r.volume, 5) +
            pad(r.repeat, 5) + pad(r.span, 6) + bytes(r.raw));
          continue;
        }
        const silent = r.kind !== 'FULL';
        out.push('    ' + pad(ri, 4) + pad(r.startRow, 5) + pad(r.kind, 9) +
          pad(silent ? '·' : hex2(r.note), 6) +
          pad(silent ? '·' : hex2(r.instrument), 5) +
          pad('0x' + hex2(r.volByte), 9) + pad(r.volume, 5) +
          pad(r.repeat, 5) + pad(r.span, 6) + bytes(r.raw));
      }
    }
  }
  return out;
}

/* 0x04 channel 2 note byte: 0xFF keeps the running note, 0x60 is a note off,
 * anything else is the note-table index the record triggers. */
function pcmNoteLabel(n) {
  if (n === 0xFF) return 'keep';
  if (n === 0x60) return 'off';
  return hex2(n);
}

function printRuns(result, onlyChannel) {
  const out = [];
  out.push('');
  out.push('-- volume-only summary (bit 7 of the volume byte) --');
  out.push('   FULL = attack · VOLONLY = flagged, no attack · PAUSE = frequency 0');

  for (let ch = 0; ch < 3; ch++) {
    if (onlyChannel !== null && ch !== onlyChannel) continue;
    const s = result.volumeOnly.channels[ch];
    out.push('');
    if (s.pcm) {
      out.push('   channel ' + ch + ': ' + s.records + ' PCM record(s), ' +
        s.rows + ' rows — bit 7 is not a flag here (raw volume byte)');
      continue;
    }
    out.push('   channel ' + ch + ': ' + s.records + ' record(s) → ' + s.full +
      ' FULL, ' + s.flagged + ' VOLONLY, ' + s.pause + ' PAUSE (' + s.rows + ' rows)');
    if (!s.runs.length) {
      out.push('     no flagged run (this channel never fades)');
      continue;
    }
    s.runs.forEach(function (run) {
      out.push('     pattern ' + run.pattern + ' rows ' + run.startRow + '..' +
        run.endRow + ' (' + run.rows + ' row(s), ' + run.records +
        ' record(s)) vol ' + run.fromVolume + ' → ' + run.toVolume);
    });
  }

  const t = result.volumeOnly.totals;
  out.push('');
  out.push('   total: ' + t.records + ' record(s) → ' + t.full + ' FULL, ' +
    t.flagged + ' VOLONLY, ' + t.pause + ' PAUSE' +
    (t.pcm ? ', ' + t.pcm + ' PCM' : '') + ' (' + t.rows + ' rows)');
  out.push('   flagged records: ' + (result.volumeOnly.anyFlagged ? 'yes' : 'none'));
  return out;
}

/* A variant whose volume byte is not decoded here: still show the structure so
 * a wrong export target is easy to spot. */
function printStructureOnly(result) {
  const out = [];
  for (let ch = 0; ch < 3; ch++) {
    const patterns = result.patternData[ch];
    out.push('');
    out.push('-- channel ' + ch + ' — ' + patterns.length + ' pattern(s) --');
    patterns.forEach(function (p) {
      out.push('  pattern ' + p.index + ' @ ' + p.offset + ' (0x' + hex4(p.offset) +
        '), ' + p.length + ' record(s), ' + p.totalRows + ' row(s), ' +
        'avg repeat ' + p.avgRepeat + ', max repeat ' + p.maxRepeat +
        (p.records.length ? ', first ' + bytes(p.records[0].raw) : ''));
    });
  }
  out.push('');
  out.push('note: the volume-byte decode covers 0x03 and 0x04 (bit 7 of the ' +
    'volume byte; 0x04 channel 2 is PCM and has no flag bit)');
  return out;
}

function report(file, options) {
  let result;
  try {
    result = load(file);
  } catch (err) {
    console.error('cannot read ' + file + ': ' + err.message);
    return 2;
  }

  const lines = printHeader(result, path.basename(file));
  if (!result.header || result.errors.length) {
    lines.push('');
    lines.push('STRUCTURE ERRORS (' + result.errors.length + '):');
    result.errors.forEach(function (e) { lines.push('  · ' + e); });
    console.log(lines.join('\n'));
    return 1;
  }

  lines.push.apply(lines, printTempo(result));
  lines.push.apply(lines, printOrders(result));
  lines.push('structure    OK');

  if ((result.variant === 0x03 || result.variant === 0x04) && !options.quiet) {
    lines.push.apply(lines, printRecordsVolumeOnly(result, options.channel));
    lines.push.apply(lines, printRuns(result, options.channel));
  } else if ((result.variant === 0x03 || result.variant === 0x04) && result.volumeOnly) {
    lines.push.apply(lines, printRuns(result, options.channel));
  } else {
    lines.push.apply(lines, printStructureOnly(result));
  }

  lines.push('');
  const warnings = result.warnings || [];
  lines.push('errors (' + result.errors.length + '): ' +
    (result.errors.length ? result.errors.join(' | ') : 'none'));
  if (warnings.length) {
    lines.push('warnings (' + warnings.length + '): ' + warnings.join(' | '));
  }

  console.log(lines.join('\n'));
  return result.errors.length ? 1 : 0;
}

/* ---------------------------------------------------------------------------
 * --diff
 * ------------------------------------------------------------------------- */

function sameArray(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/* "N flagged record(s) covering M row(s)", for the informational diff line. */
function summarizeVolumeOnly(result) {
  const t = result.volumeOnly.totals;
  let rows = 0;
  result.volumeOnly.channels.forEach(function (c) {
    c.runs.forEach(function (run) { rows += run.rows; });
  });
  return t.flagged + ' flagged record(s) covering ' + rows + ' row(s)';
}

/* Decode a one-byte difference using the field the byte holds, so a diff line
 * says "VOLONLY flag set" instead of just two hex values. */
function describeByte(variant, ch, index, a, b) {
  /* 0x03 and the 0x04 wavetable channels share the record layout. */
  const volumeOnlyRecord = variant === 0x03 || (variant === 0x04 && ch < 2);
  if (volumeOnlyRecord && index === 2) {
    const parts = [];
    const fa = (a & 0x80) !== 0;
    const fb = (b & 0x80) !== 0;
    if (fa !== fb) parts.push('VOLONLY flag ' + (fb ? 'set' : 'cleared'));
    if ((a & 0x0F) !== (b & 0x0F)) {
      parts.push('volume ' + (a & 0x0F) + ' → ' + (b & 0x0F));
    }
    if (!parts.length) parts.push('undefined bits changed');
    return parts.join(', ');
  }
  if (volumeOnlyRecord && index === 0) return 'note byte ' + hex2(a) + ' → ' + hex2(b);
  if (volumeOnlyRecord && index === 1) return 'instrument ' + hex2(a) + ' → ' + hex2(b);
  if (volumeOnlyRecord && index === 3) return 'repeat ' + a + ' → ' + b;
  if (variant === 0x04 && ch === 2 && index === 2) {
    /* PCM: the byte is the volume row index as stored, bit 7 included. */
    const parts = [];
    if ((a & 0x0F) !== (b & 0x0F)) {
      parts.push('volume ' + (a & 0x0F) + ' → ' + (b & 0x0F));
    }
    if (((a ^ b) & 0xF0) !== 0) {
      parts.push('undefined high bits 0x' + hex2(a & 0xF0) + ' → 0x' + hex2(b & 0xF0) +
        ' (no VOLONLY bit on the PCM channel)');
    }
    return parts.length ? parts.join(', ') : 'volume byte';
  }
  if (variant === 0x04 && ch === 2 && index === 0) return 'note byte ' + hex2(a) + ' → ' + hex2(b);
  if (variant === 0x04 && ch === 2 && index === 1) return 'sample/wavetable byte';
  if (variant === 0x04 && ch === 2 && index === 3) return 'repeat ' + a + ' → ' + b;
  if (variant === 0x06 && index === 3) return 'fxType ' + hex2(a) + ' → ' + hex2(b);
  if (variant === 0x06 && index === 4) return 'fxParam ' + hex2(a) + ' → ' + hex2(b);
  if (variant === 0x06 && index === 5) return 'repeat ' + a + ' → ' + b;
  return 'byte ' + index + ' ' + hex2(a) + ' → ' + hex2(b);
}

/* Append the record-level differences of one pattern. Returns the number of
 * differing records. `state` carries the shared line budget: every difference
 * is always *counted*, but only the first `state.limit` lines are printed, so
 * the summary stays exact when the output is truncated. */
function diffRecords(a, b, ch, pi, diffs, state) {
  const pa = a.patternData[ch][pi];
  const pb = b.patternData[ch][pi];
  const tag = 'ch' + ch + ' pattern ' + pi;
  const n = Math.max(pa.records.length, pb.records.length);
  let count = 0;

  const emit = function (lines) {
    if (state.emitted + lines.length <= state.limit) {
      diffs.push.apply(diffs, lines);
      state.emitted += lines.length;
      return;
    }
    if (!state.truncated) {
      state.truncated = true;
      diffs.push('        … output truncated at ' + state.limit +
        ' line(s) (raise with --limit N)');
    }
  };

  if (pa.records.length !== pb.records.length) {
    emit(['  ' + tag + ': ' + pa.records.length + ' vs ' +
      pb.records.length + ' record(s)']);
    count++;
  }

  for (let ri = 0; ri < n; ri++) {
    const ra = pa.records[ri];
    const rb = pb.records[ri];
    if (!ra || !rb) {
      emit(['  ' + tag + ' rec ' + ri + ': present in ' +
        (ra ? 'A only' : 'B only')]);
      count++;
      continue;
    }
    if (sameArray(ra.raw, rb.raw)) continue;

    count++;
    const lines = ['  ' + tag + ' rec ' + padLeft(ri, 2) +
      (ra.startRow !== undefined ? ' (row ' + padLeft(ra.startRow, 2) + ')' : '') +
      ': A ' + bytes(ra.raw) + '  B ' + bytes(rb.raw)];

    const notes = [];
    for (let i = 0; i < Math.max(ra.raw.length, rb.raw.length); i++) {
      if (ra.raw[i] === rb.raw[i]) continue;
      notes.push(describeByte(a.variant, ch, i, ra.raw[i], rb.raw[i]));
    }
    if (notes.length) lines.push('        ' + notes.join(' · '));
    emit(lines);
  }
  return count;
}

function diff(aFile, bFile, options) {
  let a;
  let b;
  try {
    a = load(aFile);
    b = load(bFile);
  } catch (err) {
    console.error('cannot read: ' + err.message);
    return 2;
  }

  const out = [];
  out.push('== diff ==');
  out.push('A: ' + path.basename(aFile) + ' (' + a.actualSize + ' bytes, ' +
    variantLabel(a) + ')');
  out.push('B: ' + path.basename(bFile) + ' (' + b.actualSize + ' bytes, ' +
    variantLabel(b) + ')');

  const problems = [];
  if (a.errors.length) problems.push('A has ' + a.errors.length + ' structure error(s): ' +
    a.errors.join(' | '));
  if (b.errors.length) problems.push('B has ' + b.errors.length + ' structure error(s): ' +
    b.errors.join(' | '));
  if (problems.length) {
    problems.forEach(function (p) { out.push('  ! ' + p); });
    console.log(out.join('\n'));
    return 2;
  }

  let differences = 0;

  if (a.variant !== b.variant) {
    out.push('  ! variant differs');
    differences++;
  }

  /* Header fields, including the ones only some variants carry (S). */
  const hd = [];
  const keys = {};
  Object.keys(a.header).forEach(function (k) { keys[k] = true; });
  Object.keys(b.header).forEach(function (k) { keys[k] = true; });
  Object.keys(keys).forEach(function (k) {
    if (a.header[k] !== b.header[k]) {
      hd.push('  ! header.' + k + ': ' + a.header[k] + ' vs ' + b.header[k]);
    }
  });
  out.push(hd.length ? hd.join('\n') : '  header: identical');
  differences += hd.length;

  /* Tempo table. */
  const td = [];
  const tn = Math.max(a.tempo.length, b.tempo.length);
  for (let i = 0; i < tn; i++) {
    const ta = a.tempo[i];
    const tb = b.tempo[i];
    if (!ta || !tb) {
      td.push('  ! tempo[' + i + ']: ' + (ta ? 'A only' : 'B only'));
    } else if (ta.row !== tb.row || ta.samplesPerRow !== tb.samplesPerRow) {
      td.push('  ! tempo[' + i + ']: row ' + ta.row + '/' + ta.samplesPerRow +
        ' vs row ' + tb.row + '/' + tb.samplesPerRow + ' samples');
    }
  }
  out.push(td.length ? td.join('\n') : '  tempo: identical (' + a.tempo.length + ' event(s))');
  differences += td.length;

  /* Order table. */
  const od = [];
  const on = Math.max(a.orders.length, b.orders.length);
  for (let i = 0; i < on; i++) {
    const oa = a.orders[i];
    const ob = b.orders[i];
    if (!oa || !ob) {
      od.push('  ! order[' + i + ']: ' + (oa ? 'A only' : 'B only'));
    } else if (!sameArray([oa.patId0, oa.patId1, oa.patId2, oa.rowRemain],
      [ob.patId0, ob.patId1, ob.patId2, ob.rowRemain])) {
      od.push('  ! order[' + i + ']: ' + oa.patId0 + '/' + oa.patId1 + '/' +
        oa.patId2 + ' remain ' + oa.rowRemain + ' vs ' + ob.patId0 + '/' +
        ob.patId1 + '/' + ob.patId2 + ' remain ' + ob.rowRemain);
    }
  }
  out.push(od.length ? od.join('\n') : '  orders: identical (' + a.orders.length + ')');
  differences += od.length;

  /* Directory, then the records themselves. */
  const dd = [];
  for (let ch = 0; ch < 3; ch++) {
    const pa = a.directory[ch] || [];
    const pb = b.directory[ch] || [];
    const n = Math.max(pa.length, pb.length);
    for (let i = 0; i < n; i++) {
      const ea = pa[i];
      const eb = pb[i];
      if (!ea || !eb) {
        dd.push('  ! directory ch' + ch + ' pat ' + i + ': ' +
          (ea ? 'A only' : 'B only'));
      } else if (ea.offset !== eb.offset || ea.length !== eb.length) {
        dd.push('  ! directory ch' + ch + ' pat ' + i + ': offset ' + ea.offset +
          '/len ' + ea.length + ' vs offset ' + eb.offset + '/len ' + eb.length);
      }
    }
  }
  out.push(dd.length ? dd.join('\n') : '  directory: identical');
  differences += dd.length;

  /* Informational: how many records carry the volume-only flag in each file.
   * This is what a 0x03 / 0x04 export pair of the same song most often differs
   * by, so it is printed even when the records below are identical. */
  if (a.volumeOnly && b.volumeOnly) {
    out.push('  volume-only: A ' + summarizeVolumeOnly(a) + ' · B ' +
      summarizeVolumeOnly(b));
  }

  const rd = [];
  let compared = 0;
  let recordDifferences = 0;
  const state = { limit: options.limit, emitted: 0, truncated: false };
  for (let ch = 0; ch < 3; ch++) {
    const n = Math.max(a.patternData[ch].length, b.patternData[ch].length);
    for (let pi = 0; pi < n; pi++) {
      if (!a.patternData[ch][pi] || !b.patternData[ch][pi]) {
        rd.push('  ! ch' + ch + ' pattern ' + pi + ': ' +
          (a.patternData[ch][pi] ? 'A only' : 'B only'));
        recordDifferences++;
        continue;
      }
      compared += a.patternData[ch][pi].records.length;
      recordDifferences += diffRecords(a, b, ch, pi, rd, state);
    }
  }
  if (rd.length) {
    out.push('  record differences:');
    out.push.apply(out, rd);
  } else {
    out.push('  records: identical (' + compared + ' compared)');
  }
  differences += recordDifferences;

  out.push('');
  out.push(differences ? 'RESULT: ' + differences + ' difference(s)'
    : 'RESULT: files are identical');
  console.log(out.join('\n'));
  return differences ? 1 : 0;
}

/* ---------------------------------------------------------------------------
 * main
 * ------------------------------------------------------------------------- */

function parseArgs(argv) {
  const options = { channel: null, quiet: false, diff: false, limit: 40, files: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--diff') {
      options.diff = true;
    } else if (arg === '--quiet' || arg === '-q') {
      options.quiet = true;
    } else if (arg === '--channel' || arg === '-c') {
      options.channel = parseInt(argv[++i], 10);
      if (isNaN(options.channel) || options.channel < 0 || options.channel > 2) {
        throw new Error('--channel expects 0, 1 or 2');
      }
    } else if (arg === '--limit') {
      options.limit = parseInt(argv[++i], 10);
      if (isNaN(options.limit) || options.limit <= 0) {
        throw new Error('--limit expects a positive number');
      }
    } else if (arg.charAt(0) === '-') {
      throw new Error('unknown option ' + arg);
    } else {
      options.files.push(arg);
    }
  }
  return options;
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    console.error(err.message + '\n' + USAGE);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  if (options.diff) {
    if (options.files.length !== 2) {
      console.error('--diff needs exactly two files\n' + USAGE);
      return 2;
    }
    return diff(options.files[0], options.files[1], options);
  }
  if (options.files.length !== 1) {
    console.error(USAGE);
    return 2;
  }
  return report(options.files[0], options);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    report: report,
    diff: diff,
    main: main,
    describeByte: describeByte
  };
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
