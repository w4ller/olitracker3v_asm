#!/usr/bin/env python3
"""
Convert a WAV file to a raw 8-bit sample suitable for the Thomson 3ch player.

The Thomson player mixes three channels in software, each contributing a 6-bit
value (0–63). To avoid clipping, each channel is limited to 0–21, so this script
rescales the input to that range and outputs unsigned 8-bit PCM.

The output sample is intended to be used as-is in Furnace (Generic Sample
instrument on channel 2). The player will read it linearly at ~7874 Hz.

Usage:
    python convert_sample.py input.wav output.raw [-r RATE]

Requirements:
    pip install soundfile numpy

Notes:
    - If the input is stereo, it is converted to mono by averaging channels.
    - If the input is not 8-bit, it is rescaled from its native format.
    - The sample is resampled to 7874 Hz (or the rate you specify) so that
      playback pitch on the Thomson matches the original.
    - Output values are clamped to 0–21 before writing.
"""

import sys
import numpy as np
import soundfile as sf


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


def convert_sample(in_path: str, out_path: str, target_sr: int = 7874) -> None:
    # Read the input WAV
    data, sr_in = sf.read(in_path)

    # If stereo or multi-channel, convert to mono by averaging
    if data.ndim > 1:
        data = data.mean(axis=1)

    # Ensure float in [-1, 1]
    if data.dtype.kind == 'i':
        # Integer format: scale to [-1, 1]
        max_val = float(2 ** (data.dtype.itemsize * 8 - 1))
        data = data / max_val
    elif data.dtype.kind == 'u':
        max_val = float(2 ** (data.dtype.itemsize * 8))
        data = (data - max_val / 2) / (max_val / 2)
    # else: assume already float in [-1, 1]

    # Resample to target rate
    data = resample_audio(data, sr_in, target_sr)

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
    print(f"  Input: {sf.read(in_path)[0].shape[0]} samples @ {sr_in} Hz")
    print(f"  Output: {len(data)} bytes @ {target_sr} Hz, values in 0–21")


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("Usage: python convert_sample.py input.wav output.raw [-r RATE]")
        print("  RATE: target sample rate (default: 7874 Hz)")
        sys.exit(1)

    in_path = sys.argv[1]
    out_path = sys.argv[2]

    target_sr = 7874
    if len(sys.argv) >= 5 and sys.argv[3] == '-r':
        target_sr = int(sys.argv[4])

    convert_sample(in_path, out_path, target_sr)