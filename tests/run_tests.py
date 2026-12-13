#!/usr/bin/env python3
"""Fixture-level tests for the TH3 0x03 volume-only extension.

These tests do not execute the 6809 player: they pin the *bytes* the players
consume, which is where the retrigger/no-retrigger decision is made. A record
start is the only place the player can re-point the wavetable/frequency/phase;
inside an RLE run it cannot. So "the whole fade and its hold are one flagged
run" is exactly "no re-attack during the hold".

The authoritative Rust-side tests (exporter emit rule, importer decode, player
phase continuity) live in olitracker core/tests/volume_only.rs and run against
the same fixtures.

The committed test songs in songs/ are checked here as well: their size,
SHA-256 and variant byte against songs/manifest.txt, that each player embeds its
song, and that all four players still assemble with asm6809 and end with those
bytes. The round-trip verdict itself is checked by the Rust conformance test
(olitracker core/tests/songs_conformance.rs), which cannot run from here.

Usage:
    python3 tests/run_tests.py
"""

import hashlib
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
FIX = os.path.join(HERE, "fixtures")
ROOT = os.path.dirname(HERE)
SONGS = os.path.join(ROOT, "songs")

FAILS = []


def check(name, cond, detail=""):
    if cond:
        print("  ok   %s" % name)
    else:
        print("  FAIL %s%s" % (name, (": " + detail) if detail else ""))
        FAILS.append(name)


def be16(b, i):
    return (b[i] << 8) | b[i + 1]


def parse_v03(data):
    if data[:3] != b"TH3" or data[3] != 0x03:
        raise ValueError("not a TH3 0x03 file")
    d = {
        "order_count": be16(data, 4),
        "pat_counts": list(data[6:9]),
        "note_count": data[9],
        "vol_count": data[10],
        "ins_count": data[11],
        "tempo_count": be16(data, 12),
    }
    pos = 14
    d["tempo"] = [(be16(data, pos + 4 * i), be16(data, pos + 4 * i + 2))
                  for i in range(d["tempo_count"])]
    pos += 4 * d["tempo_count"]
    d["orders"] = [tuple(data[pos + 4 * i: pos + 4 * i + 4])
                   for i in range(d["order_count"])]
    pos += 4 * d["order_count"]
    dirs = []
    for ch in range(3):
        for _ in range(d["pat_counts"][ch]):
            dirs.append((ch, be16(data, pos), data[pos + 2]))
            pos += 3
    d["patterns"] = [[] for _ in range(3)]
    for ch, off, phys in dirs:
        recs = [tuple(data[off + 4 * i: off + 4 * i + 4]) for i in range(phys)]
        d["patterns"][ch].append(recs)
    return d


def load(name):
    with open(os.path.join(FIX, name), "rb") as fh:
        return parse_v03(fh.read())


def is_fade(rec):
    return bool(rec[2] & 0x80)


def vol_index(rec):
    return rec[2] & 0x7F


def span(rec):
    return rec[3] + 1


def rows_covered(recs):
    return sum(span(r) for r in recs)


def test_fade_demo():
    print("fade_demo_v03.bin (Furnace export, 4 fade steps of 8 rows)")
    d = load("fade_demo_v03.bin")
    ch0 = d["patterns"][0][0]
    check("4 records", len(ch0) == 4, str(len(ch0)))
    check("all runs are 8 rows", [span(r) for r in ch0] == [8, 8, 8, 8])
    check("volume indices 15,10,5,0",
          [vol_index(r) for r in ch0] == [3, 2, 1, 0],
          str([vol_index(r) for r in ch0]))
    check("first record is a full record, rest are fades",
          [is_fade(r) for r in ch0] == [False, True, True, True])
    check("pattern covers 32 rows",
          all(rows_covered(p) == 32 for p in (d["patterns"][0][0],
                                              d["patterns"][1][0],
                                              d["patterns"][2][0])))


def test_retrig_demo():
    print("retrig_demo_v03.bin (same steps, explicit notes: 4 re-attacks)")
    d = load("retrig_demo_v03.bin")
    ch0 = d["patterns"][0][0]
    check("4 records", len(ch0) == 4, str(len(ch0)))
    check("no record carries the fade flag",
          not any(is_fade(r) for r in ch0))
    check("all runs are 8 rows", [span(r) for r in ch0] == [8, 8, 8, 8])


def test_rle_edge():
    print("rle_edge_v03.bin (explicit RLE rules)")
    d = load("rle_edge_v03.bin")
    ch0 = d["patterns"][0][0]
    check("5 records", len(ch0) == 5, str(len(ch0)))
    check("first two are identical unflagged full records",
          ch0[0] == ch0[1] and not is_fade(ch0[0]))
    # Same volume level as ch0[1], only the flag differs: must stay separate.
    check("flagged record does not merge with the identical unflagged one",
          is_fade(ch0[2]) and vol_index(ch0[2]) == vol_index(ch0[1]))
    check("consecutive fade rows with a different volume stay separate",
          vol_index(ch0[3]) != vol_index(ch0[2]) and is_fade(ch0[3]))
    check("a second different volume stays separate too",
          vol_index(ch0[4]) != vol_index(ch0[3]) and is_fade(ch0[4]))
    check("the trailing empty holds join the last fade run",
          span(ch0[4]) == 12, str(span(ch0[4])))


def test_fade_hw():
    print("fade_hw_v03.bin (real-hardware pattern: fade, 16 re-attacks, fade)")
    d = load("fade_hw_v03.bin")
    ch0 = d["patterns"][0][0]
    check("48 records", len(ch0) == 48, str(len(ch0)))
    check("pattern covers 64 rows", rows_covered(ch0) == 64,
          str(rows_covered(ch0)))
    check("row 0 attacks: full record", not is_fade(ch0[0]))
    check("rows 1-15 are one fade step per row",
          all(is_fade(r) and span(r) == 1 for r in ch0[1:16]))
    check("rows 1-15 step the volume down monotonically",
          [vol_index(r) for r in ch0[1:16]] == list(range(14, -1, -1)))
    check("rows 16-31 are 16 separate full records (one re-attack per row)",
          all((not is_fade(r)) and span(r) == 1 for r in ch0[16:32]))
    check("row 32 attacks again: full record", not is_fade(ch0[32]))
    check("rows 33-47 fade again, one step per row",
          all(is_fade(r) and span(r) == 1 for r in ch0[33:47]))
    # The hold after the second fade is rows 48-63: the last record must still
    # carry the flag and must cover the whole hold, so the player never leaves
    # the volume-only path inside it.
    last = ch0[-1]
    check("the fade run covers the long hold to the last row",
          is_fade(last) and span(last) == 17, str(span(last)))
    hold_start = 64 - (span(last) - 1)
    check("every record starting at/after row 48 is a fade",
          hold_start >= 48 and is_fade(last))


def test_generator_is_reproducible():
    print("generator reproducibility")
    r = subprocess.run([sys.executable,
                        os.path.join(ROOT, "tools", "gen_th3_v03.py"),
                        "--check", FIX],
                       capture_output=True, text=True)
    check("gen_th3_v03.py --check matches the committed bytes",
          r.returncode == 0, (r.stdout + r.stderr).strip().replace("\n", " | "))


def test_v04_generator_is_reproducible():
    print("0x04 inspector fixtures (tools/inspector/fixtures)")
    fix04 = os.path.join(ROOT, "tools", "inspector", "fixtures")
    gen = os.path.join(ROOT, "tools", "gen_th3_v04.py")
    r = subprocess.run([sys.executable, gen, "--check", fix04],
                       capture_output=True, text=True)
    check("gen_th3_v04.py --check matches the committed bytes",
          r.returncode == 0, (r.stdout + r.stderr).strip().replace("\n", " | "))
    for name in ("fade_hw_v04.bin", "plain_v04.bin"):
        path = os.path.join(fix04, name)
        try:
            with open(path, "rb") as fh:
                head = fh.read(4)
        except OSError as exc:
            check("%s is present" % name, False, str(exc))
            continue
        check("%s is a TH3 0x04 file" % name, head == b"TH3\x04", repr(head))


def test_inspector():
    print("tools/inspector (volume-byte decode + --diff)")
    node = shutil.which("node")
    if not node:
        print("  skip (node not found)")
        return
    r = subprocess.run([node, os.path.join(ROOT, "tools", "inspector",
                                           "test_inspector.js")],
                       capture_output=True, text=True)
    detail = (r.stdout + r.stderr).strip().splitlines()
    check("inspector checks pass", r.returncode == 0,
          detail[-1] if detail else "")


def test_olitracker_copies_are_in_sync():
    print("olitracker fixture copies")
    other = os.path.join(os.path.dirname(ROOT), "olitracker", "core", "tests", "fixtures")
    if not os.path.isdir(other):
        print("  skip (no sibling olitracker checkout)")
        return
    for name in sorted(os.listdir(FIX)):
        if not name.endswith(".bin"):
            continue
        with open(os.path.join(FIX, name), "rb") as fh:
            here = fh.read()
        path = os.path.join(other, name)
        try:
            with open(path, "rb") as fh:
                there = fh.read()
        except OSError as exc:
            check("%s is present" % name, False, str(exc))
            continue
        check("%s matches" % name, here == there)


def parse_manifest(path):
    """Parse songs/manifest.txt into a list of (song file, {key: value}).

    `allow_warning` may repeat and collects into a list; every other key keeps
    its last value. Keys outside a `[song ...]` block (`manifest_version`) are
    ignored, so the header can grow without breaking the parser.
    """
    songs = []
    current = None
    with open(path, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("[") and line.endswith("]"):
                kind, _, name = line[1:-1].strip().partition(" ")
                if kind.lower() != "song":
                    raise ValueError("unknown section %r" % line)
                current = {}
                songs.append((name.strip(), current))
                continue
            if current is None:
                continue
            key, _, value = line.partition(" ")
            key = key.strip().lower()
            value = value.strip()
            if key == "allow_warning":
                current.setdefault(key, []).append(value)
            else:
                current[key] = value
    return songs


def sha256_of(path):
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def test_songs_manifest():
    print("songs/manifest.txt (contract for the committed test songs)")
    if not os.path.isdir(SONGS):
        print("  skip (no songs/ directory)")
        return
    try:
        songs = parse_manifest(os.path.join(SONGS, "manifest.txt"))
    except (OSError, ValueError) as exc:
        check("manifest parses", False, str(exc))
        return
    names = [name for name, _ in songs]
    check("manifest covers the four variants",
          names == ["test_v03.bin", "test_v04.bin", "test_v05.bin",
                    "test_v06_fx.bin"], str(names))
    for name, fields in songs:
        path = os.path.join(SONGS, name)
        try:
            with open(path, "rb") as fh:
                data = fh.read()
        except OSError as exc:
            check("%s is present" % name, False, str(exc))
            continue
        variant = int(fields.get("variant", "0x00"), 16)
        check("%s is TH3 variant 0x%02X" % (name, variant),
              data[:3] == b"TH3" and data[3] == variant, repr(data[:4]))
        check("%s has the declared size" % name,
              len(data) == int(fields.get("size", "-1")), str(len(data)))
        check("%s has the declared SHA-256" % name,
              sha256_of(path) == fields.get("sha256"),
              "manifest says %s" % fields.get("sha256"))
        source = fields.get("source", "none")
        if source != "none":
            check("%s source %s is present" % (name, source),
                  os.path.isfile(os.path.join(SONGS, source)))
        player = fields.get("player", "")
        try:
            with open(os.path.join(ROOT, player), "r", encoding="utf-8") as fh:
                text = fh.read()
        except OSError as exc:
            check("%s player %s is present" % (name, player), False, str(exc))
            continue
        check("%s is embedded by %s" % (name, player),
              'INCLUDEBIN "songs/%s"' % name in text)
    known = dict(songs)
    stray = sorted(f for f in os.listdir(SONGS)
                   if f.endswith(".bin") and f not in known)
    check("every song binary is in the manifest", not stray, str(stray))


def test_players_assemble():
    print("players assemble with the committed songs (asm6809)")
    exe = shutil.which("asm6809")
    if not exe:
        print("  skip (asm6809 not found)")
        return
    if not os.path.isdir(SONGS):
        print("  skip (no songs/ directory)")
        return
    songs = parse_manifest(os.path.join(SONGS, "manifest.txt"))
    tmp = tempfile.mkdtemp(prefix="olitracker-songs-")
    try:
        for name, fields in songs:
            player = fields.get("player", "")
            out = os.path.join(tmp, player + ".bin")
            r = subprocess.run([exe, os.path.join(ROOT, player), "-o", out],
                               capture_output=True, text=True, cwd=ROOT)
            if r.returncode != 0:
                detail = " | ".join((r.stdout + r.stderr).strip().splitlines()[-2:])
                check("%s assembles" % player, False, detail)
                continue
            check("%s assembles" % player, True)
            with open(out, "rb") as fh:
                image = fh.read()
            with open(os.path.join(SONGS, name), "rb") as fh:
                song = fh.read()
            check("%d-byte image ends with %s" % (len(image), name),
                  image.endswith(song))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def main():
    for fn in (test_fade_demo, test_retrig_demo, test_rle_edge,
               test_fade_hw, test_generator_is_reproducible,
               test_v04_generator_is_reproducible,
               test_songs_manifest, test_players_assemble,
               test_inspector, test_olitracker_copies_are_in_sync):
        fn()
        print()
    if FAILS:
        print("FAILED: %d check(s): %s" % (len(FAILS), ", ".join(FAILS)))
        return 1
    print("all fixture checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())

