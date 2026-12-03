#!/bin/zsh
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds "Tyrian Sidecar.app" and installs it to /Applications.
#   ./macos/build.sh             build + install
#   ./macos/build.sh --no-install  build only (into build/)
set -e
cd "${0:A:h}/.."
APP="build/Tyrian Sidecar.app"
VER=$(tr -d ' \n' < VERSION 2>/dev/null || true); VER=${VER:-dev}
rm -rf build && mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/web"
swiftc -O -o "$APP/Contents/MacOS/TyrianSidecar" macos/main.swift -framework AppKit -framework WebKit
cp web/index.html web/app.js web/tp.js web/craft.js web/style.css "$APP/Contents/Resources/web/"
cp data/wiki-events.json "$APP/Contents/Resources/web/wiki-events.json"
cp "/Applications/Guild Wars 2.app/Contents/Resources/gw2.icns" "$APP/Contents/Resources/gw2.icns" 2>/dev/null || true
cat > "$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Tyrian Sidecar</string>
  <key>CFBundleDisplayName</key><string>Tyrian Sidecar</string>
  <key>CFBundleIdentifier</key><string>local.tyriansidecar.app</string>
  <key>CFBundleVersion</key><string>$VER</string>
  <key>CFBundleShortVersionString</key><string>$VER</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>TyrianSidecar</string>
  <key>CFBundleIconFile</key><string>gw2</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
EOF
codesign --force --deep -s - "$APP"
if [[ "$1" == "--no-install" ]]; then echo "Built $APP"; exit 0; fi
pkill -x GW2Companion 2>/dev/null || true; rm -rf "/Applications/GW2 Companion.app"   # the app's earlier name
rm -rf "/Applications/Tyrian Sidecar.app"
cp -R "$APP" "/Applications/Tyrian Sidecar.app"
echo "Installed /Applications/Tyrian Sidecar.app"
