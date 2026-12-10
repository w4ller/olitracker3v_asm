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
