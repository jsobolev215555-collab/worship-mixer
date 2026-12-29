# -*- coding: utf-8 -*-
"""WorshipMixer -- remote control bridge for Ableton Live.

Live loads this file as a Control Surface ("WorshipMixer").  It opens a tiny
newline-delimited JSON service on 127.0.0.1:9001.  The companion Node.js
server (../server) polls that service for the state of the Live Set and sends
commands back (mute, solo, arm, volume, scene/clip launch, transport).

All calls into the Live API happen on Live's main thread: the socket threads
only enqueue requests, and the queue is drained from ``update_display`` and
from ``schedule_message`` callbacks.
"""

import json
import socket
import threading
import traceback

try:
    import queue
except ImportError:  # pragma: no cover - Python 2 fallback
    import Queue as queue

HOST = "127.0.0.1"
PORT = 9001
MAX_SCENES = 48
MAX_CLIENTS = 16


def create_instance(c_instance):
    return WorshipMixer(c_instance)


def _safe(fn, default=None):
    try:
        return fn()
    except Exception:
        return default


class WorshipMixer(object):

    def __init__(self, c_instance):
        self._c_instance = c_instance
        self._song = c_instance.song()
        self._queue = queue.Queue()
        self._clients = []
        self._clients_lock = threading.Lock()
        self._server_socket = None
        self._running = True
        self._start_server()

    # ------------------------------------------------------------------
    # networking
    # ------------------------------------------------------------------

    def _start_server(self):
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind((HOST, PORT))
            sock.listen(MAX_CLIENTS)
            self._server_socket = sock
            thread = threading.Thread(target=self._accept_loop)
            thread.daemon = True
            thread.start()
            self._log("WorshipMixer listening on %s:%s" % (HOST, PORT))
        except Exception as exc:
            self._log("WorshipMixer could not open port %s: %s" % (PORT, exc))

    def _accept_loop(self):
        while self._running:
            try:
                conn, _addr = self._server_socket.accept()
            except Exception:
                break
            try:
                conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except Exception:
                pass
            with self._clients_lock:
                if len(self._clients) >= MAX_CLIENTS:
                    try:
                        conn.close()
                    except Exception:
                        pass
                    continue
                self._clients.append(conn)
            thread = threading.Thread(target=self._client_loop, args=(conn,))
            thread.daemon = True
            thread.start()

    def _client_loop(self, conn):
        buffer = b""
        while self._running:
            try:
                chunk = conn.recv(65536)
            except Exception:
                break
            if not chunk:
                break
            buffer += chunk
            while b"\n" in buffer:
                line, buffer = buffer.split(b"\n", 1)
                line = line.strip()
                if not line:
                    continue
                try:
                    request = json.loads(line.decode("utf-8"))
                except Exception:
                    continue
                if not isinstance(request, dict):
                    continue
                self._queue.put((request, conn))
                try:
                    self._c_instance.schedule_message(0, self._drain)
                except Exception:
                    pass
        with self._clients_lock:
            try:
                self._clients.remove(conn)
            except ValueError:
                pass
        try:
            conn.close()
        except Exception:
            pass

    def _send(self, conn, payload):
        try:
            data = (json.dumps(payload) + "\n").encode("utf-8")
            conn.sendall(data)
        except Exception:
            with self._clients_lock:
                try:
                    self._clients.remove(conn)
                except ValueError:
                    pass
            try:
                conn.close()
            except Exception:
                pass

    # ------------------------------------------------------------------
    # main-thread work
    # ------------------------------------------------------------------

    def _drain(self):
        while True:
            try:
                request, conn = self._queue.get_nowait()
            except queue.Empty:
                return
            try:
                response = self._dispatch(request)
            except Exception as exc:
                response = {
                    "id": request.get("id"),
                    "ok": False,
                    "error": "%s: %s" % (type(exc).__name__, exc),
                }
            self._send(conn, response)

    def update_display(self):
        self._drain()

    def disconnect(self):
        self._running = False
        try:
            if self._server_socket is not None:
                self._server_socket.close()
        except Exception:
            pass
        with self._clients_lock:
            clients = list(self._clients)
            self._clients = []
        for conn in clients:
            try:
                conn.close()
            except Exception:
                pass
        self._log("WorshipMixer stopped")

    # ------------------------------------------------------------------
    # state
    # ------------------------------------------------------------------

    def _state(self, include_clips=True):
        song = self._song
        tracks = []
        for index, track in enumerate(song.tracks):
            tracks.append(self._track_state(track, "t%d" % index, index, "track"))
        for index, track in enumerate(song.return_tracks):
            tracks.append(self._track_state(track, "r%d" % index, index, "return"))
        tracks.append(self._track_state(song.master_track, "m", -1, "master"))

        scenes = []
        for index, scene in enumerate(list(song.scenes)[:MAX_SCENES]):
            scenes.append({
                "index": index,
                "name": _safe(lambda s=scene: s.name, ""),
                "empty": bool(_safe(lambda s=scene: s.is_empty, False)),
                "tempo": round(_safe(lambda s=scene: s.tempo, 0.0), 2),
                "tempo_enabled": bool(_safe(lambda s=scene: s.tempo_enabled, False)),
            })

        cues = []
        for index, cue in enumerate(_safe(lambda: list(song.cue_points), []) or []):
            cues.append({
                "index": index,
                "name": _safe(lambda c=cue: c.name, ""),
                "time": round(_safe(lambda c=cue: c.time, 0.0), 4),
            })

        state = {
            "connected": True,
            "song": {
                "name": _safe(lambda: song.name, ""),
                "tempo": round(_safe(lambda: song.tempo, 120.0), 2),
                "playing": bool(_safe(lambda: song.is_playing, False)),
                "signature": "%s/%s" % (
                    _safe(lambda: song.signature_numerator, 4),
                    _safe(lambda: song.signature_denominator, 4),
                ),
                "position": round(_safe(lambda: song.current_song_time, 0.0), 2),
                "length": round(_safe(lambda: song.song_length, 0.0), 2),
                "loop": bool(_safe(lambda: song.loop, False)),
                "record": bool(_safe(lambda: song.record_mode, False)),
            },
            "tracks": tracks,
            "scenes": scenes,
            "cues": cues,
        }
        if include_clips:
            state["clips"] = self._clips(len(scenes))
        return state

    def _track_state(self, track, track_id, index, kind):
        mixer = track.mixer_device
        sends = []
        for send in mixer.sends:
            sends.append(round(_safe(lambda s=send: s.value, 0.0), 3))

        group = None
        try:
            if getattr(track, "is_grouped", False):
                parent = track.group_track
                group = list(self._song.tracks).index(parent)
        except Exception:
            group = None

        return {
            "id": track_id,
            "index": index,
            "kind": kind,
            "name": _safe(lambda: track.name, ""),
            "color": self._color(track),
            "mute": bool(_safe(lambda: track.mute, False)),
            "solo": bool(_safe(lambda: track.solo, False)),
            "arm": bool(_safe(lambda: track.arm, False)) if kind == "track" else False,
            "volume": round(_safe(lambda: mixer.volume.value, 0.8), 3),
            "pan": round(_safe(lambda: mixer.panning.value, 0.0), 3),
            "sends": sends,
            "group": group,
            "foldable": bool(_safe(lambda: track.is_foldable, False)),
        }

    def _color(self, track):
        value = _safe(lambda: track.color, None)
        if isinstance(value, int):
            return "#%06x" % (value & 0xFFFFFF)
        return "#64748b"

    def _clips(self, scene_count):
        grid = []
        for track in self._song.tracks:
            row = []
            slots = track.clip_slots
            for index in range(scene_count):
                if index >= len(slots):
                    row.append(None)
                    continue
                slot = slots[index]
                has_clip = bool(_safe(lambda s=slot: s.has_clip, False))
                row.append({
                    "has": has_clip,
                    "playing": bool(_safe(lambda s=slot: s.is_playing, False)),
                    "triggered": bool(_safe(lambda s=slot: s.is_triggered, False)),
                    "name": _safe(lambda s=slot: s.clip.name, "") if has_clip else "",
                })
            grid.append(row)
        return grid

    def _meters(self):
        song = self._song
        out = {}
        for index, track in enumerate(song.tracks):
            out["t%d" % index] = [
                round(_safe(lambda t=track: t.output_meter_left, 0.0), 3),
                round(_safe(lambda t=track: t.output_meter_right, 0.0), 3),
            ]
        out["m"] = [
            round(_safe(lambda: song.master_track.output_meter_left, 0.0), 3),
            round(_safe(lambda: song.master_track.output_meter_right, 0.0), 3),
        ]
        return out

    # ------------------------------------------------------------------
    # commands
    # ------------------------------------------------------------------

    def _resolve(self, track_id):
        song = self._song
        if track_id == "m":
            return song.master_track
        if isinstance(track_id, str) and len(track_id) > 1 and track_id[0] in ("t", "r"):
            index = int(track_id[1:])
            if track_id[0] == "t":
                return song.tracks[index]
            return song.return_tracks[index]
        raise ValueError("unknown track id: %r" % (track_id,))

    def _dispatch(self, request):
        cmd = request.get("cmd")
        rid = request.get("id")

        if cmd == "ping":
            return {"id": rid, "ok": True, "pong": True}

        if cmd == "state":
            return {
                "id": rid,
                "ok": True,
                "state": self._state(bool(request.get("clips", True))),
            }

        if cmd == "meters":
            return {"id": rid, "ok": True, "meters": self._meters()}

        if cmd == "play":
            self._song.start_playing()
            return {"id": rid, "ok": True}

        if cmd == "stop":
            self._song.stop_playing()
            return {"id": rid, "ok": True}

        if cmd == "loop":
            self._song.loop = bool(request.get("value"))
            return {"id": rid, "ok": True}

        if cmd == "record":
            self._song.record_mode = bool(request.get("value"))
            return {"id": rid, "ok": True}

        if cmd == "stop_all_clips":
            self._song.stop_all_clips()
            return {"id": rid, "ok": True}

        if cmd == "tempo":
            self._song.tempo = float(request.get("value"))
            return {"id": rid, "ok": True}

        if cmd == "jump_to_cue":
            cues = list(self._song.cue_points)
            cue = cues[int(request.get("index"))]
            self._song.current_song_time = cue.time
            if request.get("play") and not self._song.is_playing:
                self._song.start_playing()
            return {"id": rid, "ok": True}

        if cmd == "jump_to_time":
            self._song.current_song_time = float(request.get("value"))
            return {"id": rid, "ok": True}

        if cmd == "fire_scene":
            self._song.scenes[int(request.get("index"))].fire()
            return {"id": rid, "ok": True}

        if cmd == "fire_clip":
            track = self._song.tracks[int(request.get("track"))]
            slot = track.clip_slots[int(request.get("scene"))]
            if slot.has_clip:
                slot.fire()
            return {"id": rid, "ok": True}

        if cmd == "stop_clip":
            track = self._song.tracks[int(request.get("track"))]
            track.clip_slots[int(request.get("scene"))].stop()
            return {"id": rid, "ok": True}

        track = self._resolve(request.get("track"))

        if cmd == "mute":
            track.mute = bool(request.get("value"))
        elif cmd == "solo":
            track.solo = bool(request.get("value"))
        elif cmd == "arm":
            track.arm = bool(request.get("value"))
        elif cmd == "volume":
            track.mixer_device.volume.value = float(request.get("value"))
        elif cmd == "pan":
            track.mixer_device.panning.value = float(request.get("value"))
        elif cmd == "send":
            index = int(request.get("send", 0))
            track.mixer_device.sends[index].value = float(request.get("value"))
        else:
            return {"id": rid, "ok": False, "error": "unknown command: %r" % (cmd,)}

        return {"id": rid, "ok": True}

    # ------------------------------------------------------------------

    def _log(self, message):
        try:
            self._c_instance.log_message(message)
        except Exception:
            pass
