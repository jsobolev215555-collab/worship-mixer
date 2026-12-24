#!/bin/bash
# Один раз ставит Demucs — программу, которая разбирает минусовку на дорожки.
set -e
cd "$(dirname "$0")"

echo ""
echo "  Worship Mixer — установка разборщика минусовок"
echo "  ----------------------------------------------"
echo "  Скачается ~500 МБ (PyTorch + Demucs). Это один раз."
echo "  Модель для разбора (~50 МБ) скачается при первом запуске split-stems."
echo ""

if [ ! -x tools/.venv/bin/python ]; then
  python3 -m venv tools/.venv
fi

tools/.venv/bin/pip install --quiet --upgrade pip
tools/.venv/bin/pip install demucs imageio-ffmpeg

echo ""
echo "  ✓ Готово. Теперь можно перетаскивать минусовки на split-stems.command"
echo ""
read -r -p "  Нажмите Enter, чтобы закрыть..." _
