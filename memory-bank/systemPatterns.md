# System Patterns — variant map and conventions

## Variant map (discovered from the actual code)

Every TH3 exporter writes a 4-byte header prefix: `'T' 'H' '3'` + one variant
ID byte. Every player skips those 4 bytes (`LEAX 4,X`) and parses the rest by
position. All multi-byte values are **big-endian**.

| Variant ID | Exporter (furnace) | Class | Player (asm) | Header | Record | Summary |
|---|---|---|---|---|---|---|
| `0x03` | `thomsonBin3ch.cpp` | `DivExportThomson3Ch` | `main.asm` | 14 B | 4 B | 3 wavetable ch + volumes + instruments |
| `0x04` | `thomsonBin2ch1pcm.cpp` | `DivExportThomson2ch1pcm` | `main_pcm_loop.asm` | 15 B | 4 B | 2 wavetable + 1 PCM(loop)/wave ch |
| `0x05` | `thomsonBin3chSimple.cpp` | `DivExportThomson3chSimple` | `main_simple.asm` | 12 B | 2 B | 3 wavetable, no volume, fixed instrument |
| *(none)* | `thomsonBin.cpp` | `DivExportThomson` | *(none)* | 10 B | 5 B | **DEPRECATED — writes NO TH3 magic** |

> **Resolved by deprecation:** `thomsonBin.cpp` does **not** write a `TH3`
> magic. It emits a legacy "SPEC-010 v0.2" header whose first byte is
> `format_version = 2`, followed by `rows_total` (BE16), `bpm`,
> `ticks_per_row`, `instruments_count`, `pat_len`, `order_len`,
> `pool_ch1_count`, `pool_ch2_count`. It has no matching player and is now
> **deprecated** (banner + export-time warning) rather than migrated.

## Header layouts

### v0x03 — 14 bytes (`TH3` + 0x03)

| Offset | Size | Field |
|---|---|---|
| 0..2 | 3 | `'T' 'H' '3'` |
| 3 | 1 | variant ID `0x03` |
| 4..5 | 2 | orderCount (BE16) |
| 6 | 1 | patCount0 |
| 7 | 1 | patCount1 |
| 8 | 1 | patCount2 |
| 9 | 1 | N (note count) |
| 10 | 1 | V (volume count) |
| 11 | 1 | I (instrument count) |
| 12..13 | 2 | tempoEventCount (BE16) |

### v0x04 — 15 bytes (`TH3` + 0x04)

| Offset | Size | Field |
|---|---|---|
| 0..2 | 3 | `'T' 'H' '3'` |
| 3 | 1 | variant ID `0x04` |
| 4..5 | 2 | orderCount (BE16) |
| 6..8 | 3 | patCount0..2 |
| 9 | 1 | N (note count) |
| 10 | 1 | V (volume count) |
| 11 | 1 | I (instrument count) |
| 12 | 1 | S (sample count) |
| 13..14 | 2 | tempoEventCount (BE16) |

### v0x05 — 12 bytes (`TH3` + 0x05)

| Offset | Size | Field |
|---|---|---|
| 0..2 | 3 | `'T' 'H' '3'` |
| 3 | 1 | variant ID `0x05` |
| 4..5 | 2 | orderCount (BE16) |
| 6 | 1 | patCount0 |
| 7 | 1 | patCount1 |
| 8 | 1 | patCount2 |
| 9 | 1 | N (note count) |
| 10..11 | 2 | tempoEventCount (BE16) |

## Record layouts (pattern data)

- **v0x03**: 4 bytes = `(noteIdx, insIdx, volIdx, repeat)`. `repeat` is the
  run-length repeat count (RLE of identical rows).
- **v0x04**: 4 bytes.
  - Channels 0/1: `(noteIdx, insIdx, volIdx, repeat)`.
  - Channel 2: `(noteByte, sampleIdx|0x80, volIdx, repeat)` where bit 7 of the
    second byte selects wavetable (`1`) vs PCM sample (`0`). `noteByte` uses
    `0xFF` = keep, `0x60` = note off.

## Volume-only extension (0x03 and 0x04)

Bit 7 of the volume-index byte is the **volume-only** flag on channels 0/1:
the player re-points only the volume-table base (`volBase`) and keeps the
wavetable base, frequency counter and phase accumulator, so a fade does not
re-attack the running note. The flag is **carried across hold rows** (volume
cell, no explicit note/instrument, active note) so the whole fade merges into
one volume-only record; an explicit note (even the same one) clears it and
still retriggers.

- **0x03**: always carried (no variant bump; songs with no fade rows are
  byte-identical). Decoded by `main.asm` (`oliv3_volOnly0/1/2`).
- **0x04**: carried by the exporter on channels 0/1, mirroring 0x03.
  **Channel 2 (PCM) is never flagged**: bit 7 of its volume byte is raw data
  that the player multiplies by 22 to index the volume table, so it must be
  shown unmasked and never interpreted as a flag. Decoded by
  `main_pcm_loop.asm` (`oliv3_volOnly0/1`).
- **v0x05**: 2 bytes = `(noteIdx, repeat)`.

## Section ordering (TH3 formats, after the header)

```
tempo table   tempoEventCount * 4   (absoluteRow BE16, samplesPerRow BE16)
order table   orderCount * 4        (patId0, patId1, patId2, playLength)
directory     (patCount0+patCount1+patCount2) * 3  (dataOffset BE16, physicalLength u8)
pattern data  sum(physicalLength) * recordSize
wavetables    I * 256   (v0x03/v0x04)  or  3 * 256  (v0x05)
freq table    N * 2 (BE16)                     [v0x03/v0x04/v0x05]
PCM freq      N * 4 (incLo,incHi BE16 each)    [v0x04 only]
volume tables V * 22                           [v0x03/v0x04 only]
sample dir    S * 6 (offset BE16, length BE16, loopStart BE16)  [v0x04 only]
sample data   PCM bytes in 0..21 range          [v0x04 only]
```

## Conventions and critical constraints

- **One player per variant.** A new variant is created by **duplicating** an
  existing player file; released players are **never edited in place**.
- **No runtime magic/variant validation.** Players `LEAX 4,X` past the magic and
  trust the data. The `tools/validate_bin.py` validator is the planned router.
- **Frequency tables** share one generator but use per-variant reference points:
  - v0x03: `generateFreqTable(freqTable, 36, 0x0569)`
  - v0x04: `generateFreqTable(freqTable, 36, 0x06BD)`
  - v0x05: `generateFreqTable(freqTable, 36, 0x045C)`
- **Volume table** is a shared 16x22 lookup (`thomson::kVolumeTable`), used only
  by v0x03 and v0x04 (v0x05 has no volume).
- **Wavetable values** must stay in the 0..21 range expected by the volume
  lookup (v0x05 explicitly scales its per-channel waveform to 0..21).
- **Directory offsets** are relative to the file start and are relocated to
  absolute addresses by the player at startup.
- **`thomsonCommon.cpp/h`** factors the shared code (tempo/order/directory/pattern
  writing, volume & freq tables, base exporter class) used by the three TH3
  exporters. Each exporter keeps its own timing calibration and header/record
  encoding.
