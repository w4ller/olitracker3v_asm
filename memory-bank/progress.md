# Progress — status, gaps, known issues

## What works

- **v0x03** player + exporter: `main.asm` ← `thomsonBin3ch.cpp`
  (3 wavetable channels, volumes, instruments).
- **v0x03 volume-only fade — frozen 2026-10-12.** `thomsonBin3ch.cpp` and
  `olitracker core/src/th3.rs` set bit 7 of the `volIdx` byte on fade rows
  (volume, no note/ins) and **carry it across the hold**, so the hold merges into
  the same volume-only record; `main.asm` decodes bit 7 as "volume only" (keeps
  wavetable/frequency/phase, re-points `volBase`). An explicit note clears the
  flag and still retriggers. Container unchanged, songs with no fade rows are
  byte-identical (no variant bump). **DCmoto hardware approved** the behaviour
  and the carry. `oliv3_NextRow`: min **79**, mean **303.5**, worst **518**,
  **54** paths (was 16); per channel full **155** / fade **89** / delta **66**
  (the `BMI` is +3 on the full-record path). Fixtures and tests under
  `tests/`; Rust parity in `core/tests/volume_only.rs`. The same decode path is
  in `main_pcm_loop.asm` ch0/1 (mean **390.5**, worst **653**, 108 paths) and
  `main_pcm_loop_fx06.asm` ch0/1 (full **301** / fade **159**, peeked before the
  note decode so it equals a `0xFE` keep). See `docs/TH3_FORMAT.md` variant 0x03.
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
- **`tools/inspector/inspect.js`** — dependency-free headless CLI over the same
  parser. Single-file report (`--channel N`, `--quiet`) and
  `--diff a.bin b.bin [--limit N]`; for 0x03 it decodes bit 7 of the volume byte
  (`FULL` / `VOLONLY` / `PAUSE`, per-channel runs) and names the differing field
  of every record. Exit codes 0 identical, 1 differences, 2 not inspectable.
  `tools/inspector/test_inspector.js` (37 checks) runs from
  `tests/run_tests.py`; usage in `tests/README.md`.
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

## Lessons

- **Rebuild Furnace before testing an exporter change.** The STEP-1 DCmoto run
  briefly played a stale build, so the bit-7 fade did not appear even though the
  code was correct. Always rebuild `thomsonBin3ch.cpp`, re-export the test song,
  then play; never reuse an older `.bin`.
- **A "measured" overhead is only valid for the exact listing that produced it.**
  Adding the fade path changed the 0x03 mean 294 -> 303.5 (54 paths) and the 0x04
  mean 384 -> 390.5 (108 paths); both are re-derived, never carried over.
- **A stale `/tmp` generator is not a spec.** The STEP-1 demos used a 0xFF square
  (the Furnace fallback) which is *not* DAC-native: the player indexes the
  22-byte volume block with the raw wave byte, so values above 21 read past it.
  The committed generated fixtures use `WAVE_MAX` (21) and an spr with a whole
  BPM (2026 = BPM 46) so the Rust importer can round-trip them.
- **Stale exports are invisible until the bytes are inspected.** The 0x04
  exporter did not carry the volume-only flag, so `provafade_v04.bin` had 30
  fade rows encoded as plain full records (bit 7 clear) and re-attacked on
  every fade step. The old inspector printed `volbyte & 0x0F`, which hid the
  missing flag; the new record table (`volbyte` + `kind`) and `--diff`
  (`VOLONLY flag set / cleared`) surfaced it. Always diff a re-export against
  the previous build and inspect the raw volume byte, not just the masked level.

## Status summary

| Variant | Exporter | Player | State |
|---|---|---|---|
| v0x03 | `thomsonBin3ch.cpp` | `main.asm` | Working |
| v0x04 | `thomsonBin2ch1pcm.cpp` | `main_pcm_loop.asm` | Working |
| v0x05 | `thomsonBin3chSimple.cpp` | `main_simple.asm` | Working |
| v0x06 | `thomsonBin2ch1pcmFx.cpp` | `main_pcm_loop_fx06.asm` | Working (2ch+1pcm with fx; banked fine-pitch table built at runtime, no container change) |
| legacy | `thomsonBin.cpp` | — | DEPRECATED: no `TH3` magic, no player |

## Open diagnosis — post-freeze regressions (2026-12-10)

Full evidence in `memory-bank/regressions-2026-12-10.md`. Diagnosis only: no
player, exporter or project change.

- **Volume-only fade "missing" from the 0x03 export — not an exporter defect.**
  A fresh `export_with_report()` of `provafade.olt` is byte-identical to
  `provafade_v03.bin` (`8e3898e3…`) and sets bit 7 on all 30 fade rows; the flag
  was *invisible* because the inspector printed `volbyte & 0x0F`. Rows 16..31 and
  48..63 carry an explicit `C-4` in the project, so their re-attack is by design.
- **Silence after the rebuild — the `INCLUDEBIN` payload is not a TH3 file.**
  `main.asm` rebuilds byte-identically (`346c178e…`), but `provafade.bin`
  (908 B, untracked) is a section dump: 12-byte non-TH3 prefix + 128 five-byte
  cells + the 256-byte wavetable. The player therefore gets `orderPtr` `$200E`
  (64K wrap), `dirPtr` `$3812` inside its own code, `totalPatSize` 0, `I = 0`
  (wave bases never installed) and 97 samples per row.
- **Nothing validates `INCLUDEBIN` payloads.** Recommended guard: parse every
  payload with `node tools/inspector/inspect.js <file> --quiet` and require
  exit 0 / `errors (0): none`.

