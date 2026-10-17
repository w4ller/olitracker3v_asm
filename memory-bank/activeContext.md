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

## Focus / next steps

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
