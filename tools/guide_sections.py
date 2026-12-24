#!/usr/bin/env python3
"""Find spoken section cues in a click/guide track.

    python3 tools/guide_sections.py "guide.wav" [--model small]

Prints JSON: {"duration": 231.4, "sections": [{"time": 0.0, "label": "Intro", "text": "intro"}]}
"""

import argparse
import json
from difflib import SequenceMatcher
import os
import re
import sys
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
os.environ.setdefault("HF_HOME", str(ROOT / "tools" / "models" / "hf"))

# cue words -> canonical section name
KEYWORDS = {
    # English
    "intro": "Intro",
    "verse": "Verse",
    "chorus": "Chorus",
    "pre chorus": "Pre-Chorus",
    "prechorus": "Pre-Chorus",
    "post chorus": "Post-Chorus",
    "bridge": "Bridge",
    "breakdown": "Breakdown",
    "instrumental": "Instrumental",
    "interlude": "Interlude",
    "outro": "Outro",
    "ending": "Ending",
    "tag": "Tag",
    "turnaround": "Turnaround",
    "vamp": "Vamp",
    "solo": "Solo",
    "rap": "Rap",
    "refrain": "Refrain",
    "acapella": "Acapella",
    "a cappella": "Acapella",
    "exhortation": "Exhortation",
    # Russian
    "интро": "Intro",
    "интра": "Intro",
    "индра": "Intro",
    "интер": "Intro",
    "вступление": "Intro",
    "начало": "Intro",
    "куплет": "Verse",
    "куплеты": "Verse",
    "запев": "Verse",
    "припев": "Chorus",
    "припевы": "Chorus",
    "предприпев": "Pre-Chorus",
    "бридж": "Bridge",
    "мост": "Bridge",
    "брейкдаун": "Breakdown",
    "проигрыш": "Instrumental",
    "интерлюдия": "Interlude",
    "аутро": "Outro",
    "концовка": "Outro",
    "окончание": "Ending",
    "тег": "Tag",
    "тэг": "Tag",
    "вамп": "Vamp",
    "соло": "Solo",
    "рэп": "Rap",
    "рефрен": "Refrain",
    "акапелла": "Acapella",
    "а капелла": "Acapella",
    "наставление": "Exhortation",
}

SINGLE_WORDS = {key: label for key, label in KEYWORDS.items() if " " not in key}


def normalize(text):
    text = unicodedata.normalize("NFKC", text or "").lower().replace("ё", "е")
    text = re.sub(r"[^\w\s]", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def fuzzy(a, b):
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    return SequenceMatcher(None, a, b).ratio()


def match_label(text):
    normalized = normalize(text)
    if not normalized:
        return None
    for key, label in KEYWORDS.items():
        if " " in key and key in normalized:
            return label
    for key, label in KEYWORDS.items():
        if " " not in key and re.search(r"\b" + re.escape(key) + r"\b", normalized):
            return label
    best = (0.0, None)
    for word in normalized.split():
        if len(word) < 4:
            continue
        for key, label in SINGLE_WORDS.items():
            if abs(len(word) - len(key)) > 3:
                continue
            score = fuzzy(word, key)
            if score > best[0]:
                best = (score, label)
    return best[1] if best[0] >= 0.76 else None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("file")
    parser.add_argument("--model", default="small")
    args = parser.parse_args()

    try:
        from faster_whisper import WhisperModel
    except ImportError:
        print(json.dumps({"error": "faster-whisper не установлен"}))
        return 1

    model = WhisperModel(args.model, device="cpu", compute_type="int8")
    segments, info = model.transcribe(
        args.file,
        language=None,
        word_timestamps=True,
        vad_filter=True,
        beam_size=5,
        condition_on_previous_text=False,
    )

    markers = []
    for segment in segments:
        words = list(segment.words or [])
        if words:
            for word in words:
                label = match_label(word.word)
                if label:
                    markers.append({
                        "time": round(float(word.start), 2),
                        "label": label,
                        "text": (word.word or "").strip(),
                    })
        else:
            label = match_label(segment.text)
            if label:
                markers.append({
                    "time": round(float(segment.start), 2),
                    "label": label,
                    "text": (segment.text or "").strip(),
                })

    sections = []
    for marker in markers:
        if sections and marker["time"] - sections[-1]["time"] < 2.0:
            continue
        sections.append(marker)

    print(json.dumps({
        "duration": round(float(getattr(info, "duration", 0.0)), 2),
        "sections": sections,
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
