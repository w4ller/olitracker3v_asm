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

## Focus / next steps

1. **Build `tools/validate_bin.py`** — the bin → player router.
   - Read a `.bin`, detect the `TH3` magic + variant ID (and flag files with no
     magic), then report which player (`main*.asm`) the file belongs to.
   - Since players do not validate at runtime, this tool is the source of truth
     for `.bin` → player matching.

## Active decisions / constraints

- The memory bank lives only in `olitracker3v_asm/`; nothing is added to
  `furnace/`.
- The furnace fork stays clean (Furnace files only) for upstream merges.
- Released players are never edited in place — duplicate to create a new variant.
- All files in English.
