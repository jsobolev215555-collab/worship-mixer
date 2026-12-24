#!/bin/bash
# Выключает автозапуск сервера Worship Mixer.
set -e
PLIST="$HOME/Library/LaunchAgents/com.worshipmixer.server.plist"
UID_NUM="$(id -u)"

launchctl bootout "gui/$UID_NUM/com.worshipmixer.server" 2>/dev/null || true
rm -f "$PLIST"

echo ""
echo "  ✓ Автозапуск отключён."
echo ""
read -r -p "  Нажмите Enter, чтобы закрыть..." _
