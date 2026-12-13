# Thomson 3-Channel Wavetable Player

A 3-channel software-synthesized music player for the **Thomson MO6** and
**Olivetti PC128** (Motorola 6809, 1 MHz), paired with a custom export module
for the [Furnace](https://github.com/tildearrow/furnace) tracker that converts
a song into the compact binary `TH3` format played back by the assembly
routine.

The project contains three player/exporter variants, each identified by a
variant-ID byte in the binary header:

| Exporter (Furnace) | Player (6809 assembly) | Variant | Header size |
|--------------------|------------------------|---------|-------------|
| `thomsonBin3ch.cpp` | `main.asm` | `0x03` | 14 bytes |
| `thomsonBin2ch1pcm.cpp` | `main_pcm_loop.asm` | `0x04` | 15 bytes |
| `thomsonBin3chSimple.cpp` | `main_simple.asm` | `0x05` | 12 bytes |

Deprecated (kept for reference, do not use for new work):

| File | Role | Superseded by |
|------|------|---------------|
| `thomsonBin.cpp` (Furnace) | legacy exporter | — (legacy "SPEC-010 v0.2", no `TH3` magic, no player) |

## How it works

### The players (6809 assembly)

- Written in 6809 assembly; each player has its own base address (`main.asm`
  at `$3000`, `main_pcm_loop.asm` at `$2100`) with song data appended via
  `INCLUDEBIN`.
- Drives the built-in 6-bit DAC through ports `$A7CD` (data) and `$A7CF`
  (control), mixing up to three channels in software.
- Wavetable channels use a phase accumulator stepping through a 256-byte
  wavetable; the fetched sample is scaled through a per-volume lookup table
  before being summed into the output sample.
- The main loop costs a fixed number of cycles per iteration, so one
  iteration equals one output sample. A row lasts `samplesPerRow`
  iterations, which is how tempo is realized.
- Supports per-row **tempo events** (absolute row → new samplesPerRow),
  pattern **order list** with per-order play length, pattern **break**
  handling, and automatic song looping.
- Patterns are stored compressed: a record holds
  (`noteIndex, instrument, volumeIndex, repeatCount`) — 4 bytes for
  `0x03`/`0x04`, 2 bytes for `0x05` — where `repeatCount` encodes
  run-length repetition of identical rows.

Variant-specific behaviour:

- **`0x03` — `main.asm`:** three wavetable channels.
- **`0x04` — `main_pcm_loop.asm`:** two wavetable channels plus one channel
  that plays either a PCM sample buffer (32-bit phase accumulator, up to
  65535 bytes) or a wavetable, selected by bit 7 of the instrument byte. The
  PCM path uses a constant-cycle bounds check that outputs silence once the
  sample has played through.
- **`0x05` — `main_simple.asm`:** three wavetable channels, no volume, one
  fixed instrument per channel.

### The exporters (Furnace)

Furnace ROM-export modules (one per variant) that emit the song binary:

- Scan all subsongs and collect only the notes, volumes and instruments
  actually used, building minimal lookup tables.
- Wavetable instruments must be **AMIGA / wavetable-synth** type; the first
  wavetable (`wave1`) is exported as a 256-byte waveform (padded with `0x80`).
- For `0x04`, channel 2 uses **AMIGA / sample** instruments; 8-bit PCM samples
  are exported (converted to the 0–21 range) with a per-sample directory of
  offsets/lengths/loop points. Bit 7 of the channel-2 instrument byte selects
  wavetable (`1`) vs PCM sample (`0`).
- Notes are mapped to indices 0–95 (Furnace notes 60–155); `96` is the
  pause/note-off value. Volumes are quantized to 16 levels (`0x03`/`0x04`).
- Supported effects: `0Dxx` (pattern break) and `F0xx` on channel 0
  (set BPM → generates a tempo event).
- `samplesPerRow` is derived from BPM using a per-variant measured loop cost.
- Identical consecutive rows are run-length compressed into the
  `repeatCount` byte, and identical patterns shared across orders are
  deduplicated per channel.
- Shared machinery lives in `thomson/thomsonCommon.{cpp,h}`. The legacy
  `thomsonBin.cpp` (no `TH3` magic, "SPEC-010 v0.2") is deprecated and kept
  only for reference.

## TH3 binary format

All 16-bit values are big-endian. Every file starts with the 4-byte magic
`'T' 'H' '3'` followed by a variant-ID byte:

| Variant ID | Exporter | Player | Header size |
|------------|----------|--------|-------------|
| `0x03` | `thomsonBin3ch.cpp` | `main.asm` | 14 bytes |
| `0x04` | `thomsonBin2ch1pcm.cpp` | `main_pcm_loop.asm` | 15 bytes |
| `0x05` | `thomsonBin3chSimple.cpp` | `main_simple.asm` | 12 bytes |

### Header layouts

`0x03` (14 bytes):

| Offset | Size | Content |
|--------|------|---------|
| 0 | 3 | Magic `"TH3"` |
| 3 | 1 | Variant ID `0x03` |
| 4 | 2 | Order count |
| 6 | 3 | Pattern count for channels 0, 1, 2 |
| 9 | 1 | `N` = note count |
| 10 | 1 | `V` = volume count |
| 11 | 1 | `I` = instrument count |
| 12 | 2 | Tempo event count |

`0x04` (15 bytes):

| Offset | Size | Content |
|--------|------|---------|
| 0 | 3 | Magic `"TH3"` |
| 3 | 1 | Variant ID `0x04` |
| 4 | 2 | Order count |
| 6 | 3 | Pattern count for channels 0, 1, 2 |
| 9 | 1 | `N` = note count |
| 10 | 1 | `V` = volume count |
| 11 | 1 | `I` = instrument count |
| 12 | 1 | `S` = sample count |
| 13 | 2 | Tempo event count |

`0x05` (12 bytes):

| Offset | Size | Content |
|--------|------|---------|
| 0 | 3 | Magic `"TH3"` |
| 3 | 1 | Variant ID `0x05` |
| 4 | 2 | Order count |
| 6 | 3 | Pattern count for channels 0, 1, 2 |
| 9 | 1 | `N` = note count |
| 10 | 2 | Tempo event count |

### Sections (after the header, in order)

| Content | Size |
|---------|------|
| Tempo table | `tempoEventCount` × 4 (`absoluteRow`, `samplesPerRow`) |
| Order table | `orderCount` × 4 (`patId0`, `patId1`, `patId2`, `playLength`) |
| Pattern directory | `(patCount0+patCount1+patCount2)` × 3 (`dataOffset` word, `physicalLength` byte) |
| Pattern data | 4 bytes/record for `0x03`/`0x04`, 2 bytes/record for `0x05` |
| Wavetables | `I` × 256 bytes (`0x03`/`0x04`) or 3 × 256 bytes (`0x05`) |
| Wavetable frequency table | `N` × 2 bytes (16-bit phase increments) |
| PCM frequency table | `N` × 4 bytes (32-bit `incLo`,`incHi`) — `0x04` only |
| Volume tables | `V` × 22 bytes — `0x03`/`0x04` only |
| Sample directory | `S` × 6 bytes (`dataOffset`, `length`, `loopStart`) — `0x04` only |
| Sample data | PCM bytes in the 0–21 range — `0x04` only |

Directory offsets are relative to the start of song data and are relocated
to absolute addresses by the player at startup.

## Building

1. Every player already embeds a working test song, so a clean clone builds
   and plays something (see [`songs/README.md`](songs/README.md) for what each
   test song covers):
   ```
   asm6809 main.asm -o main.bin                    # or the VS Code build task
   asm6809 main_pcm_loop.asm -o main_pcm_loop.bin
   asm6809 main_simple.asm -o main_simple.bin
   asm6809 main_pcm_loop_fx06.asm -o main_pcm_loop_fx06.bin
   ```
2. To play your own song, export it with the Furnace exporter matching your
   player (`thomsonBin3ch` → `main.asm`, `thomsonBin2ch1pcm` →
   `main_pcm_loop.asm`, `thomsonBin3chSimple` → `main_simple.asm`) and either
   point the player's `INCLUDEBIN` at it, or keep the tree clean: drop the
   `.bin` into `songs_local/<player>.bin` (git-ignored) and define
   `LOCAL_SONG`:
   ```
   asm6809 -d LOCAL_SONG=1 main.asm -o main.bin    # embeds songs_local/main.bin
   ```
   Without the define the build always embeds the committed test song in
   `songs/`, so the default image stays reproducible.
3. The VS Code build task uses `asm6809`, which is also what the test suite
   builds with. With [LWTools](http://www.lwtools.ca/) (`lwasm`) define the
   conditional explicitly: an undefined symbol in an `IF` is an error there
   (asm6809 treats it as 0).
   ```
   lwasm --6809 --raw -DLOCAL_SONG=0 -o player.bin main.asm
   lwasm --6809 --raw -DLOCAL_SONG=1 -o player.bin main.asm   # local song
   ```
   The players place sections at several `ORG`s (code, tables, song data), and
   `lwasm --raw` only emits a contiguous range, so use `asm6809` for a full
   image.
4. Run on real hardware or in the [DCmoto](http://dcmoto.free.fr/) emulator
   (MO6 / PC128 mode), jumping to the entry point (`$3000` for `main.asm`,
   `$2100` for `main_pcm_loop.asm`).

## Limitations

- Exactly 3 channels; extra Furnace channels are ignored.
- Only the first effect column is considered, and only `0Dxx`/`F0xx`.
- Wavetable sample values must stay within the 0–21 range expected by the
  volume lookup tables.
- Playback is cycle-counted for 1 MHz 6809 timing; other clock speeds will
  detune tempo and pitch.