# Active Context — current work

## Current state

- Workspace and Cline rules setup is **completed**.
- The memory bank is **initialized** and committed (the six core files).
- Two repositories are open as one system via `mo6.code-workspace`:
  `olitracker3v_asm/` (players) and `furnace/` (exporters).
- The `olitracker3v_asm` working tree is **clean**; the earlier mid-refactor
  (deleted players/`.bin`s/`tools/`) is committed.
- Deprecations/removals applied: `main_pcm.asm` **removed** (superseded by
  `main_pcm_loop.asm`) and `thomsonBin.cpp` deprecated (legacy, no `TH3`
  magic). All three active exporters write the `TH3` magic + correct variant
  ID (`0x03`/`0x04`/`0x05`).
- **`tools/inspector/`** exists: single-page, dependency-free `.bin` inspector
  with drag & drop, per-variant parsing, structure validation and section
  views. Fixtures in `tools/inspector/testdata/`; parser is also `require()`-able
  from Node for tests.
- **v0x06 (`main_pcm_loop_fx06.asm`) isochronous tick stage is done and verified**:
  `oliv3_ProcessTick` costs exactly 311 cycles on every path (102 per channel
  block — ch0, ch1 and the ch2 wavetable block — + RTS 5), proven twice —
  statically over the asm6809 listing (`tools/check_cycles_fx06.js`: 13824
  paths, all 311) and dynamically by a minimal 6809 interpreter that executes
  the assembled bytes (`tools/emulate_fx06.js`: 7056 tick runs across
  NOTES×TYPES×PARAMS×PHASES×FREQS over all three blocks, model cross-check, the
  `(0x00,0x00) -> FX_NONE` decode check on ch0/ch1/ch2, and 12 machine-code
  `oliv3_NextRow` record tests). Negative control: `--expect 209` makes both
  tools fail loudly, which is what keeps the cycle assertions honest.
  `--tick-only` skips the fx-decode and NextRow sections.
- **Channel 2 wavetable fx (player side only)**: ch2 records with ins bit 7 set
  now go through the same keep/arp/slide path as ch0/ch1, with new DP state
  `tempNote2w $30A0`, `fxType2w $30A1`, `fxParam2w $30A2`, `arpPhase2w $30A3`,
  `keepNote2w $30A4` (direct page now ends at `$30A4`; `$30A5..$30FF` = 91
  bytes free). Legacy `$FF` keeps are accepted alongside `$FE`; `$60` is OFF;
  PCM-sample records still ignore fx (`fxType2w` forced to `FX_NONE`, so the
  third tick block is inert). The exporter is **not** updated: no ch2 effect
  memory, so this is player-side support, not an end-to-end feature.
- The exporter constant was re-derived from that contract:
  `thomsonBin2ch1pcmFx.cpp` now uses `C_ROW = 6*311 + 5*61 + 77 + 191 = 2439`
  (was `6*209 + ... = 1827`; before that, `403 + 24`, a v0x04 copy that ignored
  the tick machinery), documented term by term in the file. **`C_ROW = 2439` is
  provisional**: `tools/emulate_fx06.js` measures `oliv3_NextRow` alone at
  483..783 cycles depending on the record, i.e. above the whole 191
  placeholder for `NextRow + ComputeTicks`.

## Focus / next steps

0. **v0x06 open items** (everything else on this variant is green):
   - Re-export the song fixture (`90s.bin`) from the **GUI** ROM export dialog
     ("Thomson 2ch+1pcm FX (TH3 v0x06)"). The CLI cannot do it: `-romout`
     selects the exporter by output-file extension and every Thomson def uses
     `.bin`, so the first viable one (legacy `thomsonBin.cpp`) always wins.
     The new `C_ROW = 2439` changes every tempo-table `samplesPerRow`
     (3 fewer samples per row than the 1827 constant at 125 BPM), so the fixture
     must be regenerated before it is compared with anything.
   - **DCmoto confirmation** of `C_ROW`: now that `oliv3_NextRow` is measured
     (483..783 cycles) the remaining unknowns are `oliv3_ComputeTicks` and the
     final absolute-tempo check.
1. **Build `tools/validate_bin.py`** — the bin → player router.
   - Read a `.bin`, detect the `TH3` magic + variant ID (and flag files with no
     magic), then report which player (`main*.asm`) the file belongs to.
   - Since players do not validate at runtime, this tool is the source of truth
     for `.bin` → player matching.
2. When adding an experimental variant, extend `MANIFEST` in
   `tools/inspector/manifest.js` and add a parser in `parser.js` alongside the
   existing `parseV03`/`04`/`05`.

## Active decisions / constraints

- The memory bank lives only in `olitracker3v_asm/`; nothing is added to
  `furnace/`.
- The furnace fork stays clean (Furnace files only) for upstream merges.
- Released players are never edited in place — duplicate to create a new variant.
- All files in English.
