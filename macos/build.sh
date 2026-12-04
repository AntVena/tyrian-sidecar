#!/bin/zsh
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds "Tyrian Sidecar.app" (app/, Tauri) and installs it to /Applications.
#   ./macos/build.sh               build + install
#   ./macos/build.sh --no-install  build only (into target/release/bundle/macos/)
# Needs Rust (https://rustup.rs), Node.js and the Xcode command line tools.
set -e
cd "${0:A:h}/../app"
npm ci --no-audit --no-fund
npx tauri build --bundles app
APP="${0:A:h}/../target/release/bundle/macos/Tyrian Sidecar.app"
if [[ "$1" == "--no-install" ]]; then echo "Built $APP"; exit 0; fi
pkill -x TyrianSidecar 2>/dev/null || true
pkill -x GW2Companion 2>/dev/null || true; rm -rf "/Applications/GW2 Companion.app"   # the app's earlier name
rm -rf "/Applications/Tyrian Sidecar.app"
cp -R "$APP" "/Applications/Tyrian Sidecar.app"
echo "Installed /Applications/Tyrian Sidecar.app"
