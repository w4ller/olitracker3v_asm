# Product Context — Thomson MO6 software DAC music player

## Why this exists

The Thomson MO6 / Olivetti PC128 (Motorola 6809, 1 MHz) has no dedicated sound
chip — only a built-in 6-bit DAC addressed at `$A7CD` (data) and `$A7CF`
(control). This project turns that single DAC into a 3-channel playback engine
by synthesizing and mixing waveforms in software, emitting one output sample per
fixed-cost main-loop iteration.

Furnace is the authoring tool: the musician composes in a familiar tracker, then
a custom ROM-export module serializes the song into a compact binary the 6809
can parse and stream with minimal overhead.

## Playback goals

- **3 channels**, software-mixed into one 6-bit DAC:
  - Channels 0–1: wavetable synthesis (256-byte waveforms, 16-bit phase
    accumulator, per-volume lookup table).
  - Channel 2: PCM sample playback (32-bit phase accumulator, 8-bit samples)
    and/or a third wavetable, depending on the variant.
- **Cycle-counted tempo**: one main-loop iteration emits exactly one sample; a
  row lasts `samplesPerRow` iterations. Exporters compute `samplesPerRow` from
  BPM using per-variant measured cycle counts.
- **Compact format**: minimal note/volume/instrument tables, run-length
  compressed pattern records, deduplicated patterns, and big-endian 16-bit
  directory offsets the player relocates to absolute addresses at startup.
- **Deterministic playback**: tempo, pitch and mixing are all tied to the 1 MHz
  CPU clock; other clock speeds detune the result.

## Furnace as the authoring tool

- Furnace composes for the **Generic Pcm Dac** system (`DIV_SYSTEM_PCM_DAC`).
- The Thomson exporters scan all subsongs, collect only the notes / volumes /
  instruments / samples actually used, and emit minimal lookup tables.
- Wavetable channels require **AMIGA / wavetable-synth** instruments; the PCM
  channel uses **AMIGA / sample** instruments (8-bit PCM).
- Supported effects: `0Dxx` (pattern break) and `F0xx` on channel 0 (set BPM,
  generating a tempo event).

## Non-goals (current)

- No runtime validation of magic/variant ID (deferred to a validator tool).
- No more than 3 channels; extra Furnace channels are ignored.
- The legacy `thomsonBin.cpp` exporter is outside the TH3 format family and has
  no player.
