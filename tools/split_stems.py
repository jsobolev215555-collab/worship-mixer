#!/usr/bin/env python3
"""Split a mixed backing track into separate stems with Demucs.

    python3 tools/split_stems.py "song.mp3" [more files...] [--four] [--vocals-only]

Output goes to ~/Music/WorshipMixer Stems/<song>/ with numbered WAV files, so
you can drag the whole folder into Ableton Live and get one track per stem.
"""

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VENV_PY = ROOT / "tools" / ".venv" / "bin" / "python"
OUT_ROOT = Path.home() / "Music" / "WorshipMixer Stems"

SIX_STEMS = [
    ("vocals", "1 Vocals"),
    ("drums", "2 Drums"),
    ("bass", "3 Bass"),
    ("guitar", "4 Guitar"),
    ("piano", "5 Keys"),
    ("other", "6 Other"),
]
FOUR_STEMS = [
    ("vocals", "1 Vocals"),
    ("drums", "2 Drums"),
    ("bass", "3 Bass"),
    ("other", "4 Other"),
]

README = """Worship Mixer — stems for Ableton Live
=====================================

Эти файлы — одна минусовка, разобранная на отдельные дорожки.

Как загрузить в Ableton:
1. Откройте Live и создайте по дорожке на каждый файл (или просто перетащите
   все файлы сразу в Session/Arrangement — Live создаст дорожку на файл).
2. Назовите дорожки как файлы: Vocals, Drums, Bass, Guitar, Keys, Other.
3. В Worship Mixer эти дорожки появятся как каналы — их можно гасить по одной.

Совет: если живьём играет гитара — гасите Guitar, если поют вокалисты — Vocals.
Остальное оставляйте как подложку.
"""


def fail(message):
    print("\n  ! " + message + "\n")
    return 1


def ensure_ffmpeg():
    """Demucs needs executables named `ffmpeg` and `ffprobe` in PATH."""
    try:
        import imageio_ffmpeg
    except ImportError:
        return False

    exe = Path(imageio_ffmpeg.get_ffmpeg_exe())
    bindir = Path(__file__).resolve().parent / ".bin"
    bindir.mkdir(exist_ok=True)

    link = bindir / "ffmpeg"
    if link.is_symlink() or link.exists():
        link.unlink()
    try:
        link.symlink_to(exe)
    except OSError:
        shutil.copy2(exe, link)

    probe = bindir / "ffprobe"
    shim = Path(__file__).resolve().parent / "ffprobe_shim.py"
    if not probe.exists() or probe.stat().st_size != shim.stat().st_size:
        shutil.copy2(shim, probe)
    probe.chmod(0o755)

    os.environ["PATH"] = str(bindir) + os.pathsep + os.environ.get("PATH", "")
    return True


def save_wav(wav, path, samplerate=None, channels=None, bits_per_sample=16,
             clip="rescale", as_float=False, preset=2, **kwargs):
    """Demucs writes through torchaudio; we write PCM WAV ourselves so the
    tool works without torchaudio's ffmpeg/torchcodec backend."""
    import numpy as np
    from demucs.audio import prevent_clip

    wav = prevent_clip(wav, mode=clip)
    data = wav.detach().cpu().numpy() if hasattr(wav, "detach") else np.asarray(wav)
    if data.ndim == 1:
        data = data[None, :]
    data = np.clip(data, -1.0, 1.0)
    pcm = (data.T * 32767.0).astype("<i2")
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(pcm.shape[1])
        handle.setsampwidth(2)
        handle.setframerate(int(samplerate or 44100))
        handle.writeframes(pcm.tobytes())


def convert_input(source, destination):
    """Demucs mishandles mono input; normalise everything to 44.1k stereo WAV."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg not found")
    subprocess.run(
        [ffmpeg, "-y", "-i", str(source), "-vn", "-ac", "2", "-ar", "44100",
         "-c:a", "pcm_s16le", str(destination)],
        check=True,
        capture_output=True,
    )


def run_demucs(path, model, two_stems, out_dir):
    import demucs.separate as separator
    import demucs.audio as audio

    separator.save_audio = save_wav
    audio.save_audio = save_wav

    argv = ["demucs", "-n", model, "-d", "cpu", "-o", str(out_dir)]
    if two_stems:
        argv += ["--two-stems", "vocals"]
    argv.append(str(path))

    previous = sys.argv
    sys.argv = argv
    try:
        separator.main()
    except SystemExit as exc:
        return exc.code in (0, None)
    finally:
        sys.argv = previous
    return True


def split_one(path, model, two_stems, out_root):
    name = path.stem
    target = out_root / name
    if target.exists():
        shutil.rmtree(target)
    target.mkdir(parents=True, exist_ok=True)

    tmp = Path(tempfile.mkdtemp(prefix="wm-stems-"))
    prepared = tmp / (name + ".wav")

    print("  Разбираю: %s" % path.name)
    print("  Это может занять пару минут…\n")
    try:
        convert_input(path, prepared)
    except Exception as error:
        print("  ! Не удалось прочитать файл: %s" % error)
        shutil.rmtree(tmp, ignore_errors=True)
        return False

    if not run_demucs(prepared, model, two_stems, tmp):
        shutil.rmtree(tmp, ignore_errors=True)
        return False

    produced = tmp / model / name
    if not produced.exists():
        # demucs sometimes normalises the track name
        candidates = list((tmp / model).glob("*"))
        if not candidates:
            shutil.rmtree(tmp, ignore_errors=True)
            return False
        produced = candidates[0]

    mapping = FOUR_STEMS if two_stems else (FOUR_STEMS if model == "htdemucs" else SIX_STEMS)
    written = []
    for source, label in mapping:
        src = produced / (source + ".wav")
        if not src.exists():
            continue
        dst = target / (label + ".wav")
        shutil.copy2(src, dst)
        written.append(dst.name)

    (target / "README.txt").write_text(README, encoding="utf-8")
    shutil.rmtree(tmp, ignore_errors=True)

    print("  Готово: %s" % target)
    for item in written:
        print("    · " + item)
    print("")
    return True


def main():
    parser = argparse.ArgumentParser(description="Разбор минусовки на дорожки")
    parser.add_argument("files", nargs="*", help="аудиофайлы")
    parser.add_argument("--four", action="store_true", help="4 дорожки вместо 6")
    parser.add_argument("--vocals-only", action="store_true", help="только вокал и минус")
    parser.add_argument("--out", default=str(OUT_ROOT), help="куда положить результат")
    parser.add_argument("--from-tracks", action="store_true",
                        help="разобрать всё из папки ~/Music/WorshipMixer/Минусовки")
    args = parser.parse_args()

    os.environ.setdefault("TORCH_HOME", str(ROOT / "tools" / "models"))

    if args.from_tracks:
        inbox = Path.home() / "Music" / "WorshipMixer" / "Минусовки"
        inbox.mkdir(parents=True, exist_ok=True)
        found = sorted(
            p for p in inbox.iterdir()
            if p.is_file() and p.suffix.lower() in (".wav", ".mp3", ".m4a", ".aif", ".aiff", ".flac", ".ogg")
        )
        if not found:
            return fail("В папке «Минусовки» нет аудиофайлов: %s" % inbox)
        args.files = [str(p) for p in found]

    if not args.files:
        return fail("Не выбраны файлы. Перетащите минусовку на split-stems.command или запустите с --from-tracks.")

    if not VENV_PY.exists():
        return fail(
            "Не найден Demucs. Запустите install-stems.command один раз — он всё поставит."
        )

    ensure_ffmpeg()
    model = "htdemucs" if (args.four or args.vocals_only) else "htdemucs_6s"
    two_stems = bool(args.vocals_only)

    out_root = Path(args.out).expanduser().resolve()
    out_root.mkdir(parents=True, exist_ok=True)
    print("")
    print("  Worship Mixer — разбор минусовки на дорожки")
    print("  ------------------------------------------")

    ok = 0
    for raw in args.files:
        path = Path(raw).expanduser().resolve()
        if not path.exists():
            print("  ! Файл не найден: %s" % path)
            continue
        if split_one(path, model, two_stems, out_root):
            ok += 1

    print("  ------------------------------------------")
    print("  Разобрано файлов: %d" % ok)
    print("  Папка: %s" % out_root)
    print("")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
