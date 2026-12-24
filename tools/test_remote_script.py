#!/usr/bin/env python3
"""Offline test for the WorshipMixer remote script.

Builds a fake Live API, loads remote-script/WorshipMixer/__init__.py, and
talks to it over the real TCP socket.  No Ableton required.

    python3 tools/test_remote_script.py
"""

import importlib.util
import json
import os
import socket
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "remote-script", "WorshipMixer", "__init__.py")
PORT = int(os.environ.get("WM_TEST_PORT", "9101"))


# --------------------------------------------------------------------------
# fake Live API
# --------------------------------------------------------------------------

class Param:
    def __init__(self, value):
        self.value = value


class Mixer:
    def __init__(self):
        self.volume = Param(0.8)
        self.panning = Param(0.0)
        self.sends = [Param(0.2), Param(0.1)]


class Clip:
    def __init__(self, name):
        self.name = name


class Slot:
    def __init__(self, has_clip=False, name=""):
        self.has_clip = has_clip
        self.is_playing = False
        self.is_triggered = False
        self.clip = Clip(name) if has_clip else None

    def fire(self):
        if not self.has_clip:
            raise RuntimeError("no clip")
        self.is_playing = True

    def stop(self):
        self.is_playing = False


class Cue:
    def __init__(self, name, time):
        self.name = name
        self.time = time


class Scene:
    def __init__(self, name, index):
        self.name = name
        self.index = index
        self.is_empty = False
        self.fired = 0

    def fire(self):
        self.fired += 1


class Track:
    def __init__(self, name, color, kind="track", slots=4):
        self.name = name
        self.color = color
        self.kind = kind
        self.mute = False
        self.solo = False
        self.arm = False
        self.mixer_device = Mixer()
        self.clip_slots = [Slot(has_clip=(i % 2 == 0), name="%s %d" % (name, i)) for i in range(slots)]
        self.is_foldable = False
        self.is_grouped = False
        self.output_meter_left = 0.0
        self.output_meter_right = 0.0


class Song:
    def __init__(self):
        self.name = "Test Set"
        self.tempo = 72.0
        self.is_playing = False
        self.signature_numerator = 4
        self.signature_denominator = 4
        self.current_song_time = 0.0
        self.tracks = [
            Track("Kick", 0xE11D48),
            Track("Bass", 0x8B5CF6),
            Track("Pad", 0x14B8A6),
        ]
        self.return_tracks = [Track("Reverb", 0x38BDF8, kind="return", slots=4)]
        self.master_track = Track("Master", 0xF8FAFC, kind="master", slots=0)
        self.scenes = [Scene("Intro", 0), Scene("Verse", 1), Scene("Chorus", 2)]
        self.cue_points = [
            Cue("Test Set - Intro", 0.0),
            Cue("Test Set - Verse", 16.0),
            Cue("Test Set - Chorus", 32.0),
        ]
        self.song_length = 64.0
        self.loop = False
        self.record_mode = False
        self.stopped = 0

    def start_playing(self):
        self.is_playing = True

    def stop_playing(self):
        self.is_playing = False
        self.stopped += 1

    def stop_all_clips(self):
        for track in self.tracks:
            for slot in track.clip_slots:
                slot.is_playing = False


class CInstance:
    def __init__(self, song):
        self._song = song
        self.logs = []

    def song(self):
        return self._song

    def schedule_message(self, delay, callback, *args):
        callback(*args)

    def log_message(self, message):
        self.logs.append(message)


# --------------------------------------------------------------------------

class Client:
    def __init__(self, port):
        self.sock = socket.create_connection(("127.0.0.1", port), timeout=3)
        self.sock.settimeout(3)
        self.buffer = b""
        self.next_id = 1

    def call(self, **payload):
        payload["id"] = self.next_id
        self.next_id += 1
        self.sock.sendall((json.dumps(payload) + "\n").encode("utf-8"))
        while b"\n" not in self.buffer:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError("connection closed")
            self.buffer += chunk
        line, self.buffer = self.buffer.split(b"\n", 1)
        return json.loads(line.decode("utf-8"))

    def close(self):
        self.sock.close()


def wait_for_port(port, timeout=5.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            socket.create_connection(("127.0.0.1", port), timeout=0.2).close()
            return True
        except OSError:
            time.sleep(0.05)
    return False


def main():
    spec = importlib.util.spec_from_file_location("worship_mixer", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.PORT = PORT  # не мешаем настоящему Ableton на 9001

    song = Song()
    instance = module.create_instance(CInstance(song))

    if not wait_for_port(PORT):
        print("FAIL: remote script did not open port %d" % PORT)
        return 1

    failures = []

    def check(name, condition, detail=""):
        if condition:
            print("  ok   %s" % name)
        else:
            print("  FAIL %s %s" % (name, detail))
            failures.append(name)

    client = Client(PORT)

    state = client.call(cmd="state")["state"]
    check("state.connected", state["connected"] is True)
    check("state.tracks", len(state["tracks"]) == 5, len(state["tracks"]))
    check("state.master", state["tracks"][-1]["id"] == "m")
    check("state.return", state["tracks"][3]["id"] == "r0")
    check("state.scenes", len(state["scenes"]) == 3)
    check("state.clips", len(state["clips"]) == 3 and len(state["clips"][0]) == 3)
    check("state.color", state["tracks"][0]["color"] == "#e11d48", state["tracks"][0]["color"])

    check("mute", client.call(cmd="mute", track="t1", value=True)["ok"] and song.tracks[1].mute)
    check("unmute", client.call(cmd="mute", track="t1", value=False)["ok"] and not song.tracks[1].mute)
    check("solo", client.call(cmd="solo", track="t0", value=True)["ok"] and song.tracks[0].solo)
    check("arm", client.call(cmd="arm", track="t0", value=True)["ok"] and song.tracks[0].arm)

    client.call(cmd="volume", track="t0", value=0.42)
    check("volume", abs(song.tracks[0].mixer_device.volume.value - 0.42) < 1e-6)
    client.call(cmd="pan", track="t0", value=-0.5)
    check("pan", abs(song.tracks[0].mixer_device.panning.value + 0.5) < 1e-6)
    client.call(cmd="send", track="t0", send=1, value=0.9)
    check("send", abs(song.tracks[0].mixer_device.sends[1].value - 0.9) < 1e-6)

    client.call(cmd="fire_scene", index=2)
    check("fire_scene", song.scenes[2].fired == 1)

    client.call(cmd="fire_clip", track=0, scene=0)
    check("fire_clip", song.tracks[0].clip_slots[0].is_playing)
    client.call(cmd="stop_clip", track=0, scene=0)
    check("stop_clip", not song.tracks[0].clip_slots[0].is_playing)
    check("fire empty slot is a no-op", client.call(cmd="fire_clip", track=0, scene=1)["ok"] is True)

    client.call(cmd="play")
    check("play", song.is_playing)
    client.call(cmd="stop")
    check("stop", not song.is_playing and song.stopped == 1)

    client.call(cmd="tempo", value=68)
    check("tempo", abs(song.tempo - 68) < 1e-6)

    check("cues", len(state["cues"]) == 3 and state["cues"][1]["time"] == 16.0)
    check("song.length", state["song"]["length"] == 64.0)
    check("song.loop field", state["song"]["loop"] is False)
    check("song.record field", state["song"]["record"] is False)

    client.call(cmd="loop", value=True)
    check("loop on", song.loop is True)
    client.call(cmd="loop", value=False)
    check("loop off", song.loop is False)
    client.call(cmd="record", value=True)
    check("record on", song.record_mode is True)
    client.call(cmd="record", value=False)
    check("record off", song.record_mode is False)

    client.call(cmd="jump_to_cue", index=2, play=True)
    check("jump_to_cue", abs(song.current_song_time - 32.0) < 1e-6)
    check("jump_to_cue plays", song.is_playing)
    client.call(cmd="stop")

    meters = client.call(cmd="meters")["meters"]
    check("meters", "t0" in meters and "m" in meters)

    bad = client.call(cmd="nope")
    check("unknown command", bad["ok"] is False)

    bad_track = client.call(cmd="mute", track="t99", value=True)
    check("bad track", bad_track["ok"] is False)

    client.close()
    instance.disconnect()

    print("")
    if failures:
        print("%d failure(s)" % len(failures))
        return 1
    print("all checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
