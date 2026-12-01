# Tech Context — hardware, toolchain, timing

## Target hardware

- **CPU**: Motorola 6809 (6809E), 1 MHz, inside the Thomson MO6 / Olivetti PC128.
- **Sound**: built-in 6-bit DAC.
  - `DAC_DATA = $A7CD` — DAC data port.
  - `DAC_CTRL = $A7CF` — DAC control port.
  - Bank register (banked player only): `$A7E5` ($6000–$9FFF window),
    `SONG_BANK = 6`.
- **DAC init sequence** (all players, `oliv3_InitDAC`):
  1. read `DAC_CTRL`, `ANDA #$FB` (clear bit 2), write back;
  2. write `#$3F` to `DAC_DATA`;
  3. `ORA #$04` (set bit 2), write `DAC_CTRL`.
- **Startup**: `ORCC #$50` (mask IRQ/FIRQ), set Direct Page (`$40` or `$30`),
  then init the DAC.

## Assemblers / toolchain

- **LWTools `lwasm`** (documented in `README.md`):
  `lwasm --6809 --raw -o player.bin main.asm`
- **`asm6809`** (used by the VS Code task `.vscode/tasks.json`):
  `asm6809 ${file} -o ${fileBasenameNoExtension}.bin -l ${fileBasenameNoExtension}.lst`
- **VS Code**: `6x09-assembly` extension; `files.associations` maps `*.asm`.
- **Run/test**: DCmoto (http://dcmoto.free.fr/) in MO6 / PC128 mode; load/exec at
  the player's start address (`$3000`, or `$2100` for `main_pcm_loop.asm`).
  Real hardware is the timing reference.

## Memory maps (per player)

| Player | Code start | Direct Page | Song data | INCLUDEBIN |
|---|---|---|---|---|
| `main.asm` (v0x03) | `$3000` | `$4000` | `$6000` | `barbarianintro0.6.bin` |
| `main_banked.asm` (v0x03) | `$3000` | `$4000` | `$6000` (bank 6) | *(commented out)* |
| `main_pcm_loop.asm` (v0x04) | `$2100` | `$3000` | `$3100` | `bettyslament2.2.bin` |
| `main_pcm_loop_fx06.asm` (v0x06) | `$2100` | `$3000` | `$3100` | `90s.bin` |
| `main_simple.asm` (v0x05) | `$3000` | `$4000` | `$6000` | `thurrican3vsimple.bin` |

## Timing / tempo model

One main-loop iteration emits one output sample. A row lasts `samplesPerRow`
iterations. Each exporter computes `samplesPerRow` from BPM with its own
measured cycle constants:

- **v0x03** (`thomsonBin3ch.cpp`): `C_LOOP = 127`, `OVERHEAD = 382`,
  `TEMPO_COMPENSATION = 0.79`, uses `round()`.
- **v0x04** (`thomsonBin2ch1pcm.cpp`): `F_CPU = 1000000`, `C_LOOP = 200`,
  `C_ROW = 403 + 24`, uses `floor()` (intentionally, not `round()`; no
  compensation factor).
- **v0x05** (`thomsonBin3chSimple.cpp`): `C_LOOP = 105`, `OVERHEAD = 300`,
  `TEMPO_COMP = 0.79`, uses `round()`.
- **v0x06** (`thomsonBin2ch1pcmFx.cpp`): `F_CPU = 1000000`, `C_LOOP = 200`,
  `C_ROW = 6*311 + 5*61 + 77 + 191 = 2439` (provisional), uses `floor()`. The
  row is split in `TICKS_PER_ROW = 6` ticks and `oliv3_ProcessTick` runs once
  per tick, so a row pays it **six** times: `6*311` is exact (`ProcessTick` is
  isochronous, every path 311 cycles = 102 per channel block × 3 + RTS 5),
  `5*61 + 77` is the tick-boundary scaffolding (exact from the listing,
  `ProcessTick` excluded), and `191` is the `NextRow + ComputeTicks`
  *placeholder*. That placeholder is known to be stale: `tools/emulate_fx06.js`
  measures `oliv3_NextRow` alone (record decode + CheckTempo, ComputeTicks
  excluded) at 560..958 cycles, and `ComputeTicks` loops
  `samplesPerRow/6` times. The v0x04 value (`403 + 24`) did **not** apply to
  this player: it was measured on a player with no tick machinery. Verified by
  `tools/check_cycles_fx06.js` (every listing path = 311) and
  `tools/emulate_fx06.js` (executes the assembled bytes, 7248 tick runs + 20
  machine-code `oliv3_NextRow` record tests; negative control: `--expect 209`
  fails in both tools). `C_ROW` still needs the DCmoto measurement before the
  absolute tempo is trusted.

The players mirror the calibration with explicit padding: `main_pcm_loop.asm`
inserts ~40 raw cycles ("Padding ... C_LOOP = 200"), while `main_simple.asm`
documents a raw ~135-cycle iteration without volume.

## Furnace build notes

- **Repo**: `../furnace` — a fork of `tildearrow/furnace` (upstream remote).
  Fork branch: `pcm_with_loop`; working tree is clean.
- **Build**: standard Furnace CMake build (`build/` directory present).
- **Fork hygiene**: commits must contain Furnace files only (keep the fork clean
  for a future upstream merge). Recent history is phased (Phase 1–4): move
  exporters into `export/thomson/`, extract `thomsonCommon`, factor the common
  driver, plus build-system / GUI predispositions.
- **Registration**: `src/engine/export.cpp` maps the `DIV_ROM_THOMSON*` enums to
  the exporter classes (`DIV_ROM_THOMSON`, `_3CH`, `_3CH_SIMPLE`, `_2CH_1PCM`).
