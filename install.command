#!/bin/bash
# Устанавливает remote script WorshipMixer в User Library Ableton Live.
set -e
cd "$(dirname "$0")"

DEST="$HOME/Music/Ableton/User Library/Remote Scripts"

echo ""
echo "  Worship Mixer — установка скрипта для Ableton Live"
echo "  ------------------------------------------------"

if [ ! -d "/Applications/Ableton Live 12 Suite.app" ] && [ ! -d "/Applications/Ableton Live 12 Standard.app" ] && [ ! -d "/Applications/Ableton Live 12 Intro.app" ]; then
  echo "  ! Ableton Live 12 не найден в /Applications."
  echo "    Скрипт всё равно будет установлен, но проверьте версию Live."
fi

mkdir -p "$DEST"
rm -rf "$DEST/WorshipMixer"
cp -R "remote-script/WorshipMixer" "$DEST/WorshipMixer"

echo "  ✓ Скрипт установлен:"
echo "    $DEST/WorshipMixer"
echo ""
echo "  Дальше в Ableton Live:"
echo "    1. Preferences (Cmd+,) → вкладка Link / Tempo / MIDI"
echo "    2. В строке Control Surface выберите «WorshipMixer»"
echo "    3. Вход и выход (Input/Output) можно оставить «None»"
echo ""
echo "  Затем запустите сервер: двойной клик по start.command"
echo ""
read -r -p "  Нажмите Enter, чтобы закрыть..." _
