# Post-freeze regressions — diagnosis (2026-12-10)

Status: **diagnosis only.** No player, exporter or project change was made, and
nothing was pushed. The only code changes are in `tools/inspector/` (plus its
tests), because the first half of the task was to make both symptoms visible.

The two symptoms as reported:

1. the Rust 0x03 export "does not carry the volume-only bit", so the note
   re-attacks when the volume changes;
2. `main.asm` rebuilt against a rebuilt Furnace export plays **silence**.

## What changed (tooling only)

| File | Change |
|------|--------|
| `tools/inspector/parser.js` | 0x03 records keep `rec.raw`; new `annotateVolumeOnly()` decodes bit 7 (`VOL_FLAG_BIT`), the 4-bit index (`VOL_INDEX_MASK`), the reserved bits (`VOL_UNDEFINED_MASK`) and classifies every record `FULL` / `VOLONLY` / `PAUSE` with `startRow`, `span`, `rows`. Per channel: counts, `runs[]` (rows a..b, records, vol from → to). Warnings for reserved bits. |
| `tools/inspector/inspect.js` | **new** headless CLI: single-file report (`--channel`, `--quiet`) and `--diff a.bin b.bin [--limit N]` that compares header/tempo/orders/directory and then every record, naming the field that differs. Exit codes: 0 identical, 1 differences, 2 not inspectable. |
| `tools/inspector/index.html`, `style.css` | record table for `v === 0x03` with Row / Kind / Note / Ins / vol byte / vol / repeat / rows, `kindChip()` and `renderVolumeOnly()` (summary + per-channel runs + "no record carries the flag" note). |
| `tools/inspector/test_inspector.js` | **new** 37 checks: fade_hw, RLE edge, no-fade, and the CLI (report, `--quiet`, self-diff, cleared flag, truncated diff, non-TH3 file, `describeByte`). |
| `tests/run_tests.py`, `tests/README.md` | run the inspector tests (skipped when `node` is absent); document the tool. |

`--diff` counts every difference even when the printed lines are truncated by
`--limit` (a truncated diff of `untitled_v03.bin` vs `fade_hw_v03.bin` prints
6 lines and still reports `RESULT: 32 difference(s)`).

## Evidence 1 — the build is not the problem

```
$ asm6809 main.asm -o /tmp/main_check.bin -l /tmp/main_check.lst   # exit 0
13196 bytes  sha256 346c178e99fc5c6460a655512a4b7a86fece5ff2f817b86e4b442ddadbd2132d
main.bin    13196 bytes  sha256 346c178e99fc5c6460a655512a4b7a86fece5ff2f817b86e4b442ddadbd2132d
```

Identical bytes, and `git diff --stat main.asm` is empty (`main.asm` is exactly
HEAD, blob `23aca15b`, last touched by `23cec3c player: decode volume-only
records`). The rebuild reproduces the flashed image bit for bit, so `main.asm`
itself cannot be the cause of either symptom.

Layout of `main.bin`: `$3000..$5FFF` code (12288 bytes), `$6000..$638B` the song
payload (`main.asm:931`, `INCLUDEBIN "provafade.bin"`, `SONGDATA EQU $6000`).
`tail -c 908 main.bin` is byte-identical to `provafade.bin` (`2629b0eb…`).

Artifact hashes (`sha256`):

| File | Bytes | sha256 |
|---|---|---|
| `main.bin` | 13196 | `346c178e99fc5c6460a655512a4b7a86fece5ff2f817b86e4b442ddadbd2132d` |
| `provafade.bin` (payload) | 908 | `2629b0eb65a1ea67de286df05bc9776213af3778550b22c7bacf887b01ca5466` |
| `provafade_v03.bin` (Rust export) | 907 | `8e3898e36a09c9a996e0c9f6fd31bd1dce0ef9385283783d803985cb855eddfb` |
| `/tmp/rust_export_v03.bin` (fresh) | 907 | `8e3898e36a09c9a996e0c9f6fd31bd1dce0ef9385283783d803985cb855eddfb` |
| `untitled_v03.bin` (pre-feature) | 843 | `4c8b90955bc970d7b72414bb91b9f474b561546681cd61e21ab5056dd8735fff` |
| `tests/fixtures/fade_hw_v03.bin` | 843 | `57dd1cc50db34a6d252662545ff81acc4a973e97ee7845ef8f32949dd1076530` |


## Evidence 2 — what the inspector now shows

**a. `tests/fixtures/fade_hw_v03.bin`** (843 B, hardware-approved reference):

```
variant      0x03 (3ch wavetable + volume)
orderCount   1  patterns 1/1/1
counts       N=2 · V=16 · I=1 · tempo events 1
tempo[0]     row   0 →   2026 samples/row (0x07EA)
structure    OK

    #   row  kind     note  ins  volbyte  vol  rep  rows  bytes
    0   0    FULL     00    00   0x0F     15   0    1     00 00 0F 00
    1   1    VOLONLY  ·     ·    0x8E     14   0    1     00 00 8E 00
    2   2    VOLONLY  ·     ·    0x8D     13   0    1     00 00 8D 00
...
   channel 0: 48 record(s) → 18 FULL, 30 VOLONLY, 0 PAUSE (64 rows)
     pattern 0 rows 1..15 (15 row(s), 15 record(s)) vol 14 → 0
     pattern 0 rows 33..63 (31 row(s), 15 record(s)) vol 14 → 0
   total: 50 record(s) → 18 FULL, 30 VOLONLY, 2 PAUSE (192 rows)
   flagged records: yes
errors (0): none
```

**b. `provafade_v03.bin`** (907 B, the Rust 0x03 export of `provafade.olt`,
18:45). A fresh export through `th3::export_with_report()` from the same project
is **byte-identical** — `8e3898e36a09c9a996e0c9f6fd31bd1dce0ef9385283783d803985cb855eddfb`,
907 bytes, `ExportReport { ignored_extra_columns: 0, ignored_unsupported: 0 }`:

```
   channel 0: 64 record(s) → 34 FULL, 30 VOLONLY, 0 PAUSE (64 rows)
     pattern 0 rows 1..15 (15 row(s), 15 record(s)) vol 14 → 0
     pattern 0 rows 33..47 (15 row(s), 15 record(s)) vol 14 → 0
   total: 66 record(s) → 34 FULL, 30 VOLONLY, 2 PAUSE (192 rows)
   flagged records: yes
errors (0): none
```

**c. `provafade.bin`** (908 B, **the payload embedded in `main.bin`**):

```
== provafade.bin ==
variant      0x80
size         908 bytes

STRUCTURE ERRORS (1):
  · Not a TH3 file: magic is "\x02\x00\x40" (expected "TH3")      (exit 1)
```

**d. `untitled_v03.bin`** (843 B, 08:38 — exported *before* the flag landed at
17:03): `channel 0: 48 record(s) → 48 FULL, 0 VOLONLY`,
`flagged records: none`. `--diff untitled_v03.bin tests/fixtures/fade_hw_v03.bin`
→ **32 differences**: 30 × `VOLONLY flag set`, the tempo (779 → 2026
samples/row) and one `repeat 8 → 16`. Same song, flag missing: that is what a
pre-feature export looks like in the new table.


## Evidence 3 — what `main.asm` does with the 908 payload bytes

`main.asm` does not verify the magic: it starts reading at `SONGDATA+4`. Applied
to `provafade.bin` (`02 00 40 80 06 01 40 01 01 01 00 00 30 00 ...`):

| Field | Bytes | Value |
|---|---|---|
| orderCount | `06 01` | `$0601` = 1537 |
| patCount0/1/2 | `40 01 01` | 64 / 1 / 1 |
| N / V / I | `01 00 00` | 1 / 0 / 0 |
| tempoEventCount | `30 00` | `$3000` = 12288 |
| event 0 spr | `00 61` | 97 samples/row |

```text
image        main.bin (13196 bytes at $3000) + payload 908 bytes at $6000
header       02 00 40 80 06 01 40 01 01 01 00 00 30 00
orderCount   $0601 = 1537
patCounts    64/1/1  (198 directory entries)
N/V/I        1/0/0
tempoEvents  $3000 = 12288
tempoPtr     $600E  event0 spr = 97 samples/row
orderPtr     $200E   ($1200E wraps past 64K)
dirPtr       $3812   (inside the player code)
patDataBase  $3A64   totalPatSize 0
wavePtr      $3A64   wavetable loop runs 0 time(s)
freqPtr      $3A64 -> waveBase0/1/2 stay uninitialised
volPtr       $3A66
first 6 dir entries  000000 000000 000000 000000 000000 000000
```

(`/tmp/an8.py main.bin` — `main.asm`'s pointer arithmetic applied to a 64K image
holding `main.bin` at `$3000` and the payload at `$6000`.)

So the first `oliv3_NextRow` reads its order from `$200E` (nothing is loaded
there), the directory is "relocated" out of the player's own code bytes, every
table pointer lands inside the code and no wavetable address is ever installed.
The DAC loop then reads sample bytes through uninitialised `waveBase`/`volBase`
while rows advance every 97 samples: the machine stays quiet (or hisses), it
never plays the song. Symptom 2 reproduced from the bytes alone, no emulator.

The payload itself does not come from either exporter:

- both exporters write `TH3` + variant as the first 4 bytes — `provafade_v03.bin`,
  `provafade_v04.bin` and `provafade_v05.bin` (all 18:45, same project) do;
- `provafade.bin` is a **section dump**, not a container: a 12-byte non-TH3
  prefix, then 128 five-byte cells `[note][00][vol][00][00]`, then a 256-byte
  copy of the song's wavetable (`12 + 640 + 256 = 908`):

```text
payload body 12-byte prefix + 128 cells x 5 bytes (640 bytes) + 256-byte tail
rows  0..63 first byte  0x30 x34, 0x61 x30
rows 64..127 first byte  0x62 x64
rows  0..63 vol   15 14 13 12 11 10  9  8  7  6  5  4  3  2  1  0  (x4)
wavetable tail == provafade_v03.bin[295..551]: True
```

- rows 0..63 are channel 0 expanded to one cell per row: `0x30` (= 48 = C-4) on
  exactly the **34 note rows**, `0x61` (= 97, just above the model's
  `NOTE_PAUSE` = 96) on exactly the **30 held rows** — the same 34 FULL / 30
  VOLONLY split `provafade_v03.bin` reports, and the same `15..0` volume ramp
  four times;
- rows 64..127 are the unused channel (`provafade_v03.bin` holds ch1 and ch2 as
  a single PAUSE record each), expanded to `0x62` (98) cells at volume 15;
- it carries **no** TH3 header, **no** tempo events, **no** order table, **no**
  directory, **no** frequency and **no** volume table — exactly the parts the
  player needs. No tool in the tree writes that layout, and no file with that
  content exists anywhere on disk (`find -size 908c` plus a 16-byte prefix
  search: no match).


`provafade.bin`, `main.bin`, `untitled_v03.bin` and `provafade_v0{3,4,5}.bin` are
all **untracked**, so nothing in git ties the payload to the project.


**e. `--diff provafade_v03.bin tests/fixtures/fade_hw_v03.bin`** → 22
differences and **not one of them is a flag**: the tempo (`775` vs `2026`), three
directory entries, `ch0 pattern 0: 64 vs 48 record(s)` and 16 record diffs from
row 47 on (`00 00 80 00` vs `00 00 80 10` — a longer hold, because the project
writes explicit notes on rows 48..63 where the demo keeps holding). The 30
volume-only records are encoded identically on both sides, so the exporter and
the approved hardware export agree on the flag; they disagree only on the note
content the project actually contains.

## Verdict

### Symptom 1 — "the 0x03 export lost the volume-only flag, so it re-attacks": **not an exporter defect**

- The Rust exporter sets bit 7 on every fade row: a fresh
  `export_with_report()` of `provafade.olt` is byte-identical to
  `provafade_v03.bin` (30 VOLONLY records, bit 7 set, carried across the holds).
- `main.asm` decodes it (`oliv3_volOnly0/1/2`: `ANDA #$0F`, `*22`, re-point
  `volBase0`, keep wave base / frequency / phase), so a valid payload *would*
  fade.
- The flag was invisible, not absent: the old inspector printed the volume as
  `volbyte & 0x0F`, so a record differing only in bit 7 looked identical. The
  new record table shows `volbyte` and `kind`, and `--diff` names
  `VOLONLY flag set / cleared` (30 hits when comparing a pre-feature export).
- Rows 16..31 and 48..63 of `provafade.olt` carry an explicit `C-4`, so those
  rows are FULL **by design**: a new attack on those volume changes is what the
  project asks for. The fade rows are 1..15 and 33..47 only.
- So the re-attack that was heard cannot come from `provafade_v03.bin` (or from
  any export made after `23cec3c`): it matches a payload whose fade rows were
  FULL records, i.e. an export from before the flag landed — `untitled_v03.bin`
  (08:38, 48 FULL / 0 VOLONLY) is exactly that shape, and `--diff` against the
  reference reports the 30 flags it is missing. Timeline: `untitled_v03.bin`
  08:38 → player decodes bit 7 (`23cec3c`) 16:53:27 → Rust exporter emits it
  (`810dd44`) 17:03:21 → `provafade_v0{3,4,5}.bin` 18:45 → `provafade.bin` 19:02
  → `main.bin` 19:03.

### Symptom 2 — the rebuild is silent: **reproduced, cause identified**

`main.asm` is byte-reproducible from source, so the source is not the cause; the
**payload it includes is not a TH3 container**. `main.asm` trusts the payload:
with `provafade.bin` the order pointer wraps to `$200E`, the directory is read out
of the player's own code at `$3812` (198 entries, every length 0, so
`totalPatSize` is 0), `wavePtr`/`freqPtr` land inside the code, `I = 0` so no
wavetable address is installed, and rows advance every 97 samples. Silence
follows deterministically.

Nothing in the build or in `tests/run_tests.py` checks that an `INCLUDEBIN`
payload is a valid song, which is how a 908-byte non-TH3 dump reached the
emulator with the approved player.

## Recommended next steps (not applied — diagnosis only)

1. **Regenerate the payload.** Export 0x03 from `provafade.olt` and write the
   result to `provafade.bin` (or point `main.asm`'s `INCLUDEBIN` at
   `provafade_v03.bin`), rebuild, and check that the image's last 907 bytes start
   with `TH3 03`.
2. **Guard the payload.** Add a `tests/run_tests.py` check that every
   `INCLUDEBIN` payload referenced by a player assembles *and* parses cleanly:
   `node tools/inspector/inspect.js <payload> --quiet` must exit 0 with
   `errors (0): none`. The inspector already returns exit 1 for a bad file and 2
   when a diff cannot parse one.
3. **Decide what to track.** `provafade.bin`, `main.bin`, `provafade_v0{3,4,5}.bin`,
   `untitled_v03.bin` and the `.lst` files are all untracked; nothing ties the
   flashed payload to the project or to the player version.
4. Optional: have `main.asm` verify the `TH3` magic at startup (a few bytes,
   startup only, no effect on the `oliv3_NextRow` path) instead of trusting
   whatever is at `$6000`.

## Still open

- **Provenance of `provafade.bin`.** It is a section dump of *this* song
  (34 C-4 rows, 30 held rows, the wavetable), but no tool in the tree writes that
  layout, and no identical file exists on disk. How it ended up as the
  `INCLUDEBIN` target is not recoverable from the repository: the file is
  untracked and has no history.
- **No row-level emulator for 0x03.** `tools/emulate_fx06.js` only executes the
  0x06 player; the `$200E`/`$3812` arithmetic above comes from reading
  `main.asm`'s parse (`/tmp/an8.py`), not from running it on a 6809.

