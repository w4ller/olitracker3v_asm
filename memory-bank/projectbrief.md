# Project Brief — olitracker3v_asm + furnace

## Purpose

This workspace builds a 3-channel software-synthesized music player for the
**Thomson MO6** (and the compatible **Olivetti PC128**), a Motorola 6809
computer clocked at 1 MHz. Songs are authored in the **Furnace** chiptune
tracker and exported as compact binary `.bin` files that are embedded into a
6809 assembly player via `INCLUDEBIN`, then mixed in software and streamed out
through the machine's built-in 6-bit DAC.

## The pipeline

```
Furnace (authoring)
    |  exporter: thomsonBin*.cpp
    v
.bin song file   (header: "TH3" magic + variant ID byte)
    |  INCLUDEBIN into a player
    v
6809 player (main*.asm)  --  software mixing  --  DAC ($A7CD / $A7CF)
```

1. **Author** a song in Furnace (Generic Pcm Dac system).
2. **Export** with one of the Thomson exporters to obtain a `.bin`.
3. **Include** that `.bin` in the matching player (`INCLUDEBIN "song.bin"`).
4. **Assemble** the player and run it on real hardware or in DCmoto.

## Repository layout

- `olitracker3v_asm/` (this repo — the primary workspace)
  - `main*.asm` — 6809 player files (one per format variant)
  - `README.md`, `.vscode/`, `mo6.code-workspace` — docs and tooling
  - `memory-bank/` — this memory bank
  - `tools/` — (planned) `validate_bin.py` bin-to-player router
- `furnace/` (separate git repo, at `../furnace`)
  - `src/engine/export/thomsonBin.cpp` — legacy exporter (no TH3 magic)
  - `src/engine/export/thomson/*.cpp` — the TH3 exporters (v0x03/v0x04/v0x05)
  - `src/engine/export/thomson/thomsonCommon.*` — shared exporter code

## Hard constraints

- This memory bank lives **only** in `olitracker3v_asm/`. No memory bank may
  exist in `furnace/`.
- Every exporter produces a `.bin` whose header carries a **magic** (`TH3`) and
  a **variant ID byte** (0x03 / 0x04 / 0x05). *Exception today: `thomsonBin.cpp`.*
- Each format variant has **exactly one** dedicated player file, **duplicated**
  (never edited in place) when a new variant is created.
- The `furnace/` fork must stay clean for a future upstream merge: its commits
  contain Furnace files only.
- Players do **not** validate magic/variant ID at runtime; they blindly trust
  the `INCLUDEBIN` data. Matching `.bin` to player is the user's responsibility
  (a validator tool will be added in `tools/`).
- All files in this workspace are written in **English**.
