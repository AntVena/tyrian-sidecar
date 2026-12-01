#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Installs Tyrian Sidecar for the current user (no root needed):
#   ~/.local/share/tyrian-sidecar/   app files
#   ~/.local/bin/tyrian-sidecar      launcher
#   ~/.local/share/applications/    menu entry
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
DATA=${XDG_DATA_HOME:-$HOME/.local/share}
DEST="$DATA/tyrian-sidecar"

if ! python3 -c "import gi; gi.require_version('Gtk','3.0')
try: gi.require_version('WebKit2','4.1')
except ValueError: gi.require_version('WebKit2','4.0')" 2>/dev/null; then
  echo "Missing GTK/WebKitGTK for Python. Install it first:"
  echo "  Debian/Ubuntu/Mint:  sudo apt install python3-gi gir1.2-webkit2-4.1 libnotify-bin"
  echo "  Fedora:              sudo dnf install python3-gobject webkit2gtk4.1 libnotify"
  echo "  Arch/Manjaro/SteamOS: sudo pacman -S python-gobject webkit2gtk-4.1 libnotify"
  exit 1
fi

# remove an install under the app's earlier name
rm -rf "$DATA/gw2-companion" "$HOME/.local/bin/gw2-companion" "$DATA/applications/gw2-companion.desktop"
mkdir -p "$DEST" "$HOME/.local/bin" "$DATA/applications"
rm -rf "$DEST/web" "$DEST/data" "$DEST/linux"
cp -R "$ROOT/web" "$ROOT/data" "$ROOT/linux" "$DEST/"
cp "$ROOT/VERSION" "$DEST/VERSION" 2>/dev/null || true
chmod +x "$DEST/linux/tyrian-sidecar.py"
ln -sf "$DEST/linux/tyrian-sidecar.py" "$HOME/.local/bin/tyrian-sidecar"
cat > "$DATA/applications/tyrian-sidecar.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Tyrian Sidecar
Comment=Guild Wars 2 event timers, missing masteries and Trading Post ideas
Exec=$DEST/linux/tyrian-sidecar.py
Icon=applications-games
Terminal=false
Categories=Game;Utility;
DESKTOP
echo "Installed. Start it from your app menu, or run: tyrian-sidecar"
