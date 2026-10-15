# Progress — status, gaps, known issues

## What works

- **v0x03** player + exporter: `main.asm` ← `thomsonBin3ch.cpp`
  (3 wavetable channels, volumes, instruments).
- **v0x04** player + exporter: `main_pcm_loop.asm` ← `thomsonBin2ch1pcm.cpp`
  (2 wavetable + 1 PCM/loop/wave channel).
- **v0x05** player + exporter: `main_simple.asm` ← `thomsonBin3chSimple.cpp`
  (3 wavetable channels, no volume, fixed per-channel instrument).
- All three active exporters write the `TH3` magic + correct variant ID
  (`0x03`/`0x04`/`0x05`).
- Common exporter code factored into `thomson/thomsonCommon.{cpp,h}`.
- Run-length pattern compression, pattern dedup, tempo events, order/break
  handling, and automatic song loop are implemented.
- Build tooling wired in `.vscode/tasks.json` (`asm6809`).

## What is missing

- **`tools/validate_bin.py`** — the bin → player router/validator. The old
  `tools/` was removed; it previously held `convert_iff8svx.py`,
  `convert_sample.py`, and `th3-inspector.html`.

## Deprecations

- **`main_pcm.asm`** — superseded by `main_pcm_loop.asm` (variant `0x04`).
  It ignores the channel-2 bit-7 wavetable flag and mis-plays
  wavetable-on-channel-2 songs. Kept for reference only.
- **`thomsonBin.cpp`** (furnace) — legacy "SPEC-010 v0.2" exporter: no `TH3`
  magic, no matching player. Kept for historical reference, scheduled for
  removal.

## Resolved discrepancies

1. `thomsonBin.cpp` wrote no `TH3` magic — **resolved by deprecation** (do
   not migrate; it has no player).
2. Two players declared variant `0x04` — **resolved**: `main_pcm.asm` is
   deprecated and `main_pcm_loop.asm` is the sole `0x04` player.
3. `README.md` described the wrong files/header — **fixed** (variant-aware
   mapping + per-variant header layouts).
4. Sample-directory size mis-documented as 4 bytes — **fixed** in `README.md`
   and in the `main_pcm.asm`/`main_pcm_loop.asm` comments (6 bytes/entry:
   `offset, length, loopStart`).
5. Working-tree inconsistency (deleted players/`.bin`s/`tools/`) — **resolved**;
   the tree is clean and committed.

## Status summary

| Variant | Exporter | Player | State |
|---|---|---|---|
| v0x03 | `thomsonBin3ch.cpp` | `main.asm` | Working |
| v0x04 | `thomsonBin2ch1pcm.cpp` | `main_pcm_loop.asm` | Working (`main_pcm.asm` deprecated) |
| v0x05 | `thomsonBin3chSimple.cpp` | `main_simple.asm` | Working |
| legacy | `thomsonBin.cpp` | — | DEPRECATED: no `TH3` magic, no player |
