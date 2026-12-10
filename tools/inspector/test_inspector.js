#!/usr/bin/env node
/*
 * Tests for the TH3 .bin inspector (parser.js + inspect.js).
 *
 * They pin the 0x03 volume-byte decode on the frozen fixtures: a fade file
 * must report its flagged records and the rows they cover, a file without
 * fades must report none, and the record-by-record diff must name the byte
 * that differs. Run with
 *
 *     node tools/inspector/test_inspector.js
 *
 * (tests/run_tests.py shells out to this file, so one command tests both the
 * fixtures and the inspector.)
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const parser = require('./parser.js');
const inspect = require('./inspect.js');

const HERE = __dirname;
const FIX = path.join(HERE, '..', '..', 'tests', 'fixtures');
const INSPECT = path.join(HERE, 'inspect.js');

const FAILS = [];
let checks = 0;

function check(name, cond, detail) {
  checks++;
  if (cond) {
    console.log('  ok   ' + name);
  } else {
    console.log('  FAIL ' + name + (detail ? ': ' + detail : ''));
    FAILS.push(name);
  }
}

function load(name) {
  return parser.parseBin(new Uint8Array(fs.readFileSync(path.join(FIX, name))));
}

function kinds(result, ch) {
  const out = [];
  result.patternData[ch].forEach(function (p) {
    p.records.forEach(function (r) { out.push(r.kind); });
  });
  return out;
}

function summary(result, ch) {
  return result.volumeOnly.channels[ch];
}

function run(args) {
  const r = spawnSync(process.execPath, [INSPECT].concat(args), { encoding: 'utf8' });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function testFadeHw() {
  console.log('fade_hw_v03.bin (fade, 16 re-attacks, fade + hold)');
  const result = load('fade_hw_v03.bin');
  check('parses without errors', result.errors.length === 0, result.errors.join(' | '));
  check('the flag decode is present', !!result.volumeOnly);
  check('no undefined volume bits',
    result.warnings.length === 0, result.warnings.join(' | '));

  const ch0 = summary(result, 0);
  check('channel 0 has 48 records', ch0.records === 48, String(ch0.records));
  check('channel 0 has 30 flagged records', ch0.flagged === 30, String(ch0.flagged));
  check('channel 0 has 18 full records', ch0.full === 18, String(ch0.full));
  check('channel 0 has no pause', ch0.pause === 0, String(ch0.pause));
  check('channel 0 covers 64 rows', ch0.rows === 64, String(ch0.rows));

  const ks = kinds(result, 0);
  check('record 0 is FULL (the attack)', ks[0] === 'FULL', ks[0]);
  check('records 1..15 are VOLONLY',
    ks.slice(1, 16).every(function (k) { return k === 'VOLONLY'; }),
    ks.slice(1, 16).join(','));
  check('records 16..31 are FULL (explicit notes)',
    ks.slice(16, 32).every(function (k) { return k === 'FULL'; }),
    ks.slice(16, 32).join(','));
  check('the second fade and its hold stay VOLONLY to the last row',
    ks.slice(33).every(function (k) { return k === 'VOLONLY'; }),
    ks.slice(33).join(','));

  check('two flagged runs', ch0.runs.length === 2, String(ch0.runs.length));
  check('run 1 is rows 1..15 (15 records, vol 14 → 0)',
    ch0.runs[0].startRow === 1 && ch0.runs[0].endRow === 15 &&
    ch0.runs[0].records === 15 && ch0.runs[0].toVolume === 0,
    JSON.stringify(ch0.runs[0]));
  check('run 2 reaches the last row: 33..63 (31 rows, 15 records)',
    ch0.runs[1].startRow === 33 && ch0.runs[1].endRow === 63 &&
    ch0.runs[1].rows === 31 && ch0.runs[1].records === 15,
    JSON.stringify(ch0.runs[1]));

  check('channels 1 and 2 are pure pause rows',
    summary(result, 1).pause === 1 && summary(result, 2).pause === 1);
  check('channels 1 and 2 never fade',
    summary(result, 1).flagged === 0 && summary(result, 2).flagged === 0);
  check('the file reports flagged records', result.volumeOnly.totals.flagged === 30,
    String(result.volumeOnly.totals.flagged));
}

function testRleEdge() {
  console.log('rle_edge_v03.bin (flag does not merge with an identical row)');
  const result = load('rle_edge_v03.bin');
  check('parses without errors', result.errors.length === 0, result.errors.join(' | '));

  const ch0 = summary(result, 0);
  check('5 records, 3 of them flagged',
    ch0.records === 5 && ch0.flagged === 3,
    ch0.records + '/' + ch0.flagged);
  check('records 0 and 1 are FULL', kinds(result, 0).slice(0, 2).join(',') === 'FULL,FULL');
  check('records 2..4 are VOLONLY',
    kinds(result, 0).slice(2).join(',') === 'VOLONLY,VOLONLY,VOLONLY',
    kinds(result, 0).slice(2).join(','));

  /* The interesting case: record 2 has the same volume index as record 1 and
   * only differs by the flag, so it must be reported as a separate flagged
   * record and must not be merged into the run before it. */
  const recs = result.patternData[0][0].records;
  check('record 2 keeps the same volume index as record 1 but is flagged',
    recs[1].volume === recs[2].volume && recs[2].volumeOnly && !recs[1].volumeOnly,
    recs[1].volByte + ' / ' + recs[2].volByte);
  check('one flagged run of 3 records covering rows 2..15',
    ch0.runs.length === 1 && ch0.runs[0].startRow === 2 &&
    ch0.runs[0].endRow === 15 && ch0.runs[0].records === 3,
    JSON.stringify(ch0.runs));
}

function testNoFade() {
  console.log('retrig_demo_v03.bin (same volumes, explicit notes: no fade)');
  const result = load('retrig_demo_v03.bin');
  check('parses without errors', result.errors.length === 0, result.errors.join(' | '));
  check('zero flagged records overall', result.volumeOnly.totals.flagged === 0,
    String(result.volumeOnly.totals.flagged));
  check('every channel reports no flagged run',
    result.volumeOnly.channels.every(function (c) { return c.runs.length === 0; }),
    JSON.stringify(result.volumeOnly.channels.map(function (c) { return c.runs.length; })));
  check('channel 0 is 4 FULL records',
    summary(result, 0).full === 4 && summary(result, 0).flagged === 0);
}

function testCli() {
  console.log('inspect.js (CLI)');
  const ok = run([path.join(FIX, 'fade_hw_v03.bin')]);
  check('fade_hw reports the VOLONLY records on stdout',
    ok.code === 0 && ok.out.indexOf('VOLONLY') >= 0 &&
    ok.out.indexOf('rows 1..15') >= 0 && ok.out.indexOf('rows 33..63') >= 0,
    'exit ' + ok.code);
  check('the report ends with "errors (0): none"',
    ok.out.indexOf('errors (0): none') >= 0);

  const quiet = run([path.join(FIX, 'retrig_demo_v03.bin'), '--quiet']);
  check('a no-fade file reports "flagged records: none"',
    quiet.code === 0 && quiet.out.indexOf('flagged records: none') >= 0,
    'exit ' + quiet.code);

  const same = run(['--diff', path.join(FIX, 'fade_hw_v03.bin'),
    path.join(FIX, 'fade_hw_v03.bin')]);
  check('diff of a file against itself: exit 0, "identical"',
    same.code === 0 && same.out.indexOf('files are identical') >= 0,
    'exit ' + same.code);

  /* Clear bit 7 of channel 0 record 1 (row 1) and diff again. */
  const bytes = new Uint8Array(fs.readFileSync(path.join(FIX, 'fade_hw_v03.bin')));
  const parsed = parser.parseBin(bytes);
  const offset = parsed.directory[0][0].offset + 4;   /* record 1 */
  const mutated = Buffer.from(bytes);
  mutated[offset + 2] = mutated[offset + 2] & 0x7F;
  const tmp = path.join(os.tmpdir(), 'th3-inspector-mutated-v03.bin');
  fs.writeFileSync(tmp, mutated);

  const changed = run(['--diff', path.join(FIX, 'fade_hw_v03.bin'), tmp]);
  check('a cleared flag makes the diff fail (exit 1)',
    changed.code === 1, 'exit ' + changed.code);
  check('the diff names the record, the row and the flag',
    changed.out.indexOf('ch0 pattern 0 rec  1 (row  1)') >= 0 &&
    changed.out.indexOf('VOLONLY flag cleared') >= 0, changed.out);
  fs.unlinkSync(tmp);

  /* Five cleared flags with --limit 4: the printed lines are truncated, but the
   * summary must still count every difference. */
  const many = Buffer.from(bytes);
  for (let i = 1; i <= 5; i++) {
    const at = parsed.directory[0][0].offset + i * 4;
    many[at + 2] = many[at + 2] & 0x7F;
  }
  const tmpMany = path.join(os.tmpdir(), 'th3-inspector-many-v03.bin');
  fs.writeFileSync(tmpMany, many);
  const cut = run(['--diff', path.join(FIX, 'fade_hw_v03.bin'), tmpMany,
    '--limit', '4']);
  check('a truncated diff still counts every difference',
    cut.code === 1 && cut.out.indexOf('output truncated') >= 0 &&
    cut.out.indexOf('RESULT: 5 difference(s)') >= 0,
    cut.out.split('\n').filter(function (l) { return l.indexOf('RESULT') >= 0; }));
  fs.unlinkSync(tmpMany);

  const junk = path.join(os.tmpdir(), 'th3-inspector-junk.bin');
  fs.writeFileSync(junk, Buffer.alloc(64, 0x11));
  const bad = run([junk]);
  check('a non-TH3 file fails with exit 1 and a magic error',
    bad.code === 1 && bad.out.indexOf('Not a TH3 file') >= 0, 'exit ' + bad.code);
  fs.unlinkSync(junk);

  check('describeByte decodes a cleared and a set flag',
    inspect.describeByte(0x03, 0, 2, 0x8E, 0x0E) === 'VOLONLY flag cleared' &&
    inspect.describeByte(0x03, 0, 2, 0x0E, 0x8E) === 'VOLONLY flag set',
    inspect.describeByte(0x03, 0, 2, 0x8E, 0x0E));
}

/* ------------------------------------------------------------------------- */

function main() {
  const tests = [testFadeHw, testRleEdge, testNoFade, testCli];
  tests.forEach(function (fn) {
    fn();
    console.log('');
  });
  if (FAILS.length) {
    console.log('FAILED: ' + FAILS.length + '/' + checks + ' check(s): ' +
      FAILS.join(', '));
    return 1;
  }
  console.log('all ' + checks + ' inspector checks passed');
  return 0;
}

process.exitCode = main();
