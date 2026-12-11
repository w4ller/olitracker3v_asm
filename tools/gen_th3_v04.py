#!/usr/bin/env python3
"""TH3 0x04 fixture generator.

Encodes a song exactly like the 0x04 exporter pair
(``furnace .../thomson/thomsonBin2ch1pcm.cpp`` and ``olitracker
core/src/th3.rs``: ``export_v04`` / ``scan_v04`` / ``encode_pattern_v04``), so
the inspector fixtures for the two-wavetable-plus-PCM variant are byte-exact
and can be audited against the reference exporters line by line.

Layout (see olitracker docs/TH3_FORMAT.md):

    header      15 bytes: "TH3\\x04", orderCount(2), patCount x3, N, V, I, S,
                tempoEventCount(2)
    tempo       4 bytes per event: row(2), samplesPerRow(2)
    orders      4 bytes per order: patId ch0/1/2, playLength
    directory   3 bytes per pattern: dataOffset(2), physicalLength(1)
    patternData 4-byte RLE records
    wavetables  256 bytes per used wavetable instrument
    freqTable   2 bytes per used note      (0x06BD reference, note 96 = 0)
    pcmFreq     4 bytes per used note      (16.16 increment, low word first)
    volTable    22 bytes per used volume
    sampleDir   6 bytes per used sample: offset(2, relative), length(2),
                loopStart(2; 0xFFFF = one-shot)
    sampleData  raw sample bytes

Record layouts:

    ch 0/1  (noteIdx, insIdx, volIdx, repeat)
    ch 2    (noteByte, sampleByte, volIdx, repeat) where noteByte is 0xFF for
            "keep the running note", 0x60 for note off, else a note index, and
            sampleByte is 0x80|waveIdx for a wavetable or sampleIdx for a PCM
            sample

Volume-only extension
---------------------
``volume_only=True`` writes the same bit-7 extension the 0x03 exporter pair
implements (and that ``main_pcm_loop.asm`` tests on channels 0/1) so the
inspector has a fixture with flagged records to decode. The exporter carries
the flag on channels 0/1 (volume cell, no explicit note/instrument, active note,
carried across hold rows) and never on the PCM channel 2, where bit 7 of the
volume byte is raw data multiplied by 22, not a flag.

Usage
-----
    python3 tools/gen_th3_v04.py --out tools/inspector/fixtures     # (re)write
    python3 tools/gen_th3_v04.py --check tools/inspector/fixtures   # verify
"""

import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

# The volume block is the bit-identical copy of thomson::kVolumeTable /
# core/src/volume.rs that gen_th3_v03.py already carries; importing it keeps a
# single source of truth for the 16 x 22 bytes.
from gen_th3_v03 import VOLUME_TABLE, SQUARE, _round  # noqa: E402

NOTE_PAUSE = 96
REF_NOTE = 36
REF_V04 = 0x06BD
PCM_ROOT_NOTE = 51          # A#4: increment 0x00010000 at the root note
SAMPLE_LEN = 32


def freq_table():
    return [_round(REF_V04 * 2.0 ** ((i - REF_NOTE) / 12.0)) for i in range(96)] + [0]


def pcm_increment(note):
    """16.16 increment, mirroring freq::pcm_increment / calcPcmIncrement."""
    inc = _round(65536.0 * 2.0 ** ((note - PCM_ROOT_NOTE) / 12.0))
    return max(0, min(0xFFFFFFFF, inc))


# A tiny PCM sample: a ramp, so the inspector can tell the bytes apart.
RAMP = bytes((j * 8) & 0xFF for j in range(SAMPLE_LEN))


def _instruments(song):
    """Flatten the song instrument list: wavetables first, then samples."""
    out = [{"wave": w} for w in (song.get("wavetables") or [SQUARE])]
    out += [{"sample": s} for s in (song.get("samples") or [])]
    return out


def _scan(channels, pat_len, instruments):
    """Mirror th3.rs scan_v04 (used pools, sorted, pause/15 forced)."""
    notes, vols, waves, samples = {NOTE_PAUSE}, {15}, set(), set()
    for rows in channels:
        for cell in rows[:pat_len]:
            if not cell:
                continue
            if cell.get("note") is not None and cell["note"] <= NOTE_PAUSE:
                notes.add(cell["note"])
            if cell.get("vol") is not None:
                vols.add(max(0, min(15, cell["vol"])))
            if cell.get("ins") is not None:
                ins = cell["ins"]
                if "wave" in instruments[ins]:
                    waves.add(ins)
                else:
                    samples.add(ins)
    return sorted(notes), sorted(vols), sorted(waves), sorted(samples)


def _encode(ch, rows, pat_len, pools, volume_only):
    """Mirror encode_pattern_v04 + the approved 0x03 bit-7 rule for ch 0/1."""
    notes, vols, wave_ins, smp_ins = pools
    nidx = {n: i for i, n in enumerate(notes)}
    vidx = {v: i for i, v in enumerate(vols)}
    widx = {v: i for i, v in enumerate(wave_ins)}
    sidx = {v: i for i, v in enumerate(smp_ins)}

    cur_note = NOTE_PAUSE
    cur_ins = 0
    cur_sample = 0
    cur_vol = 15
    prev_volume_only = False
    data, explicit, breaks = [], [], []
    for row in range(pat_len):
        cell = (rows[row] if row < len(rows) else {}) or {}
        explicit_note = cell.get("note") is not None
        explicit_ins = cell.get("ins") is not None
        has_volume = cell.get("vol") is not None
        explicit.append(explicit_note)
        breaks.append(cell.get("fx") == 0x0D)
        if explicit_note:
            cur_note = cell["note"]
        if has_volume:
            cur_vol = max(0, min(15, cell["vol"]))
        vol_byte = vidx.get(cur_vol, 0)

        if ch < 2:
            if explicit_ins:
                cur_ins = widx.get(cell["ins"], 0)
            note_active = cur_note != NOTE_PAUSE
            volatile = (volume_only and note_active and not explicit_note
                        and not explicit_ins and (has_volume or prev_volume_only))
            prev_volume_only = volatile
            if volatile:
                vol_byte |= 0x80
            data.append([nidx.get(cur_note, nidx[NOTE_PAUSE]), cur_ins, vol_byte, 0])
        else:
            if explicit_ins:
                ins = cell["ins"]
                if ins in widx:
                    cur_sample = 0x80 | widx[ins]
                elif ins in sidx:
                    cur_sample = sidx[ins]
            if not explicit_note:
                note_byte = 0xFF                      # keep the running note
            elif cur_note <= 95:
                note_byte = nidx.get(cur_note, 0)
            else:
                note_byte = 0x60                      # note off
            data.append([note_byte, cur_sample, vol_byte, 0])
    return data, explicit, breaks


def _compress(rows, explicit, breaks):
    """Mirror th3.rs compress_pattern: merge equal 3-byte payloads."""
    if len(rows) <= 1:
        return [tuple(r) for r in rows]
    out, run = [], 0
    for row in range(1, len(rows) + 1):
        if row != len(rows):
            same = rows[row][:3] == rows[run][:3]
            if not explicit[row] and not breaks[row] and same:
                continue
        out.append(tuple(rows[run][:3]) + (row - run - 1,))
        run = row
    return out


def build(song):
    """Return the 0x04 bytes for a song dict.

    Keys: ``length`` (pattern rows), ``channels`` (3 lists of cells),
    ``spr`` (samples per row), ``wavetables`` (optional 256-byte blocks),
    ``samples`` (optional raw sample blocks), ``volume_only`` (bool, default
    False like both current exporters).
    """
    pat_len = song["length"]
    channels = song["channels"]
    instruments = _instruments(song)
    pools = _scan(channels, pat_len, instruments)
    notes, vols, wave_ins, smp_ins = pools
    volume_only = bool(song.get("volume_only", True))

    records = []
    for ch in range(3):
        data, explicit, breaks = _encode(ch, channels[ch], pat_len, pools,
                                         volume_only)
        records.append(_compress(data, explicit, breaks))

    out = bytearray(b"TH3\x04")
    out += (1).to_bytes(2, "big")                        # order count
    out += bytes([1, 1, 1])                              # patterns per channel
    out += bytes([len(notes), len(vols), len(wave_ins), len(smp_ins)])
    out += (1).to_bytes(2, "big")                        # tempo event count

    out += (0).to_bytes(2, "big")                        # tempo: row 0
    out += int(song["spr"]).to_bytes(2, "big")           # samples per row
    out += bytes([0, 0, 0, pat_len])                     # order: p0,p1,p2,len

    dir_pos = []
    for ch in range(3):
        dir_pos.append(len(out))
        out += (0).to_bytes(2, "big")
        out.append(len(records[ch]))
    data_pos = []
    for ch in range(3):
        data_pos.append(len(out))
        for rec in records[ch]:
            out += bytes(rec)
    for pos, off in zip(dir_pos, data_pos):
        out[pos:pos + 2] = off.to_bytes(2, "big")

    for i in wave_ins:
        out += instruments[i]["wave"]
    table = freq_table()
    for n in notes:
        out += (table[n] if n <= 96 else 0).to_bytes(2, "big")
    for n in notes:
        inc = pcm_increment(n) if n <= 95 else 0
        out += (inc & 0xFFFF).to_bytes(2, "big")
        out += ((inc >> 16) & 0xFFFF).to_bytes(2, "big")
    for v in vols:
        out += bytes(VOLUME_TABLE[v])

    sample_dir = []
    sample_data = bytearray()
    for i in smp_ins:
        data = instruments[i]["sample"]
        sample_dir.append((len(sample_data), len(data), 0xFFFF))
        sample_data += data
    for offset, length, loop_start in sample_dir:
        out += offset.to_bytes(2, "big")
        out += length.to_bytes(2, "big")
        out += loop_start.to_bytes(2, "big")
    out += sample_data
    return bytes(out)


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------

def _fade_block(rows=15):
    """`rows` volume-only cells stepping down from 14 to 0."""
    return [{"vol": v} for v in range(14, 14 - rows, -1)]


def hardware_demo(volume_only=True):
    """The 0x03 hardware listening test moved to 0x04, plus a PCM channel.

    ch 0
        row  0      : C-4, wavetable 0, volume FF          (attack)
        rows 1-15   : volume-only 14..00, one step per row  (fade, no re-attack)
        rows 16-31  : C-4 written on every row, vol FF->00  (16 re-attacks)
        row  32     : C-4, volume FF                       (attack)
        rows 33-47  : volume-only 14..00                   (fade, no re-attack)
        rows 48-63  : empty holds                          (still volume-only)
    ch 1            : empty, so it is one pause record over the whole pattern
    ch 2            : PCM sample 0 triggered on row 0 and held; bit 7 of its
                      volume byte stays clear, so it is never volume-only.
                      With ``volume_only=False`` the flag is never written at
                      all, which is what both current 0x04 exporters produce.
    """
    pat = [{}] * 64
    pat[0] = {"note": 48, "ins": 0, "vol": 15}
    for i, cell in enumerate(_fade_block(15), start=1):
        pat[i] = cell
    for i in range(16):
        pat[16 + i] = {"note": 48, "ins": 0, "vol": 15 - i}
    pat[32] = {"note": 48, "ins": 0, "vol": 15}
    for i, cell in enumerate(_fade_block(15), start=33):
        pat[i] = cell

    pcm = [{}] * 64
    pcm[0] = {"note": 48, "ins": 1, "vol": 15}

    return {
        "length": 64,
        "channels": [pat, [{}] * 64, pcm],
        "spr": 2026,                 # what the frozen Legacy formula stores for
                                     # BPM 46, so the importer round-trips it
        "samples": [RAMP],
        "volume_only": volume_only
    }


GENERATED = {
    "fade_hw_v04.bin": hardware_demo,
    "plain_v04.bin": lambda: hardware_demo(volume_only=False),
}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", help="directory to write the generated fixtures")
    ap.add_argument("--check", help="directory to verify against (no writes)")
    a = ap.parse_args()
    if not a.out and not a.check:
        ap.error("pass --out DIR or --check DIR")
    rc = 0
    for name, make in sorted(GENERATED.items()):
        data = build(make())
        if a.out:
            path = os.path.join(a.out, name)
            with open(path, "wb") as fh:
                fh.write(data)
            print("wrote %s (%d B)" % (path, len(data)))
        if a.check:
            path = os.path.join(a.check, name)
            try:
                with open(path, "rb") as fh:
                    on_disk = fh.read()
            except OSError as exc:
                print("MISSING %s: %s" % (path, exc))
                rc = 1
                continue
            if on_disk == data:
                print("ok    %s (%d B)" % (path, len(data)))
            else:
                print("STALE %s: on disk %d B, generator %d B"
                      % (path, len(on_disk), len(data)))
                rc = 1
    return rc


if __name__ == "__main__":
    sys.exit(main())
