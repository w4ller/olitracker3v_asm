#!/usr/bin/env python3
"""TH3 0x03 fixture generator.

Encodes a song exactly like the reference exporter pair
(``furnace .../thomson/thomsonBin3ch.cpp`` and ``olitracker core/src/th3.rs``),
including the approved **volume-only** extension: bit 7 of the volume-index
byte marks a record that must re-point the volume table base without
retriggering the running note, and the flag is carried on every following hold
row so the whole fade merges into one RLE run.

Only the subset the fixtures need is supported (one pattern per channel, one
order, one tempo event, wavetable instruments only), which keeps the model
small enough to audit against the two reference exporters line by line.

Song model
----------
A cell is a dict with any of ``note`` (0..=96, 96 = OFF), ``ins`` (index into
the song's wavetable list), ``vol`` (0..=15) and ``fx`` (column-0 effect, only
``0x0D`` = break is meaningful here). Missing/None = empty cell.

Usage
-----
    python3 tools/gen_th3_v03.py --out tests/fixtures          # (re)write
    python3 tools/gen_th3_v03.py --check tests/fixtures        # verify bytes
"""

import argparse
import os
import sys

NOTE_PAUSE = 96
WAVE_LEN = 256
REF_NOTE = 36
REF_V03 = 0x0569

# Bit-identical copy of thomson::kVolumeTable / core/src/volume.rs.
VOLUME_TABLE = [
    [0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00],
    [0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x01],
    [0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x01,0x01,0x01],
    [0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x01,0x01,0x01,0x01,0x01,0x02],
    [0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x01,0x01,0x01,0x01,0x02,0x02,0x02,0x03],
    [0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x01,0x01,0x01,0x01,0x02,0x02,0x02,0x03,0x03,0x04],
    [0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x01,0x01,0x01,0x02,0x02,0x02,0x03,0x03,0x04,0x04,0x05],
    [0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x01,0x01,0x01,0x02,0x02,0x03,0x03,0x04,0x04,0x05,0x05,0x06],
    [0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x01,0x01,0x02,0x02,0x03,0x03,0x04,0x04,0x05,0x05,0x06,0x06],
    [0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x01,0x01,0x02,0x02,0x03,0x03,0x04,0x04,0x05,0x05,0x06,0x06,0x07],
    [0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x01,0x01,0x02,0x02,0x03,0x04,0x04,0x05,0x06,0x06,0x07,0x07,0x08,0x09],
    [0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x01,0x01,0x02,0x03,0x03,0x04,0x05,0x05,0x06,0x07,0x07,0x08,0x09,0x0A],
    [0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x01,0x01,0x02,0x03,0x03,0x04,0x05,0x06,0x07,0x07,0x08,0x09,0x0A,0x0B,0x0C],
    [0x00,0x00,0x00,0x00,0x00,0x00,0x01,0x01,0x02,0x03,0x03,0x04,0x05,0x06,0x07,0x08,0x08,0x09,0x0A,0x0B,0x0C,0x0D],
    [0x00,0x00,0x00,0x00,0x00,0x00,0x01,0x01,0x02,0x03,0x04,0x05,0x06,0x07,0x08,0x09,0x0A,0x0A,0x0B,0x0C,0x0D,0x0E],
    [0x00,0x01,0x02,0x03,0x04,0x05,0x06,0x07,0x08,0x09,0x0A,0x0B,0x0C,0x0D,0x0E,0x0F,0x10,0x11,0x12,0x13,0x14,0x15],
]

# Default instrument 0: DAC-native full-scale square. Wave bytes index the
# 22-byte volume block directly in the player, so they must stay in 0..=21
# (WAVE_MAX); the Furnace exporter's 0xFF/0x00 fallback is *not* DAC-native and
# olitracker clamps it on import.
WAVE_MAX = 21
SQUARE = bytes(WAVE_MAX if j >= WAVE_LEN // 2 else 0 for j in range(WAVE_LEN))


def _round(x):
    """f64::round semantics (half away from zero)."""
    return int(x + 0.5) if x >= 0 else -int(-x + 0.5)


def freq_table():
    return [_round(REF_V03 * 2.0 ** ((i - REF_NOTE) / 12.0)) for i in range(96)] + [0]


def _scan(channels, pat_len):
    notes, vols, ins = {NOTE_PAUSE}, {15}, set()
    for rows in channels:
        for cell in rows[:pat_len]:
            if not cell:
                continue
            if cell.get("note") is not None:
                notes.add(cell["note"])
            if cell.get("vol") is not None:
                vols.add(max(0, min(15, cell["vol"])))
            if cell.get("ins") is not None:
                ins.add(cell["ins"])
    return sorted(notes), sorted(vols), sorted(ins)


def _encode(rows, pat_len, notes, vols, ins):
    """Mirror thomsonBin3ch.cpp encodePattern, bit-7 rule included."""
    nidx = {n: i for i, n in enumerate(notes)}
    vidx = {v: i for i, v in enumerate(vols)}
    iidx = {v: i for i, v in enumerate(ins)}
    cur_note = NOTE_PAUSE
    cur_ins = 0
    cur_vol = 15
    prev_volume_only = False
    data, explicit, breaks = [], [], []
    for row in range(pat_len):
        cell = (rows[row] if row < len(rows) else {}) or {}
        explicit_note = cell.get("note") is not None
        explicit_ins = cell.get("ins") is not None
        has_volume = cell.get("vol") is not None
        explicit.append(explicit_note)
        if explicit_note:
            cur_note = cell["note"]
        if explicit_ins:
            cur_ins = iidx.get(cell["ins"], 0)
        if has_volume:
            cur_vol = max(0, min(15, cell["vol"]))
        note_active = cur_note != NOTE_PAUSE
        volume_only = (note_active and not explicit_note and not explicit_ins
                       and (has_volume or prev_volume_only))
        prev_volume_only = volume_only
        breaks.append(cell.get("fx") == 0x0D)
        vol_byte = vidx.get(cur_vol, 0) | (0x80 if volume_only else 0)
        data.append([nidx.get(cur_note, nidx[NOTE_PAUSE]), cur_ins, vol_byte, 0])
    return data, explicit, breaks


def _compress(rows, explicit, breaks):
    """Mirror thomson::compressPattern / th3.rs compress_pattern."""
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
    """Return the 0x03 bytes for a song dict.

    Keys: ``length`` (pattern rows), ``channels`` (3 lists of cells), ``spr``
    (samples per row of the single tempo event), ``wavetables`` (optional list
    of 256-byte blocks; default = square).
    """
    pat_len = song["length"]
    channels = song["channels"]
    notes, vols, ins = _scan(channels, pat_len)
    waves = song.get("wavetables") or [SQUARE]
    records = []
    for rows in channels:
        data, explicit, breaks = _encode(rows, pat_len, notes, vols, ins)
        records.append(_compress(data, explicit, breaks))

    out = bytearray(b"TH3\x03")
    out += (1).to_bytes(2, "big")               # order count
    out += bytes([1, 1, 1])                      # patterns per channel
    out += bytes([len(notes), len(vols), len(ins)])
    out += (1).to_bytes(2, "big")                # tempo event count

    out += (0).to_bytes(2, "big")                # tempo: row 0
    out += int(song["spr"]).to_bytes(2, "big")   # samples per row
    out += bytes([0, 0, 0, pat_len])             # order: p0,p1,p2,playLength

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

    for i in ins:
        out += waves[i] if i < len(waves) else SQUARE
    table = freq_table()
    for n in notes:
        out += (table[n] if n <= 96 else 0).to_bytes(2, "big")
    for v in vols:
        out += bytes(VOLUME_TABLE[v])
    return bytes(out)


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------

def _fade_block(rows=15):
    """`rows` volume-only cells stepping down from 14 to 0."""
    return [{"vol": v} for v in range(14, 14 - rows, -1)]


def hardware_demo():
    """The real-hardware listening test (DCmoto), single channel.

    row  0      : C-4, instrument 0, volume FF            (attack)
    rows 1-15   : volume-only 14..00, one step per row    (fade, no re-attack)
    rows 16-31  : C-4 written on every row, vol FF->00    (16 re-attacks)
    row  32     : C-4, volume FF                          (attack)
    rows 33-47  : volume-only 14..00                      (fade, no re-attack)
    rows 48-63  : empty holds                             (no record boundary,
                                                           so no re-attack)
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
    return {"length": 64, "channels": [pat, [{}] * 64, [{}] * 64], "spr": 2026}


def rle_edge():
    """Records that must stay separate, or must not merge across the flag.

    row 0  : C-4 vol 15   unflagged full record
    row 1  : C-4 vol 15   explicit note -> new unflagged record, same payload
    row 2  : vol 15       volume-only, same level -> byte 0x83 vs 0x03: must
                          NOT merge with row 1 (the flag alone separates them)
    row 3  : vol 14       volume-only, different level -> new record
    row 4  : vol 13       volume-only, different level -> new record
    rows 5-15: empty      carry rows -> keep the flag, merge into row 4's run
    """
    pat = [{}] * 16
    pat[0] = {"note": 48, "ins": 0, "vol": 15}
    pat[1] = {"note": 48, "ins": 0, "vol": 15}
    pat[2] = {"vol": 15}
    pat[3] = {"vol": 14}
    pat[4] = {"vol": 13}
    # 2026 is what the frozen Legacy formula stores for BPM 46, so the Rust
    # importer can recover the tempo and the re-export is byte-identical.
    return {"length": 16, "channels": [pat, [{}] * 16, [{}] * 16], "spr": 2026}


GENERATED = {
    "fade_hw_v03.bin": hardware_demo,
    "rle_edge_v03.bin": rle_edge,
}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", help="directory to write the generated fixtures")
    ap.add_argument("--check", help="directory to verify against (no writes)")
    a = ap.parse_args()
    if not a.out and not a.check:
        ap.error("pass --out DIR or --check DIR")
    rc = 0
    for name, make in GENERATED.items():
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


