#!/bin/bash
# Запускает сервер Worship Mixer и не даёт Mac уснуть, пока он работает.
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "  ! Не найден Node.js."
  echo "    Установите его с https://nodejs.org (LTS) и запустите снова."
  echo ""
  read -r -p "  Нажмите Enter, чтобы закрыть..." _
  exit 1
fi

echo ""
echo "  Worship Mixer запускается…"
echo "  Адрес для планшета — ниже, в строке «Планшет»."
echo "  Чтобы остановить: Ctrl+C или закройте это окно."
echo ""

exec caffeinate -i node server/server.js
