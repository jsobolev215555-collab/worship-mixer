#!/bin/bash
# Перетащите на этот файл минусовку — получите папку с дорожками.
# Без файлов спросит: выбрать файл или разобрать всё из папки «Минусовки».
cd "$(dirname "$0")"

FILES=("$@")

if [ ${#FILES[@]} -eq 0 ]; then
  CHOICE=$(osascript <<'APPLESCRIPT'
display dialog "Что разобрать на дорожки?" buttons {"Выбрать файл", "Всё из папки «Минусовки»"} default button 2 with title "Worship Mixer"
return button returned of result
APPLESCRIPT
)
  if [ "$CHOICE" = "Всё из папки «Минусовки»" ]; then
    tools/.venv/bin/python tools/split_stems.py --from-tracks
    echo ""
    read -r -p "  Нажмите Enter, чтобы закрыть..." _
    exit 0
  fi

  PICKED=$(osascript <<'APPLESCRIPT'
set theFiles to choose file with prompt "Выберите минусовку (можно несколько)" with multiple selections allowed
set out to ""
repeat with f in theFiles
  set out to out & POSIX path of f & linefeed
end repeat
return out
APPLESCRIPT
)
  while IFS= read -r line; do
    [ -n "$line" ] && FILES+=("$line")
  done <<< "$PICKED"
fi

if [ ${#FILES[@]} -eq 0 ]; then
  echo "  Файлы не выбраны."
  read -r -p "  Нажмите Enter, чтобы закрыть..." _
  exit 0
fi

if [ ! -x tools/.venv/bin/python ]; then
  echo ""
  echo "  ! Сначала запустите install-stems.command — он поставит Demucs."
  echo ""
  read -r -p "  Нажмите Enter, чтобы закрыть..." _
  exit 1
fi

tools/.venv/bin/python tools/split_stems.py "${FILES[@]}"

echo ""
echo "  Теперь перетащите папку с дорожками в Ableton Live."
echo "  Каждый файл станет отдельной дорожкой — и появится в Worship Mixer."
echo ""
read -r -p "  Нажмите Enter, чтобы закрыть..." _
