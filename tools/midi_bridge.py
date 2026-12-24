#!/usr/bin/env python3
"""Virtual MIDI port + JSON bridge.

    python3 tools/midi_bridge.py

Creates a virtual MIDI source called "Worship Mixer" (visible to MainStage,
Ableton and any other MIDI app) and forwards JSON commands from stdin:

    {"type":"cc","channel":1,"controller":20,"value":127}
    {"type":"pc","channel":1,"program":3}
    {"type":"noteon","channel":1,"note":60,"value":100}
    {"type":"noteoff","channel":1,"note":60}
"""

import json
import sys

import rtmidi

PORT_NAME = "Worship Mixer"


def main():
    out = rtmidi.MidiOut()
    out.open_virtual_port(PORT_NAME)
    print(json.dumps({"ready": True, "port": PORT_NAME}), flush=True)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except Exception:
            continue

        kind = str(message.get("type", "cc")).lower()
        channel = max(0, min(15, int(message.get("channel", 1)) - 1))
        try:
            if kind == "cc":
                status = 0xB0 | channel
                data = [status, int(message["controller"]) & 127, int(message["value"]) & 127]
            elif kind == "pc":
                status = 0xC0 | channel
                data = [status, int(message["program"]) & 127]
            elif kind == "noteon":
                status = 0x90 | channel
                data = [status, int(message["note"]) & 127, int(message.get("value", 100)) & 127]
            elif kind == "noteoff":
                status = 0x80 | channel
                data = [status, int(message["note"]) & 127, 0]
            else:
                print(json.dumps({"ok": False, "error": "unknown type"}), flush=True)
                continue
            out.send_message(data)
            print(json.dumps({"ok": True}), flush=True)
        except Exception as error:
            print(json.dumps({"ok": False, "error": str(error)}), flush=True)


if __name__ == "__main__":
    main()
