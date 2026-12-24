#!/usr/bin/env python3
"""Cut an audio file into sections.

    python3 tools/cut_sections.py "track.wav" --sections '[{"time":0,"label":"Intro"},...]' --out DIR
"""

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path


def safe_name(name):
    cleaned = re.sub(r'[\\/:*?"<>|]', " ", str(name)).strip()
    return cleaned[:60] or "part"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("file")
    parser.add_argument("--sections", required=True, help="JSON: [{time, label}]")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    try:
        import imageio_ffmpeg
    except ImportError:
        print(json.dumps({"ok": False, "error": "imageio-ffmpeg не установлен"}, ensure_ascii=False))
        return 1

    try:
        sections = sorted(json.loads(args.sections), key=lambda item: float(item.get("time", 0)))
    except Exception as error:
        print(json.dumps({"ok": False, "error": "плохой список секций: %s" % error}, ensure_ascii=False))
        return 1

    if not sections:
        print(json.dumps({"ok": False, "error": "нет секций"}, ensure_ascii=False))
        return 1

    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    written = []
    for index, section in enumerate(sections):
        start = max(0.0, float(section.get("time", 0)))
        end = None
        if index + 1 < len(sections):
            end = float(sections[index + 1].get("time", 0))
            if end <= start + 0.1:
                continue
        label = safe_name(section.get("label") or "Часть %d" % (index + 1))
        name = "%02d %s.wav" % (index + 1, label)
        command = [ffmpeg, "-y", "-v", "error", "-i", args.file, "-ss", "%.3f" % start]
        if end is not None:
            command += ["-to", "%.3f" % end]
        command += ["-c:a", "pcm_s16le", str(out_dir / name)]
        result = subprocess.run(command, capture_output=True, text=True)
        if result.returncode != 0:
            print(json.dumps({"ok": False, "error": result.stderr[-400:]}, ensure_ascii=False))
            return 1
        written.append(name)

    print(json.dumps({"ok": True, "dir": str(out_dir), "files": written}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
