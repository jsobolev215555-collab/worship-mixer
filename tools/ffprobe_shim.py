#!/usr/bin/env python3
"""Minimal ffprobe replacement used by Demucs.

Demucs calls `ffprobe -i FILE -show_entries ... -of json` just to learn the
duration and the audio stream layout.  We do not ship ffprobe (it is a ~40 MB
download), but we do ship ffmpeg, and `ffmpeg -i FILE` prints the same facts.
This script parses that output and prints the JSON Demucs expects.
"""

import json
import re
import shutil
import subprocess
import sys


def describe(path):
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        sys.exit("ffmpeg not found")
    proc = subprocess.run(
        [ffmpeg, "-hide_banner", "-i", path],
        capture_output=True,
        text=True,
        errors="replace",
    )
    text = proc.stderr or ""

    duration = 0.0
    match = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", text)
    if match:
        duration = int(match.group(1)) * 3600 + int(match.group(2)) * 60 + float(match.group(3))

    streams = []
    for line in text.splitlines():
        line = line.strip()
        if not line.startswith("Stream #") or "Audio:" not in line:
            continue
        rate_match = re.search(r"(\d+)\s*Hz", line)
        rate = int(rate_match.group(1)) if rate_match else 44100
        channels = 2
        if re.search(r",\s*mono\b", line):
            channels = 1
        elif re.search(r",\s*stereo\b", line):
            channels = 2
        else:
            layout = re.search(r"(\d)\.(\d)", line)
            if layout:
                channels = int(layout.group(1)) + int(layout.group(2))
        streams.append({
            "index": len(streams),
            "codec_type": "audio",
            "sample_rate": str(rate),
            "channels": channels,
        })

    if not streams:
        streams = [{"index": 0, "codec_type": "audio", "sample_rate": "44100", "channels": 2}]

    return {"format": {"duration": str(duration)}, "streams": streams}


def main():
    args = sys.argv[1:]
    if not args:
        print(json.dumps({"format": {"duration": "0"}, "streams": []}))
        return 0
    print(json.dumps(describe(args[-1])))
    return 0


if __name__ == "__main__":
    sys.exit(main())
