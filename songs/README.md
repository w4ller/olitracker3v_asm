# Test songs

One TH3 song per player variant. Each player embeds its song by default with
`INCLUDEBIN`, so a clean clone of this repository assembles **and plays
something**:

| File | Variant | Player | Source | Size |
|------|---------|--------|--------|------|
| `test_v03.bin` | `0x03` | `main.asm` | `src/test_v03.olt` | 1337 B |
| `test_v04.bin` | `0x04` | `main_pcm_loop.asm` | `src/test_v04.olt` | 1262 B |
| `test_v05.bin` | `0x05` | `main_simple.asm` | `src/test_v05.olt` | 907 B |
| `test_v06_fx.bin` | `0x06` | `main_pcm_loop_fx06.asm` | none (see below) | 3829 B |

The three generated songs are one 64-row pattern per channel at 120 BPM
(`rows_per_beat 4`), an 8-second loop each, so the whole variant surface is heard
in a few seconds; `test_v06_fx.bin` is the fx song as it was written (12 orders
of 64 rows).

What each song exercises:

- **`test_v03`** - three wavetable channels: a square melody that fades from
  level 15 to 0 with volume-only records (bit 7 of the volume byte, so no
  re-attack), a saw bass, and a triangle pad stepped down the volume column
  (`15 -> 12 -> 8 -> 5`). Covers 3 audible channels *and* volume variation.
- **`test_v04`** - the melody and a bass fade on channels 0/1 (the only two the
  0x04 player flags), plus a PCM channel 2 that plays a one-shot sample, then a
  **looped** sample (`loopStart = 0`; `0xFFFF` would mean one-shot), and ends
  with a note-off.
- **`test_v05`** - one fixed instrument per channel (square / saw / triangle),
  selected by the first cell of each channel because the 0x05 record has no
  instrument column; the three 256-byte blocks are all distinct.
- **`test_v06_fx`** - the experimental fx player's own song: 12 orders of 64
  rows, 97 note indices, two wavetables, one PCM sample and effect rows
  (arpeggio, slide, volume fade) at 591 samples/row. 3829 bytes, i.e. 11 bytes
  inside its `$3100..$3FFF` window; the previously referenced `progidi.bin`
  (7202 bytes) does not fit.

## Why these files are committed

`INCLUDEBIN` needs a real file. Before this directory existed a fresh clone
could not assemble any of the four players, and two of the referenced files had
never existed at all. One song per variant makes the players buildable from a
clean checkout and gives both repositories a shared artefact to test against.

## The contract: `manifest.txt`

`songs/manifest.txt` is the plain-text contract, one block per song. It records
the variant byte, the embedding player, the exact size, the SHA-256, the
expected round-trip verdict and the importer warnings that are expected:

- `tests/run_tests.py` (this repository) checks size, SHA-256, the `TH3` magic
  and variant byte, that the player's `INCLUDEBIN` really points at the
  committed file, and that every player still assembles with `asm6809` and ends
  with its song bytes.
- `core/tests/songs_conformance.rs` (`olitracker`) checks that the Rust importer
  reads each song with `RoundTrip::Identical`, that `th3::export` of the
  imported song equals the file byte for byte, and that no warning outside the
  manifest's allow-list appears. It finds this directory through
  `OLITRACKER_SONGS_DIR`, else as a sibling checkout, and skips cleanly when
  neither exists.

Variant `0x06` is deliberately outside the Rust matrix: `olitracker-core` has no
0x06 exporter or importer, so `test_v06_fx.bin` is covered here only (size,
header, player build, inspector) and marked `round_trip unchecked`.

## How the 0x03/0x04/0x05 binaries are built

The `.olt` sources under `src/` are the readable sources and the canonical form
of the files (loading and saving one rewrites exactly the same text). Build the
binaries from the `olitracker` checkout:

```sh
cargo run -p olitracker-core --example export_olt -- \
    ../olitracker3v_asm/songs/src/test_v03.olt \
    ../olitracker3v_asm/songs/src/test_v04.olt \
    ../olitracker3v_asm/songs/src/test_v05.olt \
    --out ../olitracker3v_asm/songs
```

`export_olt` writes `<stem>.bin`, imports what it wrote and **fails** unless the
imported song re-exports to the same bytes, so a song that cannot be
round-tripped cannot enter this directory. Refresh the `size` and `sha256`
entries of `manifest.txt` afterwards; the tests fail on the drift.

`test_v06_fx.bin` does not come from the Rust exporter (no 0x06 support): it is
checked in unchanged from the experimental fx workflow.

## Local songs (never committed)

`songs_local/` is git-ignored. Drop a song there and build with `LOCAL_SONG`
defined to embed it instead of the committed test song:

| Player | Local file |
|--------|------------|
| `main.asm` | `songs_local/main.bin` |
| `main_pcm_loop.asm` | `songs_local/main_pcm_loop.bin` |
| `main_simple.asm` | `songs_local/main_simple.bin` |
| `main_pcm_loop_fx06.asm` | `songs_local/main_pcm_loop_fx06.bin` |

```sh
asm6809 -d LOCAL_SONG=1 main.asm -o main.bin            # asm6809 (VS Code task)
lwasm --6809 --raw -DLOCAL_SONG=1 -o main.bin main.asm   # LWTools
```

Without the define (`asm6809` treats it as 0) the build always uses `songs/`,
so the default image stays reproducible from a clean clone.

## Known preview limitation

The Rust engine preview does not implement the PCM loop yet (`core/src/engine.rs`
carries a `TODO(loop)`): a looped 0x04 sample sustains on the player but only its
first pass is heard in the preview. The exported bytes are unaffected.
