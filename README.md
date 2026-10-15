# Thomson 3-Channel Wavetable Player

A 3-channel software-synthesized music player for the **Thomson MO6** and
**Olivetti PC128** (Motorola 6809, 1 MHz), paired with a custom export module
for the [Furnace](https://github.com/tildearrow/furnace) tracker that converts
a song into the compact binary `TH3` format played back by the assembly
routine.

The project contains two components:

| File | Role |
|------|------| 
| `main.asm` | 6809 assembly player (the "runtime") |
| `thomsonBin3ch.cpp` | Furnace ROM-export module that produces the song binary |

## How it works

### The player (`main.asm`)

- Written in 6809 assembly, loaded at `$3000`, with direct page at `$4000`
  and song data included at `$6000` via `INCLUDEBIN`.
- Drives the built-in 6-bit DAC through ports `$A7CD` (data) and `$A7CF`
  (control), mixing two wavetable channels plus one PCM sample channel in
  software.
- Channels 0 and 1 use a 16-bit phase accumulator stepping through a 256-byte
  wavetable; the fetched sample is then scaled through a per-volume lookup
  table before being summed into the output sample.
- Channel 2 uses a 32-bit phase accumulator stepping through a PCM sample
  buffer (up to 65535 bytes); the fetched byte is scaled through the same
  per-volume lookup table, with a constant-cycle bounds check that outputs
  silence once the sample has played through.
- The main loop costs a fixed number of cycles per iteration, so one
  iteration equals one output sample (~7.9 kHz effective rate). A row lasts
  `samplesPerRow` iterations, which is how tempo is realized.
- Supports per-row **tempo events** (absolute row → new samplesPerRow),
  pattern **order list** with per-order play length, pattern **break**
  handling, and automatic song looping.
- Patterns are stored compressed: each record is 4 bytes
  (`noteIndex, instrument, volumeIndex, repeatCount`), where `repeatCount`
  encodes run-length repetition of identical rows.

### The exporter (`thomsonBin3ch.cpp`)

A Furnace export module (`DivExportThomson3Ch`) that emits `thomson3ch.bin`:

- Scans all subsongs and collects only the notes, volumes and instruments
  actually used, building minimal lookup tables.
- Channels 0/1 instruments must be **AMIGA / wavetable-synth** type; the first
  wavetable (`wave1`) is exported as a 256-byte waveform (padded with `0x80`).
- Channel 2 uses **AMIGA / sample** instruments; 8-bit PCM samples are exported
  (converted to the 0–21 range) with a per-sample directory of offsets/lengths.
- Notes are mapped to indices 0–95 (Furnace notes 60–155); `96` is the
  pause/note-off value. Volumes are quantized to 16 levels.
- Supported effects: `0Dxx` (pattern break) and `F0xx` on channel 0
  (set BPM → generates a tempo event).
- `samplesPerRow` is derived from BPM using the measured loop cost
  (127 cycles/iteration, 382 cycles overhead, 0.79 compensation factor).
- Identical consecutive rows are run-length compressed into the
  `repeatCount` byte, and identical patterns shared across orders are
  deduplicated per channel.

## TH3 binary format

All 16-bit values are big-endian.

| Offset | Size | Content |
|--------|------|---------|
| 0 | 4 | Magic `"TH3"` + version byte (`0x04`) |
| 4 | 2 | Order count |
| 6 | 3 | Pattern count for channels 0, 1, 2 |
| 9 | 4 | `N` = note count, `V` = volume count, `I` = instrument count, `S` = sample count |
| 13 | 2 | Tempo event count |
| 15 | … | Tempo table: 4 bytes/event (`absoluteRow`, `samplesPerRow`) |
| … | … | Order table: 4 bytes/order (`patId0`, `patId1`, `patId2`, `playLength`) |
| … | … | Pattern directory: 3 bytes/entry (`dataOffset` word, `physicalLength` byte) |
| … | … | Pattern data: 4 bytes/record (`note`, `instrument`/`sample`, `volume`, `repeatCount`) |
| … | … | Wavetables: `I` × 256 bytes |
| … | … | Wavetable frequency table: `N` × 2 bytes (16-bit phase increments) |
| … | … | PCM frequency table: `N` × 4 bytes (32-bit `incLo`,`incHi`) |
| … | … | Volume tables: `V` × 22 bytes |
| … | … | Sample directory: `S` × 4 bytes (`dataOffset`, `length`) |
| … | … | Sample data: PCM bytes in the 0–21 range |

Directory offsets are relative to the start of song data and are relocated
to absolute addresses by the player at startup.

## Building

1. In Furnace, compose using 3 channels and AMIGA/wavetable instruments,
   then export with the Thomson 3ch module to obtain the song binary.
2. Place the binary next to `main.asm` and update the filename in:
   ```asm
   SONGDATA:
           INCLUDEBIN "barbarianintro0.6.bin"
   ```
3. Assemble with [LWTools](http://www.lwtools.ca/) (`lwasm`), e.g.:
   ```
   lwasm --6809 --raw -o player.bin main.asm
   ```
4. Run on real hardware or in the [DCmoto](http://dcmoto.free.fr/) emulator
   (MO6 / PC128 mode), jumping to the entry point at `$3000`.

## Limitations

- Exactly 3 channels; extra Furnace channels are ignored.
- Only the first effect column is considered, and only `0Dxx`/`F0xx`.
- Wavetable sample values must stay within the 0–21 range expected by the
  volume lookup tables.
- Playback is cycle-counted for 1 MHz 6809 timing; other clock speeds will
  detune tempo and pitch.