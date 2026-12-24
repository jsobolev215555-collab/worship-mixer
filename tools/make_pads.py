#!/usr/bin/env python3
"""Generate lush, wide worship pads — one sustained chord per key.

    python3 tools/make_pads.py --out "~/Music/Ableton/User Library/Samples/Worship Pads"

Each pad is a layered, slowly moving chord (add9 voicing, spread over three
octaves), tuned so that it loops perfectly: every oscillator completes a whole
number of cycles over the loop, the LFOs divide the loop length, and reverb is
applied as a circular convolution, so the tail wraps into the head.

Layers: detuned saw ensemble, soft sub, glassy shimmer, air noise, chorus and a
wide stereo hall — the "big" sound without any plugin.
"""

import argparse
import math
import os
import wave
from pathlib import Path

import numpy as np

SR = 44100
DURATION = 20.0
NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]

# add9 voicing spread over three octaves: root, fifth, octave, third, fifth, ninth
MAJOR = [0, 7, 12, 16, 19, 24, 28]
MINOR = [0, 7, 12, 15, 19, 24, 27]
GAINS = [0.70, 0.40, 0.50, 0.45, 0.30, 0.25, 0.15]

DETUNE = [-6.0, 0.0, 6.0]                 # cents
PANS = [-0.75, 0.0, 0.75]


def midi_to_hz(midi):
    return 440.0 * (2.0 ** ((midi - 69) / 12.0))


def snapped(freq, length, sr):
    """Nudge the frequency so it completes a whole number of cycles."""
    cycles = max(round(freq * length / sr), 1)
    return cycles * sr / length


def make_ir(length, sr):
    """Wide stereo hall: two decorrelated decaying noises, soft top end."""
    n = int(length * sr)
    t = np.arange(n) / sr
    decay = np.exp(-t * (5.5 / length))
    rng = np.random.default_rng(1234)
    ir = rng.standard_normal((n, 2)) * decay[:, None]
    kernel = np.ones(32) / 32.0
    for channel in range(2):
        ir[:, channel] = np.convolve(ir[:, channel], kernel, mode="same")
    ir[: int(0.02 * sr)] *= 0.3          # pre-delay
    ir /= np.max(np.abs(ir)) + 1e-9
    return ir


def lowpass(signal, cutoff, sr):
    """Zero-phase circular low-pass (24 dB/oct) via FFT."""
    n = signal.shape[0]
    freqs = np.fft.rfftfreq(n, 1.0 / sr)
    gain = 1.0 / (1.0 + (freqs / cutoff) ** 4)
    spectrum = np.fft.rfft(signal, axis=0) * gain[:, None]
    return np.fft.irfft(spectrum, n=n, axis=0)


def highpass(signal, cutoff, sr):
    n = signal.shape[0]
    freqs = np.fft.rfftfreq(n, 1.0 / sr)
    gain = (freqs ** 4) / (freqs ** 4 + cutoff ** 4 + 1e-9)
    spectrum = np.fft.rfft(signal, axis=0) * gain[:, None]
    return np.fft.irfft(spectrum, n=n, axis=0)


def low_shelf(signal, freq, gain_db, sr):
    n = signal.shape[0]
    freqs = np.fft.rfftfreq(n, 1.0 / sr)
    ratio = (freqs / freq) ** 2
    weight = 1.0 / (1.0 + ratio)
    gain = 1.0 + (10.0 ** (gain_db / 20.0) - 1.0) * weight
    spectrum = np.fft.rfft(signal, axis=0) * gain[:, None]
    return np.fft.irfft(spectrum, n=n, axis=0)


def presence(signal, freq, gain_db, sr):
    n = signal.shape[0]
    freqs = np.fft.rfftfreq(n, 1.0 / sr)
    ratio = (freqs / freq) ** 2
    weight = ratio / (1.0 + ratio)
    gain = 1.0 + (10.0 ** (gain_db / 20.0) - 1.0) * weight
    spectrum = np.fft.rfft(signal, axis=0) * gain[:, None]
    return np.fft.irfft(spectrum, n=n, axis=0)


def bandpass(signal, low, high, sr):
    n = signal.shape[0]
    freqs = np.fft.rfftfreq(n, 1.0 / sr)
    center = math.sqrt(low * high)
    width = 0.55
    gain = np.exp(-((np.log(np.maximum(freqs, 1.0) / center)) ** 2) / (2 * width ** 2))
    spectrum = np.fft.rfft(signal, axis=0) * gain[:, None]
    return np.fft.irfft(spectrum, n=n, axis=0)


def render_pad(root_midi, intervals, duration, sr):
    n = int(duration * sr)
    t = np.arange(n) / sr
    mix = np.zeros((n, 2), dtype=np.float64)
    rng = np.random.default_rng(root_midi * 13 + len(intervals) * 7)

    # 1. detuned saw ensemble
    for interval, gain in zip(intervals, GAINS):
        base = midi_to_hz(root_midi + interval)
        for cents, pan in zip(DETUNE, PANS):
            freq = snapped(base * (2.0 ** (cents / 1200.0)), n, sr)
            phase = (freq * t + rng.random()) % 1.0
            saw = 2.0 * phase - 1.0
            tri = 2.0 * np.abs(2.0 * (phase - np.floor(phase + 0.5))) - 1.0
            voice = 0.45 * tri + 0.55 * saw
            left = gain * math.sqrt((1.0 - pan) / 2.0)
            right = gain * math.sqrt((1.0 + pan) / 2.0)
            mix[:, 0] += voice * left
            mix[:, 1] += voice * right

    mix = lowpass(mix, 3600.0, sr)

    # 1b. upper-mid layer: third and ninth an octave up, for presence
    for interval, gain in ((16, 0.05), (26, 0.03)):
        base = midi_to_hz(root_midi + interval + 12)
        for cents, pan in ((-5.0, -0.6), (5.0, 0.6)):
            freq = snapped(base * (2.0 ** (cents / 1200.0)), n, sr)
            phase = (freq * t + rng.random()) % 1.0
            saw = 2.0 * phase - 1.0
            left = gain * math.sqrt((1.0 - pan) / 2.0)
            right = gain * math.sqrt((1.0 + pan) / 2.0)
            mix[:, 0] += saw * left
            mix[:, 1] += saw * right

    # 3. normalise the body to unit RMS so the layers below stay predictable
    mix /= np.sqrt(np.mean(mix ** 2)) + 1e-9

    # 4. glassy shimmer: high chord tones, slowly breathing
    for mult, gain, pan, rate in ((4.0, 0.020, -0.65, 3.0), (6.0, 0.014, 0.65, 2.0), (8.0, 0.010, 0.0, 5.0)):
        freq = snapped(midi_to_hz(root_midi) * mult, n, sr)
        wave_ = np.sin(2.0 * np.pi * freq * t)
        wave_ *= 0.65 + 0.35 * np.sin(2.0 * np.pi * rate * t / duration + rng.random() * 6.28)
        left = gain * math.sqrt((1.0 - pan) / 2.0)
        right = gain * math.sqrt((1.0 + pan) / 2.0)
        mix[:, 0] += wave_ * left
        mix[:, 1] += wave_ * right

    # 5. air: a whisper of filtered noise, slowly breathing
    air = bandpass(rng.standard_normal((n, 2)), 2500.0, 9000.0, sr)
    air /= np.std(air) + 1e-9
    air *= (0.8 + 0.2 * np.sin(2.0 * np.pi * 2.0 * t / duration))[:, None]
    mix += air * 0.06

    # 6. slow breathing of the whole pad
    mix *= (0.88 + 0.12 * np.sin(2.0 * np.pi * 2.0 * t / duration + 0.7))[:, None]

    # 7. three-tap chorus for width and movement
    wet = np.zeros_like(mix)
    for index, (ms, depth, phase) in enumerate(((11.0, 2.5, 0.0), (17.0, 3.0, 2.1), (23.0, 2.0, 4.2))):
        delay = (ms / 1000.0 + depth / 1000.0 * np.sin(2.0 * np.pi * (index + 2) * t / duration + phase)) * sr
        idx = (np.arange(n) - delay) % n
        wet[:, 0] += np.interp(idx, np.arange(n), mix[:, 0], period=n)
        wet[:, 1] += np.interp(idx, np.arange(n), mix[:, 1], period=n)
    mix = 0.72 * mix + 0.28 * (wet / 3.0)

    # 8. wide hall, circular so the tail wraps into the loop start
    ir = make_ir(3.2, sr)
    ir_spec = np.fft.rfft(ir, n=n, axis=0)
    dry = mix
    wet = np.fft.irfft(np.fft.rfft(dry, axis=0) * ir_spec, n=n, axis=0)
    wet *= np.sqrt(np.mean(dry ** 2)) / (np.sqrt(np.mean(wet ** 2)) + 1e-9)
    mix = 0.70 * dry + 0.48 * wet

    # 9. carve out the mud and add air: the bass and kick live down there
    mix = highpass(mix, 150.0, sr)
    mix = low_shelf(mix, 250.0, 2.5, sr)
    mix = presence(mix, 2600.0, -3.0, sr)

    # 10. widen the stereo image, then keep some mono content
    mid = mix.mean(axis=1, keepdims=True)
    side = (mix[:, 0] - mix[:, 1]) * 0.5
    side *= 1.45
    mix = np.stack([mid[:, 0] + side, mid[:, 0] - side], axis=1)
    mix = 0.88 * mix + 0.12 * mid

    peak = np.max(np.abs(mix)) + 1e-9
    mix = mix / peak * 0.78

    # 11. start the loop at a quiet point so triggering the clip does not pop
    window = int(0.4 * sr)
    energy = np.abs(mix[:window]).sum(axis=1)
    mix = np.roll(mix, -int(np.argmin(energy)), axis=0)
    return mix


def write_wav(path, data, sr):
    pcm = (np.clip(data, -1.0, 1.0) * 32767.0).astype("<i2")
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(2)
        handle.setsampwidth(2)
        handle.setframerate(sr)
        handle.writeframes(pcm.tobytes())


README = """Worship Pads — подложки для Ableton Live
=======================================

24 файла: мажорный и минорный аккорд на каждую из 12 нот (C…B).
Длительность 20 секунд, но каждый файл зацикливается бесшовно — включите
Loop в Ableton и держите сколько нужно.

Аккорд — add9, разложенный на три октавы (основа, квинта, октава, терция,
квинта, октава вверх, терция вверх), основа в районе C4. Тембр мягкий:
треугольник с небольшой пилой, тёплый низ, срез верхов на 3,6 кГц — никакой
резкости, только плотная середина и лёгкий воздух.

Как пользоваться
----------------
1. Перетащите нужный пэд на аудиодорожку (лучше одну дорожку специально
   под пэды).
2. Loop на клипе включён по умолчанию; Warp можно выключить — пэд не
   привязан к темпу.
3. Громкость — примерно -18…-12 дБ, чтобы не забивал речь.

Как включать с планшета
-----------------------
Разложите пэды по сценам (например, сцена «Pad C» с клипом C Major) —
и запускайте их из вкладки «Клипы» в Worship Mixer. Один тап — играет,
второй — стоп.

Совет: держите на дорожке пэд в тональности следующей песни — переход
между песнями идёт без тишины.
"""


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default=str(Path.home() / "Music" / "Ableton" / "User Library" / "Samples" / "Worship Pads"))
    parser.add_argument("--duration", type=float, default=DURATION)
    parser.add_argument("--root-octave", type=int, default=4, help="MIDI-октава основы (4 = C4)")
    args = parser.parse_args()

    out = Path(os.path.expanduser(args.out))
    out.mkdir(parents=True, exist_ok=True)

    print("")
    print("  Генерирую пэды…")
    print("  Папка: %s" % out)
    print("")

    root_midi = 12 * (args.root_octave + 1)  # 4 -> C4 = 60
    total = 0
    for index, name in enumerate(NOTES):
        # keep every key in the same register: drop an octave above F
        root = root_midi + index
        if root > 65:
            root -= 12
        for label, intervals in (("Major", MAJOR), ("Minor", MINOR)):
            data = render_pad(root, intervals, args.duration, SR)
            path = out / ("%s %s Pad.wav" % (name, label))
            write_wav(path, data, SR)
            total += 1
            print("  · %s" % path.name)

    (out / "README.txt").write_text(README, encoding="utf-8")
    print("")
    print("  Готово: %d файлов" % total)
    print("")


if __name__ == "__main__":
    main()
