# Tyrian Sidecar

A lightweight desktop window to keep next to Guild Wars 2, with some of what Blish HUD offers on Windows. It runs on **macOS** and **Linux** and doesn't touch the game itself.

- **Timers**: world bosses, map metas, festivals and more from the GW2 Wiki schedule. Each event shows its start, end and when to start grouping, with the closest waypoint (click to copy it into chat). Filter by expansion and type (several at once). ★ events can send you a desktop alert. Alerts can be turned off or muted for an hour or four, several at once arrive as one notification, and restarting the app never repeats one.
- **Mastery**: your missing mastery points, grouped by region, with where to find each one and the waypoint to get there. Map insights show the wiki's full "Getting there" route and notes next to its map crop and screenshots (click one to enlarge it), so you don't need to open the wiki. Needs a GW2 API key with the `account` and `progression` permissions.
- **Trading Post**: three views.
  - **To do**: only the items that need something from you, biggest first, one row per item with every action on it (re-bid, relist, list a seasonal item at its safe price, stop buying, leave a bid). A relist that's far below your price is flagged so you can check for a single cheap seller first.
  - **My items**: everything you bid on, list, or hold for a season, with its status when there's nothing to do (bid on top, cheapest listing, waiting for the season).
  - **Ideas**: buy-and-hold ideas from the last two years of seasonal price patterns (e.g. Wintersday items), plus steady flips, in tabs (All, Seasonal by festival, Steady flips). Seasonal holds and steady flips use the same card: money in and out, then the buy side next to the sell side, then a balance bar. A flip's time frame is its own: how big an order fills before you're outbid, how many to list at once before you're undercut, and how long one order takes to sell. Seasonal amounts are sized to what the sell window should absorb ("Plan to sell", 70% by default), with a running total. Cards for items you already have link to their row.

  Click any row to open its details, the one place they're shown: your bid and the highest bid, the max buy price, the stop point, what's listed at each price, the price window (from the *safe price*, what it sold at for 4+ weeks in both past seasons, up to the usual peak), when it sells, and what you'd get after fees. Needs a key with `tradingpost`; owned counts are exact with `inventories` (and `characters`), otherwise estimated from your last 90 days of trades.

## Install

The easiest way is a release build from the [Releases page](https://github.com/AntVena/tyrian-sidecar/releases/latest):

- **macOS**: download `Tyrian-Sidecar-macOS.zip`, unzip it and move **Tyrian Sidecar** to Applications. It isn't notarised, so the first time, right-click it and choose **Open** (or run `xattr -dr com.apple.quarantine "/Applications/Tyrian Sidecar.app"`).
- **Linux**: download `tyrian-sidecar-linux.tar.gz`, unpack it and run `./tyrian-sidecar/linux/install.sh` (it needs the packages listed below).

Or build it from source as below.

### Updates

Release builds update themselves. About every 12 hours the app checks the latest GitHub release. If there's a newer one, it downloads the file for your system, checks it against the release's `SHA256SUMS`, and installs it in place. A bar then offers to restart. You can turn auto-install off in that bar, and then it only tells you and offers an **Install** button. Click the version number in the header to check now. A copy run from a git checkout only tells you about new versions; update it with `git pull`.


### macOS

Needs the Xcode command line tools (`xcode-select --install`).

```bash
./macos/build.sh
```

This builds `Tyrian Sidecar.app` and installs it to `/Applications`. Use `--no-install` to only build into `build/`.

### Linux

Needs Python 3 with GTK 3 and WebKitGTK:

| Distro | Command |
| --- | --- |
| Debian, Ubuntu, Mint, Pop!_OS | `sudo apt install python3-gi gir1.2-webkit2-4.1 libnotify-bin` |
| Fedora | `sudo dnf install python3-gobject webkit2gtk4.1 libnotify` |
| Arch, Manjaro, SteamOS | `sudo pacman -S python-gobject webkit2gtk-4.1 libnotify` |

Then install for your user (no root needed):

```bash
./linux/install.sh
```

Start **Tyrian Sidecar** from your app menu, or run `tyrian-sidecar`. To run it straight from the repo instead: `./linux/tyrian-sidecar.py`.

"On top" uses the window manager's keep-above hint. It works on X11 and most Wayland desktops, but some Wayland compositors ignore it.

- **Crafting**: a recipe table for anything you're making, Exordium by default (type any item's wiki name to switch). In the Cooking For Engineers table format (as on [recipetables.com](https://recipetables.com)): every raw material in the first column, one line each, then each step to the right spanning the inputs it uses, ending with the finished item. Materials and steps look the same: the name, a progress bar with how many you have of how many you need, and for steps how they're made (crafting discipline, Mystic Forge or vendor exchange). What you own is taken off first, so finished steps fold away as you go. Materials you already have enough of fold into "Already on hand", so the table only shows what's left. Steps you have every input for are marked ⚒ Ready. "Missing something?" above the table lists what to buy on the TP (with the cost) and what you have to earn. A tradeable step is only broken down when crafting it from what you own is cheaper than buying it. Click a material to copy its name for the TP search. Recipes, Mystic Forge ones included, come from the wiki's recipe data (about 10 items per request); the API is only asked for what you own, item names and prices. Owned counts need `inventories` (plus `characters` for bags and `wallet` for currencies).

## Where things are stored

| | macOS | Linux |
| --- | --- | --- |
| Settings and caches (moved automatically from the old `GW2Companion` / `gw2-companion` folder) | `~/Library/Application Support/TyrianSidecar/` | `~/.config/tyrian-sidecar/` |

Files are readable only by you (mode 600). If something breaks inside the app window, the last few script errors are kept in `errors.json` in the same folder. Your API key stays in the settings file and is only ever sent to `api.guildwars2.com`.

## Releasing

The version is in `VERSION`. Bump it in a pull request (e.g. `1.1.0` → `1.2.0`). When that reaches `main`, the **Release** workflow builds the macOS app and the Linux archive, writes `SHA256SUMS`, and publishes them as GitHub Release `v1.2.0` with notes generated from the merged pull requests. Installed apps pick it up on their next check. The workflow can also be run by hand from the Actions tab; it skips a version that's already released.

## How it works

The interface is a plain web page in `web/` (`app.js` for timers and mastery, `tp.js` for the Trading Post, `craft.js` for Crafting). A thin native shell shows it in a window and adds what a web page can't do on its own: notifications, clipboard, opening links, saving files, and fetching from the GW2 Wiki (which blocks browser requests), including its images.

- `macos/main.swift`: AppKit + WKWebView
- `linux/tyrian-sidecar.py`: GTK 3 + WebKitGTK

### The Tauri shell (work in progress)

`app/` is one shell for desktop and Android, meant to replace the two above once it does everything they do. It shows the same page, and logic moves into a Rust crate, `core/`, shared by every platform. So far:

- **Timers** come from `core/src/events.rs`. `core/tests/js_parity.rs` checks the Rust schedule against output recorded from the page's own code (`node tools/js-parity-fixture.cjs` records it again).
- **★ alerts** are planned by `core/src/alerts.rs` from the saved settings. On Android the next two days of alerts are handed to the system, so they arrive while the app is closed.
- The other tabs run on the page as before, through the same bridge commands.

Run it on desktop with `cd app && npm ci && npx tauri dev`. The **App (Tauri)** workflow tests the core, runs a desktop self-test and builds an Android APK, which you can download from the run's artifacts. To build Android yourself (Android Studio's SDK and NDK installed): `npx tauri android init`, then `./android-setup.sh`, then `npx tauri android dev` with your phone connected.

It's built to stay light next to the game. Only small data loads at startup: the Mastery, Trading Post and recipe data is read from disk when you first open those tabs. The timer list is rebuilt once a minute, with only the countdowns updated in between, and nothing is drawn while the window is hidden. The Trading Post price history is saved only after a refresh, and order-size estimates go in their own small file.

Both shells expose the same bridge (`window.webkit.messageHandlers.gw2c` for messages, plus a request/reply call for fetches and reading caches), so the page doesn't care which one it's in. `web/index.html` also opens in a normal browser for development. Settings then go to `localStorage`, and wiki requests need a proxy.

CI (`.github/workflows/ci.yml`) checks the JavaScript, builds the macOS app, and starts the Linux app headless (`--selftest`). The self-test checks that the timers render, the native fetch works, and caches get saved.

## Licence

The app's own code (everything in `web/`, `macos/`, `linux/` and the build files) is free software under the [GNU General Public License v3.0 or later](LICENSE). You can use, change and share it, but versions you distribute must stay under the GPL with their source available.

The bundled `data/wiki-events.json` isn't ours. It comes from the Guild Wars 2 Wiki, whose community content is under the [GNU FDL 1.3](https://www.gnu.org/licenses/fdl-1.3.html). Game names, text and other ArenaNet material remain ArenaNet's and NCSoft's.

## Data sources

- Event schedule and mastery locations: [Guild Wars 2 Wiki](https://wiki.guildwars2.com). A copy of the schedule ships in `data/wiki-events.json` for offline starts.
- Account, waypoints and current prices: the official [GW2 API](https://wiki.guildwars2.com/wiki/API:Main).
- Price history and sales volume: [DataWars2](https://datawars2.ie).

Trading Post ideas are estimates from past prices, not financial advice.

Guild Wars 2 is a trademark of ArenaNet, LLC. This is an unofficial fan project and isn't affiliated with or endorsed by ArenaNet or NCSoft.
