#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Installs GW2 Companion for the current user (no root needed):
#   ~/.local/share/gw2-companion/   app files
#   ~/.local/bin/gw2-companion      launcher
#   ~/.local/share/applications/    menu entry
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
DATA=${XDG_DATA_HOME:-$HOME/.local/share}
DEST="$DATA/gw2-companion"

if ! python3 -c "import gi; gi.require_version('Gtk','3.0')
try: gi.require_version('WebKit2','4.1')
except ValueError: gi.require_version('WebKit2','4.0')" 2>/dev/null; then
  echo "Missing GTK/WebKitGTK for Python. Install it first:"
  echo "  Debian/Ubuntu/Mint:  sudo apt install python3-gi gir1.2-webkit2-4.1 libnotify-bin"
  echo "  Fedora:              sudo dnf install python3-gobject webkit2gtk4.1 libnotify"
  echo "  Arch/Manjaro/SteamOS: sudo pacman -S python-gobject webkit2gtk-4.1 libnotify"
  exit 1
fi

mkdir -p "$DEST" "$HOME/.local/bin" "$DATA/applications"
rm -rf "$DEST/web" "$DEST/data" "$DEST/linux"
cp -R "$ROOT/web" "$ROOT/data" "$ROOT/linux" "$DEST/"
chmod +x "$DEST/linux/gw2-companion.py"
ln -sf "$DEST/linux/gw2-companion.py" "$HOME/.local/bin/gw2-companion"
cat > "$DATA/applications/gw2-companion.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=GW2 Companion
Comment=Guild Wars 2 event timers, missing masteries and Trading Post ideas
Exec=$DEST/linux/gw2-companion.py
Icon=applications-games
Terminal=false
Categories=Game;Utility;
DESKTOP
echo "Installed. Start it from your app menu, or run: gw2-companion"
