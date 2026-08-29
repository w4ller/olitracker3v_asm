#!/usr/bin/env python3
"""
Convert an IFF 8SVX (Amiga Sample Voice) file to a raw 8-bit sample suitable
for the Thomson 3ch player.

The Thomson player mixes three channels in software, each contributing a 6-bit
value (0–63). To avoid clipping, each channel is limited to 0–21, so this script
rescales the input to that range and outputs unsigned 8-bit PCM.

The output sample is intended to be used as-is in Furnace (Generic Sample
instrument on channel 2). The player will read it linearly at ~7300 Hz.

Usage:
    python convert_iff8svx.py input.iff output.raw [-r RATE]

Notes:
    - IFF 8SVX files are parsed to extract the BODY chunk (raw 8-bit samples).
    - The sample rate is read from the VHDR chunk; if missing, defaults to 22050 Hz.
    - The sample is resampled to 7300 Hz (or the rate you specify) so that
      playback pitch on the Thomson matches the original.
    - Output values are clamped to 0–21 before writing.
    - Signed 8-bit input (centered at 0) is converted to unsigned 0–21.
"""

import sys
import struct
import numpy as np


def read_iff_chunks(data: bytes):
    """Parse IFF file and return dict of chunk_id -> chunk_data."""
    chunks = {}
    pos = 0

    # Skip FORM header: "FORM" + size (4 bytes)
    if data[pos:pos+4] != b'FORM':
        raise ValueError("Not a valid IFF file (missing FORM)")
    pos += 4

    form_size = struct.unpack('>I', data[pos:pos+4])[0]
    pos += 4

    # Skip form type (should be "8SVX")
    pos += 4

    while pos < len(data):
        if pos + 8 > len(data):
            break

        chunk_id = data[pos:pos+4]
        chunk_size = struct.unpack('>I', data[pos+4:pos+8])[0]
        pos += 8

        if pos + chunk_size > len(data):
            break

        chunk_data = data[pos:pos+chunk_size]
        chunks[chunk_id] = chunk_data

        # Chunks are padded to even length
        if chunk_size % 2 == 1:
            chunk_size += 1
        pos += chunk_size

    return chunks


def parse_vhdr(vhdr_data: bytes):
    """Parse VHDR chunk and return (sample_rate, compression_type)."""
    # VHDR structure (14 bytes minimum):
    # 0-3: oneShotHiSamples (uint32)
    # 4-7: repeatHiSamples (uint32)
    # 8-11: samplesPerHiCycle (uint32, 0 = no cycle)
    # 12-13: samplesPerSec (uint16)
    # 14: ctOctave (uint8)
    # 15: sCompression (uint8)
    # 16-19: volume (uint32, not used here)

    if len(vhdr_data) < 16:
        return 22050, 0

    samples_per_sec = struct.unpack('>H', vhdr_data[12:14])[0]
    compression = vhdr_data[15]

    return samples_per_sec, compression


def resample_audio(data: np.ndarray, sr_in: int, sr_out: int) -> np.ndarray:
    """Resample audio data from sr_in to sr_out using linear interpolation."""
    if sr_in == sr_out:
        return data

    num_samples = int(len(data) * sr_out / sr_in)
    if num_samples == 0:
        return np.array([], dtype=data.dtype)

    x_in = np.arange(len(data))
    x_out = np.linspace(0, len(data) - 1, num_samples)
    return np.interp(x_out, x_in, data)


def convert_iff8svx(in_path: str, out_path: str, target_sr: int = 7300) -> None:
    # Read the IFF file
    with open(in_path, 'rb') as f:
        data = f.read()

    chunks = read_iff_chunks(data)

    if b'BODY' not in chunks:
        raise ValueError("No BODY chunk found in IFF file")

    body_data = chunks[b'BODY']

    # Parse VHDR for sample rate
    sample_rate = 22050
    if b'VHDR' in chunks:
        sample_rate, compression = parse_vhdr(chunks[b'VHDR'])
        if compression != 0:
            print(f"Warning: compressed sample (type={compression}), may not decode correctly")

    # BODY is signed 8-bit PCM (centered at 0, range -128 to 127)
    samples = np.frombuffer(body_data, dtype=np.int8)

    # Convert signed 8-bit to float [-1, 1]
    data = samples.astype(np.float32) / 128.0

    # Resample to target rate
    data = resample_audio(data, sample_rate, target_sr)

    # Rescale to 0–21 (unsigned 8-bit, but effectively 5-bit in 0–21 range)
    # Map [-1, 1] -> [0, 21]
    data = (data + 1.0) * (21.0 / 2.0)

    # Clamp to [0, 21] and round to integer
    data = np.clip(data, 0, 21)
    data = np.rint(data).astype(np.uint8)

    # Write raw 8-bit PCM
    with open(out_path, 'wb') as f:
        f.write(data.tobytes())

    print(f"Converted {in_path} -> {out_path}")
    print(f"  Input: {len(samples)} samples @ {sample_rate} Hz")
    print(f"  Output: {len(data)} bytes @ {target_sr} Hz, values in 0–21")


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("Usage: python convert_iff8svx.py input.iff output.raw [-r RATE]")
        print("  RATE: target sample rate (default: 7300 Hz)")
        sys.exit(1)

    in_path = sys.argv[1]
    out_path = sys.argv[2]

    target_sr = 7300
    if len(sys.argv) >= 5 and sys.argv[3] == '-r':
        target_sr = int(sys.argv[4])

    convert_iff8svx(in_path, out_path, target_sr)
