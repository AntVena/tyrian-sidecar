# Tyrian Sidecar

A lightweight desktop window to keep next to Guild Wars 2, with some of what Blish HUD offers on Windows. It runs on **macOS** and **Linux** and doesn't touch the game itself.

- **Timers**: world bosses, map metas, festivals and more from the GW2 Wiki schedule. Each event shows its start, end and when to start grouping, with the closest waypoint (click to copy it into chat). Filter by expansion and type (several at once). ★ events can send you a desktop alert. Alerts can be turned off or muted for an hour or four, several at once arrive as one notification, and restarting the app never repeats one.
- **Mastery**: your missing mastery points, grouped by region, with where to find each one and the waypoint to get there. Map insights show the wiki's full "Getting there" route and notes next to its map crop and screenshots (click one to enlarge it), so you don't need to open the wiki. Needs a GW2 API key with the `account` and `progression` permissions.
- **Trading Post**: buy-and-hold ideas from the last two years of seasonal price patterns (e.g. Wintersday items), plus steady flips. Ideas sit in three tabs (All, Seasonal, Steady flips); Seasonal has a row of festival subtabs, soonest first with how far off each is, which also filter the sell view. Seasonal ideas are larger cards with the buy side and the sell side next to each other. The amount to buy stops at a share of what the sell window should absorb at today's sell rate ("Plan to sell" in the toolbar, 70% by default), so you aren't left holding stock if the season is slower. Each card and a running total above the cards show what you'd invest, the average per item, and the expected profit in total. With the `tradingpost` permission, each seasonal card also shows what you hold, list and have on order against its stop point, and what to do for that item (re-bid, list, relist, or stop buying). In **Your Trading Post**, seasonal items link to their card, and bids past the stop point show under *Stop buying* instead of *Re-bid*. The explanation of the numbers is behind the **?** button. Each idea shows how many to buy so your order fills before you're outbid, when to sell, and a plan for your budget. With the `tradingpost` permission, a **Your Trading Post** panel sorts your orders into what to do: re-bid, relist, list seasonal items, or leave alone. Each item is a card you can open for the prices behind it, with links to its idea or its row in the sell view. For seasonal items you own, it tells you to hold until the sell window, or what to list at once the window opens, and warns if you've listed one too cheaply too early. A **Sell what I own** view lists your seasonal items with a price to list them at now instead of holding them. The list price is a safe one, what the item sold at for 4+ weeks in both past seasons, rather than the peak. Each item shows how many to list, what you've already listed at each price, the price window up to the usual peak, and what you'd get after fees. Owned counts are exact with the `inventories` (and `characters`) permissions; otherwise they're estimated from your last 90 days of trades.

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

## Where things are stored

| | macOS | Linux |
| --- | --- | --- |
| Settings and caches (moved automatically from the old `GW2Companion` / `gw2-companion` folder) | `~/Library/Application Support/TyrianSidecar/` | `~/.config/tyrian-sidecar/` |

Files are readable only by you (mode 600). If something breaks inside the app window, the last few script errors are kept in `errors.json` in the same folder. Your API key stays in the settings file and is only ever sent to `api.guildwars2.com`.

## Releasing

The version is in `VERSION`. Bump it in a pull request (e.g. `1.1.0` → `1.2.0`). When that reaches `main`, the **Release** workflow builds the macOS app and the Linux archive, writes `SHA256SUMS`, and publishes them as GitHub Release `v1.2.0` with notes generated from the merged pull requests. Installed apps pick it up on their next check. The workflow can also be run by hand from the Actions tab; it skips a version that's already released.

## How it works

The interface is a plain web page in `web/` (`app.js` for timers and mastery, `tp.js` for the Trading Post). A thin native shell shows it in a window and adds what a web page can't do on its own: notifications, clipboard, opening links, saving files, and fetching from the GW2 Wiki (which blocks browser requests), including its images.

- `macos/main.swift`: AppKit + WKWebView
- `linux/tyrian-sidecar.py`: GTK 3 + WebKitGTK

It's built to stay light next to the game. Only small data loads at startup: the Mastery and Trading Post data is read from disk when you first open those tabs. The timer list is rebuilt once a minute, with only the countdowns updated in between, and nothing is drawn while the window is hidden. The Trading Post price history is saved only after a refresh, and order-size estimates go in their own small file.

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
