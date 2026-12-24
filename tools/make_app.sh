#!/bin/bash
# Собирает "Worship Mixer.app" — программу, которую можно просто открыть двойным кликом.
set -e
cd "$(dirname "$0")/.."
ROOT="$PWD"
DIST="$ROOT/dist"
APP="$DIST/Worship Mixer.app"

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/app"

cp -R "$ROOT/server" "$APP/Contents/Resources/app/server"
cp -R "$ROOT/remote-script" "$APP/Contents/Resources/app/remote-script"
cp "$ROOT/package.json" "$APP/Contents/Resources/app/package.json"
rm -rf "$APP/Contents/Resources/app/server/data"
mkdir -p "$APP/Contents/Resources/app/server/data"

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Worship Mixer</string>
  <key>CFBundleDisplayName</key><string>Worship Mixer</string>
  <key>CFBundleIdentifier</key><string>local.worshipmixer.app</string>
  <key>CFBundleVersion</key><string>1.0</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>Worship Mixer</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST

cat > "$APP/Contents/MacOS/Worship Mixer" <<'RUN'
#!/bin/bash
# Запуск Worship Mixer: ставит remote-скрипт, поднимает сервер и открывает приложение.
RES="$(cd "$(dirname "$0")/../Resources/app" && pwd)"
DATA="$HOME/Library/Application Support/WorshipMixer"
LOG="$HOME/Library/Logs/WorshipMixer-app.log"
mkdir -p "$DATA" "$HOME/Library/Logs"

# remote script для Ableton
DEST="$HOME/Music/Ableton/User Library/Remote Scripts"
mkdir -p "$DEST"
rm -rf "$DEST/WorshipMixer"
cp -R "$RES/remote-script/WorshipMixer" "$DEST/WorshipMixer" 2>/dev/null || true

# сервер
if ! curl -s -m 1 http://127.0.0.1:8080/api/health >/dev/null 2>&1; then
  NODE_BIN="$(command -v node || true)"
  if [ -z "$NODE_BIN" ] && [ -x /usr/local/bin/node ]; then NODE_BIN=/usr/local/bin/node; fi
  if [ -z "$NODE_BIN" ]; then
    osascript -e 'display alert "Не найден Node.js" message "Установите Node.js 18+ с nodejs.org и откройте Worship Mixer снова."' >/dev/null 2>&1
    exit 1
  fi
  WM_DATA_DIR="$DATA" nohup "$NODE_BIN" "$RES/server/server.js" >>"$LOG" 2>&1 &
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    sleep 0.4
    curl -s -m 1 http://127.0.0.1:8080/api/health >/dev/null 2>&1 && break
  done
fi

open "http://127.0.0.1:8080"
RUN
chmod +x "$APP/Contents/MacOS/Worship Mixer"

# иконка (если получится из svg)
ICON_SRC="$ROOT/server/public/icon.svg"
if [ -f "$ICON_SRC" ]; then
  TMP="$(mktemp -d)"
  qlmanage -t -s 1024 -o "$TMP" "$ICON_SRC" >/dev/null 2>&1 || true
  PNG="$(ls "$TMP"/*.png 2>/dev/null | head -1)"
  if [ -n "$PNG" ]; then
    ICONSET="$TMP/AppIcon.iconset"; mkdir -p "$ICONSET"
    for s in 16 32 64 128 256 512; do
      sips -z $s $s "$PNG" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null 2>&1 || true
      d=$((s*2)); sips -z $d $d "$PNG" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null 2>&1 || true
    done
    iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns" >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP"
fi

cd "$DIST"
rm -f "WorshipMixer-mac.zip"
ditto -c -k --sequesterRsrc --keepParent "Worship Mixer.app" "WorshipMixer-mac.zip"
echo "готово: $DIST/Worship Mixer.app"
echo "архив:  $DIST/WorshipMixer-mac.zip"
