#!/bin/zsh
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds "GW2 Companion.app" and installs it to /Applications.
#   ./macos/build.sh             build + install
#   ./macos/build.sh --no-install  build only (into build/)
set -e
cd "${0:A:h}/.."
APP="build/GW2 Companion.app"
rm -rf build && mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/web"
swiftc -O -o "$APP/Contents/MacOS/GW2Companion" macos/main.swift -framework AppKit -framework WebKit
cp web/index.html web/app.js web/tp.js web/style.css "$APP/Contents/Resources/web/"
cp data/wiki-events.json "$APP/Contents/Resources/web/wiki-events.json"
cp "/Applications/Guild Wars 2.app/Contents/Resources/gw2.icns" "$APP/Contents/Resources/gw2.icns" 2>/dev/null || true
cat > "$APP/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>GW2 Companion</string>
  <key>CFBundleDisplayName</key><string>GW2 Companion</string>
  <key>CFBundleIdentifier</key><string>local.gw2mac.companion</string>
  <key>CFBundleVersion</key><string>1.0</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>GW2Companion</string>
  <key>CFBundleIconFile</key><string>gw2</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
EOF
codesign --force --deep -s - "$APP"
if [[ "$1" == "--no-install" ]]; then echo "Built $APP"; exit 0; fi
rm -rf "/Applications/GW2 Companion.app"
cp -R "$APP" "/Applications/GW2 Companion.app"
echo "Installed /Applications/GW2 Companion.app"
