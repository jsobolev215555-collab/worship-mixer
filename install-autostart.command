#!/bin/bash
# Включает автозапуск сервера Worship Mixer при входе в систему.
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
PLIST="$HOME/Library/LaunchAgents/com.worshipmixer.server.plist"
NODE="$(command -v node || true)"
UID_NUM="$(id -u)"

if [ -z "$NODE" ]; then
  echo "  ! Не найден Node.js. Установите его с https://nodejs.org и повторите."
  read -r -p "  Нажмите Enter, чтобы закрыть..." _
  exit 1
fi

mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.worshipmixer.server</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/caffeinate</string>
    <string>-i</string>
    <string>$NODE</string>
    <string>$DIR/server/server.js</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$DIR</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>StandardOutPath</key>
  <string>$HOME/Library/Logs/WorshipMixer.log</string>
  <key>StandardErrorPath</key>
  <string>$HOME/Library/Logs/WorshipMixer.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$UID_NUM/com.worshipmixer.server" 2>/dev/null || true
launchctl bootstrap "gui/$UID_NUM" "$PLIST"
launchctl enable "gui/$UID_NUM/com.worshipmixer.server" 2>/dev/null || true

echo ""
echo "  ✓ Автозапуск включён."
echo "    Сервер будет стартовать при входе в систему."
echo "    Лог: ~/Library/Logs/WorshipMixer.log"
echo "    Адрес: http://$(ipconfig getifaddr en0 2>/dev/null || echo 127.0.0.1):8080"
echo ""
echo "  Отключить: двойной клик по uninstall-autostart.command"
echo ""
read -r -p "  Нажмите Enter, чтобы закрыть..." _
