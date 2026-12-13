# TH3 v0x03 fixtures - volume-only ("fade without retrigger") rows

Bit 7 of the volume-index byte of a 4-byte pattern record is the **volume-only**
flag. When set, the player re-points the volume table base and leaves the
wavetable base, the frequency counter and the phase accumulator untouched, so a
running note fades without re-attacking. The flag is *carried* on the following
hold rows so the whole fade stays one RLE run; without that carry the first hold
row would look like an ordinary record and re-attack mid-fade.

`volIdx` is 0..15, so bit 7 was free. A song with no fade rows emits exactly the
same bytes as before: the flag is only set after a fade row has started a run,
which is why the format keeps variant `0x03` (no version bump).

These fixtures are the frozen reference set. `tests/run_tests.py` checks their
bytes; `olitracker/core/tests/volume_only.rs` runs the same fixtures through the
Rust importer, exporter and player.

## Fixtures

| File | Size | What it is |
|------|------|------------|
| `fade_demo_v03.bin` | 403 B | Furnace export of a 32-row single-note song: volume 15, 10, 5, 0, each held 8 rows. Records 2-4 carry the flag, so the note fades 15 -> 10 -> 5 -> 0 **without re-attacking**. |
| `retrig_demo_v03.bin` | 337 B | Same four 8-row steps but the note is written on every step: four **unflagged** records, so it re-attacks at each step. A/B against `fade_demo_v03.bin`. |
| `fade_hw_v03.bin` | 843 B | The real-hardware (DCmoto) test pattern, 64 rows, one channel. |
| `rle_edge_v03.bin` | 385 B | Record-boundary edge cases for the flag (see below). |

All four use one instrument, a full-scale square wave stored at the DAC-native
height (`0..=21`, `WAVE_MAX`): the player indexes the 22-byte volume block with
the raw wave byte, so values above 21 would read past it. The two `*_demo_*`
files come from the Furnace exporter (whose 0xFF/0x00 fallback olitracker clamps
to 21 on import) at samples-per-row 2000; the two generated files use 2026,
which is the frozen Legacy value for BPM 46, so the Rust importer can recover
the tempo and re-export them byte-identically.

### `fade_hw_v03.bin` - expected behaviour

Single channel, instrument 0 (square), note 48 = `C-4`:

| Rows | Content | What must be heard |
|------|---------|--------------------|
| 0 | `C-4`, volume `FF` | one attack |
| 1-15 | volume-only, one step per row `E,D,...,0` | smooth fade, **no re-attack** |
| 16-31 | `C-4` written on **every** row, volume `F,E,...,0` | **16 re-attacks**, one per row |
| 32 | `C-4`, volume `FF` | one attack |
| 33-47 | volume-only, one step per row `E,D,...,0` | smooth fade, **no re-attack** |
| 48-63 | empty | silence held; the flag carries, so **no re-attack** |

The last record starts at row 47 and covers rows 47-63 (`repeat = 16`). There
is no record boundary inside the hold, so the player never leaves the
volume-only path: a held note cannot re-attack.

### `rle_edge_v03.bin` - expected record boundaries

| Row | Cell | Expected record |
|-----|------|-----------------|
| 0 | `C-4`, vol 15 | full, `vol = 0x02` |
| 1 | `C-4`, vol 15 | **new** full record, same payload (`explicit note` always opens a record) |
| 2 | vol 15 only | **new** flagged record, `vol = 0x82`: differs from row 1 by the flag alone, so it must **not** merge |
| 3 | vol 14 only | **new** flagged record `0x81` (different volume) |
| 4 | vol 13 only | **new** flagged record `0x80` (different volume) |
| 5-15 | empty | carried flag, merge into row 4's run (`repeat = 11`) |

## Running

```sh
python3 tests/run_tests.py                       # fixture bytes
python3 tools/gen_th3_v03.py --check tests/fixtures   # generator vs bytes
```

## Inspector

`tools/inspector/` decodes the volume byte instead of showing it raw. Open
`tools/inspector/index.html` in a browser for the interactive view, or use the
headless CLI (same parser, so the two cannot disagree):

```sh
node tools/inspector/inspect.js tests/fixtures/fade_hw_v03.bin
node tools/inspector/inspect.js tests/fixtures/fade_hw_v03.bin --quiet
node tools/inspector/inspect.js --diff a.bin b.bin        # record by record
node tools/inspector/test_inspector.js                   # inspector tests
```

Every 0x03 record is printed with its **row** (first row it covers), its
**kind**, the raw **vol byte**, the masked **vol** (0..15), the **repeat** and
the **rows** it spans:

| Kind | Meaning |
|------|---------|
| `FULL` | the record loads a note: wavetable/frequency/phase reset, i.e. an attack |
| `VOLONLY` | bit 7 set: the player re-points the volume base only, no attack |
| `PAUSE` | the note index resolves to frequency 0 (the exporter always appends it) |

Bit 7 is the only defined flag bit; bits 6..4 must read 0 and are reported as a
warning if they do not. A per-channel summary counts FULL / VOLONLY / PAUSE and
lists every **flagged run** as `rows a..b (N rows, M records) vol X → Y`, which
shows the hold-row propagation: in `fade_hw_v03.bin` channel 0 is
`rows 1..15` and `rows 33..63` (the second run is 31 rows in 15 records because
the trailing hold is inside the last record).

`--diff` compares two files field by field (header, tempo, orders, directory)
and then record by record, decoding the byte that differs (`VOLONLY flag
cleared`, `volume 14 → 13`, …). Exit code 0 means identical, 1 means
differences, 2 means a file is not inspectable.

`tests/run_tests.py` runs `tools/inspector/test_inspector.js` (skipped when
`node` is absent), so the inspector is covered by the same single command as
the fixtures.

`fade_demo_v03.bin` and `retrig_demo_v03.bin` are Furnace output (built with the
bit-7 patch in `thomsonBin3ch.cpp`); the other two are generated by
`tools/gen_th3_v03.py`, which mirrors the same encode rule. `--check` fails if a
generated fixture is stale, so the committed binaries cannot drift from the
model.

The Rust test suite keeps a copy of the same four files under
`olitracker/core/tests/fixtures/` (cargo tests do not read across checkouts).
`tests/run_tests.py` compares the two directories whenever the sibling checkout
is present, so the copies cannot silently diverge.

## v0x04 fixtures (2 wavetable channels + 1 PCM channel)

`tools/inspector/fixtures/` holds the 0x04 reference set. It lives next to the
inspector instead of in `tests/fixtures/` so the mirrored 0x03 set above stays
untouched (the Rust checkout compares that directory entry by entry). Both files
are written by `tools/gen_th3_v04.py`, which mirrors
`furnace .../thomson/thomsonBin2ch1pcm.cpp` and `olitracker
core/src/th3.rs` (`scan_v04` / `encode_pattern_v04` / `compress_pattern`).

| File | Size | What it is |
|------|------|------------|
| `fade_hw_v04.bin` | 894 B | The `fade_hw_v03.bin` song re-exported as 0x04, **with** the bit-7 extension on channels 0/1 (30 flagged records, the same two runs `rows 1..15` and `rows 33..63`) and a 2-record PCM channel using the generated 32-byte one-shot sample. |
| `plain_v04.bin` | 894 B | The same file with every flag cleared: what both 0x04 exporters write today, i.e. 48 FULL records and no fade at all. |

The two files differ **only** in bit 7 of the volume byte of the 30 flagged
records, so `--diff plain_v04.bin fade_hw_v04.bin` reports 30 `VOLONLY flag set`
differences (`30 difference(s)` in total) and nothing else.

`python3 tools/gen_th3_v04.py --check tools/inspector/fixtures` verifies the
committed bytes; `tests/run_tests.py` runs it and also checks the `TH3\x04`
magic.

### Reading a 0x04 file

- **Channels 0/1** are decoded exactly like 0x03: bit 7 of the volume byte is the
  volume-only flag, the low nibble is the volume index, bits 6..4 must read 0.
  `main_pcm_loop.asm` tests bit 7 before it resolves the volume pointer, so the
  same `FULL` / `VOLONLY` / `PAUSE` classification and the same flagged-run
  report apply.
- **Channel 2 is PCM** and has *no* volume-only bit: the player multiplies the
  raw volume byte by 22 to index the volume table, so the inspector reports the
  record as `PCM`, shows the byte unmasked (`!` marks the high nibble) and
  classifies every record as PCM instead of FULL / VOLONLY / PAUSE. Its records
  are `(noteByte, sampleByte, volIdx, repeat)` where `0xFF` = keep the running
  note, `0x60` = note off, and bit 7 of the second byte selects a wavetable
  (`1`) or a PCM sample index (`0`).
- The aux blocks on top of the 0x03 layout are `pcmFreqTable` (16.16 increment,
  low word first), `sampleDir` (offset / length / loopStart, `0xFFFF` = one
  shot) and `sampleData`.

Known cross-variant calibrations (they are not defects): the frequency
reference is `0x0569` for 0x03 and `0x06BD` for 0x04, and the PCM player's row
budget is 622 samples/row against the wavetable player's 775, so
`--diff provafade_v03.bin provafade_v04.bin` reports a tempo difference and the
PCM channel while the 30 wavetable fade records differ only by their flag bit.

## Committed test songs (`songs/`)

`songs/` holds one listenable, round-trippable TH3 song per player variant
(`test_v03.bin`, `test_v04.bin`, `test_v05.bin`, `test_v06_fx.bin`) plus their
`.olt` sources under `songs/src/`. Every player embeds its song with
`INCLUDEBIN`, so a clean clone assembles without any external file.
`songs/README.md` explains what each song exercises and how to rebuild it.

`songs/manifest.txt` is the contract, and `tests/run_tests.py` enforces it here:

- one `[song <file>]` block per song: variant byte, embedding player, `.olt`
  source, exact size and SHA-256;
- `test_songs_manifest` checks the `TH3` magic and variant byte, the size, the
  SHA-256, that the source exists, that the player's `INCLUDEBIN` really points
  at `songs/<file>`, and that no stray `.bin` sits in `songs/`;
- `test_players_assemble` assembles all four players with `asm6809` (skipped
  when the tool is absent) and checks that each image *ends* with its song
  bytes, i.e. that the `INCLUDEBIN` really lands at `SONGDATA`.

The round-trip verdict (`RoundTrip::Identical`, i.e. re-export byte-identical)
needs the Rust importer, so it is enforced by `olitracker`
`core/tests/songs_conformance.rs`, which reads the same manifest and rejects any
importer warning outside the block's `allow_warning` lines.

Personal songs never enter git: they live in `songs_local/` (git-ignored) and
are embedded with `asm6809 -d LOCAL_SONG=1 <player>.asm`. Without the define the
build always uses the committed song.

