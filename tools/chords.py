#!/usr/bin/env python3
"""Detect chord changes from an audio file (chroma + triad templates).

    python3 tools/chords.py track.mp3

Prints JSON: {"ok": true, "bpm": 82.3, "segments": [{"time": 0.0, "chord": "Dm"}, ...]}
"""

import argparse
import json
import subprocess
import sys

import numpy as np

NAMES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"]
FLATS = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"]


def ffmpeg_exe():
    import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()


def load_audio(path, sr=22050):
    proc = subprocess.run(
        [ffmpeg_exe(), "-v", "error", "-i", path, "-ac", "1", "-ar", str(sr), "-f", "s16le", "-"],
        capture_output=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.decode("utf-8", "ignore")[-300:])
    return np.frombuffer(proc.stdout, dtype="<i2").astype(np.float32) / 32768.0, sr


def build_templates():
    templates = []
    labels = []
    for root in range(12):
        for suffix, intervals in (("", (0, 4, 7)), ("m", (0, 3, 7))):
            vector = np.zeros(12, dtype=np.float32)
            for interval in intervals:
                vector[(root + interval) % 12] = 1.0
            templates.append(vector)
            labels.append(NAMES[root] + suffix)
    return np.array(templates), labels


def estimate_bpm(flux, hop_seconds):
    if flux.size < 200:
        return None
    env = flux - flux.mean()
    autocorr = np.correlate(env, env, mode="full")[len(env) - 1:]
    min_lag = int((60.0 / 180.0) / hop_seconds)
    max_lag = int((60.0 / 55.0) / hop_seconds)
    if max_lag >= len(autocorr) or min_lag < 1:
        return None
    window = autocorr[min_lag:max_lag]
    lag = int(np.argmax(window)) + min_lag
    if lag <= 0:
        return None
    return round(60.0 / (lag * hop_seconds), 1)


def analyze(path):
    sr = 22050
    x, sr = load_audio(path, sr)
    n_fft = 4096
    hop = 2048
    if len(x) < n_fft * 2:
        return {"ok": False, "error": "файл слишком короткий"}
    frames_count = 1 + (len(x) - n_fft) // hop
    index = np.arange(n_fft)[None, :] + hop * np.arange(frames_count)[:, None]
    frames = x[index] * np.hanning(n_fft)[None, :]
    spectrum = np.abs(np.fft.rfft(frames, axis=1))
    freqs = np.fft.rfftfreq(n_fft, 1.0 / sr)
    valid = (freqs >= 60.0) & (freqs <= 2500.0)
    pitch_class = (np.round(12 * np.log2(freqs[valid] / 440.0)).astype(int) + 9) % 12

    chroma = np.zeros((frames_count, 12), dtype=np.float32)
    band = spectrum[:, valid]
    for pc in range(12):
        chroma[:, pc] = band[:, pitch_class == pc].sum(axis=1)
    chroma /= (np.linalg.norm(chroma, axis=1, keepdims=True) + 1e-6)

    templates, labels = build_templates()
    scores = chroma @ templates.T
    best = scores.argmax(axis=1)

    hop_seconds = hop / sr
    times = (np.arange(frames_count) * hop + n_fft / 2.0) / sr

    # smooth: majority over ~0.6 s
    window = max(1, int(round(1.2 / hop_seconds)))
    if window % 2 == 0:
        window += 1
    smoothed = best.copy()
    half = window // 2
    for i in range(frames_count):
        chunk = best[max(0, i - half):min(frames_count, i + half + 1)]
        values, counts = np.unique(chunk, return_counts=True)
        smoothed[i] = values[counts.argmax()]

    # run-length encode, drop very short segments
    segments = []
    start = 0
    for i in range(1, frames_count + 1):
        if i == frames_count or smoothed[i] != smoothed[start]:
            duration = (i - start) * hop_seconds
            if duration >= 0.7:
                segments.append({
                    "time": round(float(times[start]), 2),
                    "chord": labels[int(smoothed[start])],
                    "duration": round(float(duration), 2),
                })
            start = i

    # merge neighbours with the same chord
    merged = []
    for segment in segments:
        if merged and merged[-1]["chord"] == segment["chord"]:
            merged[-1]["duration"] = round(merged[-1]["duration"] + segment["duration"], 2)
        else:
            merged.append(dict(segment))

    flux = np.maximum(0, np.diff(spectrum, axis=0)).sum(axis=1)
    bpm = estimate_bpm(flux, hop_seconds)

    return {
        "ok": True,
        "duration": round(len(x) / sr, 1),
        "bpm": bpm,
        "segments": merged,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("file")
    args = parser.parse_args()
    try:
        result = analyze(args.file)
    except Exception as error:  # noqa: BLE001
        result = {"ok": False, "error": str(error)}
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
