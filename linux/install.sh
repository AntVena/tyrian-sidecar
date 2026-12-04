#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Installs Tyrian Sidecar for the current user (no root needed):
#   ~/.local/share/tyrian-sidecar/   the app
#   ~/.local/bin/tyrian-sidecar      launcher
#   ~/.local/share/applications/     menu entry
# Run it from an unpacked release (tyrian-sidecar-linux.tar.gz), or from a checkout after
#   cd app && npm ci && npx tauri build --no-bundle
# The app also runs it to install its own updates.
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
DATA=${XDG_DATA_HOME:-$HOME/.local/share}
DEST="$DATA/tyrian-sidecar"

case "$(uname -m)" in
  x86_64|amd64) ARCH=x86_64 ;;
  aarch64|arm64) ARCH=aarch64 ;;
  *) ARCH=$(uname -m) ;;
esac
BIN="$ROOT/bin/$ARCH/tyrian-sidecar"                       # a release archive has one per CPU
[ -f "$BIN" ] || BIN="$ROOT/target/release/tyrian-sidecar"  # a checkout, after a build
if [ ! -f "$BIN" ]; then
  echo "No Tyrian Sidecar program for this computer ($ARCH) here."
  echo "Download the release, or build it first: cd app && npm ci && npx tauri build --no-bundle"
  exit 1
fi

# It needs GTK 3 and WebKitGTK from the system.
missing=$(ldd "$BIN" 2>/dev/null | awk '/not found/ { print $1 }')
if [ -n "$missing" ]; then
  echo "Missing libraries: $(echo $missing)"
  echo "Install them first:"
  echo "  Debian/Ubuntu/Mint:   sudo apt install libwebkit2gtk-4.1-0"
  echo "  Fedora:               sudo dnf install webkit2gtk4.1"
  echo "  Arch/Manjaro/SteamOS: sudo pacman -S webkit2gtk-4.1"
  exit 1
fi

# remove an install under the app's earlier name
rm -rf "$DATA/gw2-companion" "$HOME/.local/bin/gw2-companion" "$DATA/applications/gw2-companion.desktop"
mkdir -p "$DEST/linux" "$HOME/.local/bin" "$DATA/applications"
# the earlier Python app's files
rm -rf "$DEST/web" "$DEST/data"

# Swap the program in by renaming, so a copy that's running keeps working until it restarts.
cp "$BIN" "$DEST/tyrian-sidecar.new"
chmod 755 "$DEST/tyrian-sidecar.new"
mv -f "$DEST/tyrian-sidecar.new" "$DEST/tyrian-sidecar"
cp "$ROOT/VERSION" "$DEST/VERSION" 2>/dev/null || true
# Copies updating from the Python app restart by running linux/tyrian-sidecar.py: keep a stub there.
cp "$ROOT/linux/tyrian-sidecar.py" "$DEST/linux/tyrian-sidecar.py"
ICON="$ROOT/linux/tyrian-sidecar.png"
[ -f "$ICON" ] || ICON="$ROOT/app/src-tauri/icons/128x128@2x.png"
cp "$ICON" "$DEST/tyrian-sidecar.png" 2>/dev/null || true

ln -sf "$DEST/tyrian-sidecar" "$HOME/.local/bin/tyrian-sidecar"
cat > "$DATA/applications/tyrian-sidecar.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Tyrian Sidecar
Comment=Guild Wars 2 event timers, missing masteries and Trading Post ideas
Exec=$DEST/tyrian-sidecar
Icon=$DEST/tyrian-sidecar.png
Terminal=false
Categories=Game;Utility;
DESKTOP
echo "Installed. Start it from your app menu, or run: tyrian-sidecar"
