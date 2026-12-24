#!/usr/bin/env python3
"""Show what a MIDI controller actually sends.

    python3 tools/midi_monitor.py [--match SMC]

Waits for a controller to appear (rescans every 2 s), then prints every
incoming CC / note / pitch-bend so you know which numbers to assign.
"""

import argparse
import time

import rtmidi


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--match", default="", help="часть имени порта, например SMC")
    args = parser.parse_args()

    monitor = rtmidi.MidiIn()
    opened_name = None

    print('Жду MIDI-контроллер… (Ctrl+C — выход)', flush=True)
    try:
        while True:
            if opened_name is None:
                ports = monitor.get_ports()
                target = None
                for name in ports:
                    if "Worship Mixer" in name:
                        continue
                    if not args.match or args.match.lower() in name.lower():
                        target = name
                        break
                if target is None:
                    time.sleep(2)
                    continue
                index = ports.index(target)
                monitor.open_port(index)
                opened_name = target
                print("Слушаю: %s — нажимайте кнопки и двигайте фейдеры" % target, flush=True)
                continue

            message = monitor.get_message()
            if not message:
                time.sleep(0.005)
                continue

            data, _ = message
            status = data[0] & 0xF0
            channel = (data[0] & 0x0F) + 1
            if status == 0xB0:
                print("CC   ch%d  cc=%d  value=%d" % (channel, data[1], data[2]), flush=True)
            elif status == 0x90 and data[2] > 0:
                print("Note ch%d  note=%d  vel=%d" % (channel, data[1], data[2]), flush=True)
            elif status == 0x80 or (status == 0x90 and data[2] == 0):
                print("NoteOff ch%d note=%d" % (channel, data[1]), flush=True)
            elif status == 0xE0:
                value = data[1] | (data[2] << 7)
                print("Bend ch%d  value=%d" % (channel, value), flush=True)
            else:
                print("Other", list(data), flush=True)
    except KeyboardInterrupt:
        print("\nостановлено", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
