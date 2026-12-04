#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Sets up the generated Android project (src-tauri/gen/android, not committed) after
#   npx tauri android init
# CI runs this before every Android build; run it yourself after a local init.
set -e
cd "$(dirname "$0")"
MANIFEST=src-tauri/gen/android/app/src/main/AndroidManifest.xml
[ -f "$MANIFEST" ] || { echo "no $MANIFEST: run 'npx tauri android init' first" >&2; exit 1; }

# ★ alerts are alarms at a set minute. USE_EXACT_ALARM is granted at install on Android 13+;
# older versions use SCHEDULE_EXACT_ALARM. Without either they can arrive a few minutes late.
if ! grep -q USE_EXACT_ALARM "$MANIFEST"; then
  sed -i.bak 's|<application|<uses-permission android:name="android.permission.USE_EXACT_ALARM" />\
    <uses-permission android:name="android.permission.SCHEDULE_EXACT_ALARM" android:maxSdkVersion="32" />\
    <application|' "$MANIFEST"
  rm -f "$MANIFEST.bak"
fi
grep -q 'android.permission.USE_EXACT_ALARM' "$MANIFEST" || { echo "couldn't add the alarm permissions to $MANIFEST" >&2; exit 1; }

# launcher icons from the app icon (with gen/android present, they're written into it)
npx tauri icon src-tauri/icons/icon.svg >/dev/null
echo "Android project ready"
