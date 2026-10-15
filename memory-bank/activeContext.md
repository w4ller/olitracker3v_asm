# Active Context — current work

## Current state

- Workspace and Cline rules setup is **completed**.
- This memory bank is being **initialized** (the six core files).
- Two repositories are open as one system via `mo6.code-workspace`:
  `olitracker3v_asm/` (players) and `furnace/` (exporters).
- The `olitracker3v_asm` working tree is **mid-refactor** (uncommitted): several
  player/scratch files, all song `.bin`s and the old `tools/` were deleted, and
  a few files are being edited. `main.asm` / `main_banked.asm` currently exist
  only in git `HEAD`.
- The `furnace` fork (branch `pcm_with_loop`) is clean.

## Focus / next steps

1. **Normalize magic + variant ID across all exporters.**
   - Ensure *every* exporter writes the `TH3` magic and a unique variant ID
     byte. Today `thomsonBin.cpp` writes neither (legacy `format_version = 2`).
   - Resolve the duplicated v0x04 players (`main_pcm.asm` vs
     `main_pcm_loop.asm`) so each variant has exactly one player.
2. **Build `tools/validate_bin.py`** — the bin → player router.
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
