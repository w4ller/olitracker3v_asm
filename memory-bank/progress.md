# Progress — status, gaps, known issues

## What works

- **v0x03** player + exporter: `main.asm` / `main_banked.asm` ← `thomsonBin3ch.cpp`
  (3 wavetable channels, volumes, instruments; banked variant available).
- **v0x04** player + exporter: `main_pcm.asm` / `main_pcm_loop.asm` ←
  `thomsonBin2ch1pcm.cpp` (2 wavetable + 1 PCM/loop/wave channel).
- **v0x05** player + exporter: `main_simple.asm` ← `thomsonBin3chSimple.cpp`
  (3 wavetable channels, no volume, fixed per-channel instrument).
- Common exporter code factored into `thomson/thomsonCommon.{cpp,h}`.
- Run-length pattern compression, pattern dedup, tempo events, order/break
  handling, and automatic song loop are implemented.
- Build tooling wired in `.vscode/tasks.json` (`asm6809`).

## What is missing

- **`tools/validate_bin.py`** — the bin → player router/validator. The old
  `tools/` was removed; it previously held `convert_iff8svx.py`,
  `convert_sample.py`, and `th3-inspector.html`.
- A normalized magic + variant-ID scheme across *all* exporters.

## Known issues / discrepancies

1. **`thomsonBin.cpp` writes NO `TH3` magic** (legacy "SPEC-010 v0.2",
   `format_version = 2`, 10-byte header, 5-byte rasterized records, 2 channels).
   It is still registered but has **no player** — the primary exporter/player
   misalignment to fix.
2. **Two players declare variant `0x04`** (`main_pcm.asm` and
   `main_pcm_loop.asm`). `main_pcm.asm` does not implement the channel-2
   wavetable mode (bit 7 of the instrument byte) that `thomsonBin2ch1pcm.cpp`
   emits, so wavetable-on-channel-2 songs mis-play under it (its
   `oliv3_trigWave2` / `oliv3_MainLoopWave` paths are unreachable).
3. **`README.md` describes the wrong files**: it names `main.asm` +
   `thomsonBin3ch.cpp` but documents the v0x04 header/behavior (N,V,I,S;
   channel-2 PCM sample).
4. **Sample-directory size mismatch in docs/comments**: stated as 4 bytes, but
   both the exporter and the players use **6 bytes**
   (`offset, length, loopStart`).
5. **Working-tree inconsistency**: `main.asm`, `main_banked.asm`, `test*.asm`,
   all song `.bin`s and `tools/` are deleted from the working tree but present
   in git `HEAD` (refactor in progress). `main_banked.asm` also has its
   `INCLUDEBIN` commented out.

## Status summary

| Variant | Exporter | Player | State |
|---|---|---|---|
| v0x03 | `thomsonBin3ch.cpp` | `main.asm`, `main_banked.asm` | Working |
| v0x04 | `thomsonBin2ch1pcm.cpp` | `main_pcm.asm`, `main_pcm_loop.asm` | Working, but duplicated player + ch2 wavetable mode gap in `main_pcm.asm` |
| v0x05 | `thomsonBin3chSimple.cpp` | `main_simple.asm` | Working |
| legacy | `thomsonBin.cpp` | — | No TH3 magic, no player |
