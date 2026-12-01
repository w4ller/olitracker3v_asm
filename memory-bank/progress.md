# Progress — status, gaps, known issues

## What works

- **v0x03** player + exporter: `main.asm` ← `thomsonBin3ch.cpp`
  (3 wavetable channels, volumes, instruments).
- **v0x04** player + exporter: `main_pcm_loop.asm` ← `thomsonBin2ch1pcm.cpp`
  (2 wavetable + 1 PCM/loop/wave channel).
- **v0x05** player + exporter: `main_simple.asm` ← `thomsonBin3chSimple.cpp`
  (3 wavetable channels, no volume, fixed per-channel instrument).
- **v0x06** (experimental) player + exporter: `main_pcm_loop_fx06.asm`
  ← `thomsonBin2ch1pcmFx.cpp` (v0x04 + 6-byte fx records, 6 ticks per row,
  arpeggio / slide up / slide down on ch0–1 **and on channel 2 when it plays a
  shared wavetable**; channel 2 PCM-sample records still ignore fx).
  `oliv3_ProcessTick` is **isochronous at 311 cycles** on every path
  (102 per channel block × 3 + RTS 5), enforced by NOP padding on the cheaper
  paths and checked by `tools/check_cycles_fx06.js` (static, 216 complete
  listing paths) and `tools/emulate_fx06.js` (executes the assembled bytes, 7248
  tick runs + 20 machine-code `oliv3_NextRow` record tests, a continuous
  arp<->slide hand-off, the startup builder through the banked window and the
  closed-gate fail-safe pass, model cross-check on all three blocks; negative
  control: `--expect 209` fails in both tools).
  Timing: `C_LOOP = 200`,
  `C_ROW = 6*311 + 5*61 + 77 + 191 = 2439` (provisional: the 191 term is a
  placeholder, and the measured `oliv3_NextRow` alone is 483..783 cycles).
- All three active exporters write the `TH3` magic + correct variant ID
  (`0x03`/`0x04`/`0x05`).
- Common exporter code factored into `thomson/thomsonCommon.{cpp,h}`.
- Run-length pattern compression, pattern dedup, tempo events, order/break
  handling, and automatic song loop are implemented.
- **`tools/inspector/`** — dependency-free single-page `.bin` inspector
  (`index.html` + `manifest.js` + `parser.js` + `style.css`). Classic scripts
  (no ES modules) so it works over `file://`; per-variant parsers
  (`parseV03`/`parseV04`/`parseV05`), drag & drop, header/directory/pattern
  views, wavetable & sample canvases, and a section-highlighted hex dump.
  Synthetic fixtures: `tools/inspector/testdata/sample-v0{3,4,5}.bin`
  (329 / 360 / 809 bytes).
- Build tooling wired in `.vscode/tasks.json` (`asm6809`).

## What is missing

- **`tools/validate_bin.py`** — the bin → player router/validator. Still
  missing (the inspector only reports structure; it does not select a player).
  The old `tools/` previously held `convert_iff8svx.py`, `convert_sample.py`,
  and `th3-inspector.html`; the inspector now lives at `tools/inspector/`.

## Deprecations / removals

- **`main_pcm.asm`** — **removed** (obsolete). It ignored the channel-2 bit-7
  wavetable flag and mis-played wavetable-on-channel-2 songs; superseded by
  `main_pcm_loop.asm`, the sole variant-`0x04` player.
- **`thomsonBin.cpp`** (furnace) — legacy "SPEC-010 v0.2" exporter: no `TH3`
  magic, no matching player. Kept for historical reference, scheduled for
  removal.

## Resolved discrepancies

1. `thomsonBin.cpp` wrote no `TH3` magic — **resolved by deprecation** (do
   not migrate; it has no player).
2. Two players declared variant `0x04` — **resolved**: `main_pcm.asm` was
   removed; `main_pcm_loop.asm` is the sole `0x04` player.
3. `README.md` described the wrong files/header — **fixed** (variant-aware
   mapping + per-variant header layouts).
4. Sample-directory size mis-documented as 4 bytes — **fixed** in `README.md`
   and in the `main_pcm_loop.asm` comments (6 bytes/entry:
   `offset, length, loopStart`).
5. Working-tree inconsistency (deleted players/`.bin`s/`tools/`) — **resolved**;
   the tree is clean and committed.
6. **Inspector false positive on real files** — `tools/inspector/parser.js`
   flagged every `repeat = 0` pattern record as "the player would never
   advance". That was backwards: in `oliv3_NextRow`, `repeatCnt == 0` means
   "read the next record now", so `repeat = 0` is the **normal one-row case**
   and a record spans `repeat + 1` rows (`repeat = N` holds the note for N
   extra rows). The bogus error was removed, `totalRows` now uses
   `repeat + 1`, and each pattern reports `avgRepeat` / `maxRepeat` as
   information only. No warning is emitted for large repeats: a sustained
   note with `repeat = 255` is valid, and the directory stores no
   per-pattern row target to compare against.

## Status summary

| Variant | Exporter | Player | State |
|---|---|---|---|
| v0x03 | `thomsonBin3ch.cpp` | `main.asm` | Working |
| v0x04 | `thomsonBin2ch1pcm.cpp` | `main_pcm_loop.asm` | Working |
| v0x05 | `thomsonBin3chSimple.cpp` | `main_simple.asm` | Working |
| v0x06 | `thomsonBin2ch1pcmFx.cpp` | `main_pcm_loop_fx06.asm` | Working (2ch+1pcm with fx; banked fine-pitch table built at runtime, no container change) |
| legacy | `thomsonBin.cpp` | — | DEPRECATED: no `TH3` magic, no player |
