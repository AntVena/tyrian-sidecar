# Tyrian Sidecar

A lightweight window to keep next to Guild Wars 2, with some of what Blish HUD offers on Windows. It runs on **macOS**, **Linux** and **Android**, and doesn't touch the game itself.

The interface is built to fit a phone: line icons, numbers and colour instead of sentences (icons only where the picture is obvious, such as a cart for buy and a tag for sell; otherwise a short word), with the explanation of each in its tooltip. On a phone, tap a symbol, chip or number to see what it means (tap again to use it); long-press a button to see what it does without pressing it. In the Trading Post, **?** shows a key to the symbols.

- **Timers**: world bosses, map metas, festivals and more from the GW2 Wiki schedule. Each event shows its start, end and when to start grouping, with the closest waypoint (click to copy it into chat). Filter by expansion and type (several at once). ★ events can send you a desktop alert. Alerts can be turned off or muted for an hour or four, several at once arrive as one notification, and restarting the app never repeats one.
- **Mastery**: your missing mastery points, grouped by region, with where to find each one and the waypoint to get there. Map insights show the wiki's full "Getting there" route and notes next to its map crop and screenshots (click one to enlarge it), so you don't need to open the wiki. Needs a GW2 API key with the `account` and `progression` permissions.
- **Trading Post**: three views, split by what you already have and what you might buy: **Mine**, then **Invest** (hold for a season) and **Flip** (trade the gap).
  - **Mine**: what you have, in the order you act on it. First the moves to make (the number on the Mine button), grouped by what you do in game: Cancel, Relist, List (a seasonal item at its safe price), Re-bid. Each card says the move in numbers (e.g. 50, 1g 52s → 1g 44s 99c) above a price ladder: your orders as dots, the top bid and cheapest listing as ticks, the price to move to as a white line, and for a seasonal item the window it sells in. Only favourites and moves worth at least 30s in total get a card (change it with ≥); smaller ones stay in the list at the bottom. A relist that's far below your price is flagged so you can check for a single cheap seller first. Then **★ Watching**: the items you starred, each leading with how many you have, list and bid on (✓ on top, ✗ beaten), then 90 days of its daily prices with your own trades on them (dots for what you bought and sold, rings and dashed lines for your open orders), then one line of flip numbers. Then everything else you bid on, list, or hold for a season. Search here lists every Trading Post item, busiest first, to ☆ one and watch it (a quiet item's price history is fetched when you star it).
  - **Invest**: buy-and-hold ideas from the last two years of seasonal price patterns (e.g. Wintersday items), one tab per festival, soonest first. Amounts are sized to what the sell window should absorb ("plan to sell", 70% by default), with a running total.
  - **Flip**: steady flips, whose buy/sell gap paid after fees in most weeks for six months. A flip's time frame is its own: how big an order fills before you're outbid, how many to list at once before you're undercut, and how long one order takes to sell. **Checks** sets how often you look: daily or more, you re-bid at the top each time. Every 2 days, weekly, every 2 weeks or monthly, a flip becomes one patient cycle instead: a standing buy order at a price the top bid sank to at least 3 times per span over the last 4 months (each day measured against that week's usual price, so drift doesn't skew it), left up until your next check, then listed at a price the cheapest listing rose to as often. The card shows how many, at what, how often each price was reached (3×) and how long it should take to fill and to sell (✓30d); profit is per cycle (/mo). Invest counts those spans as once a day.

  In Invest and Flip, search matches every word in any order ("celest legg"), ignoring case, accents and punctuation, and below the matching ideas lists every other Trading Post item that matches (40 at first, ＋ shows more). Both use the same card: money in and out, then the buy side next to the sell side, then a balance bar, and the same budget plan. Cards for items you already have link to Mine.

  Click any row to open its details, the one place they're shown: your bid and the highest bid, the max buy price, the stop point, what's listed at each price, the price window (from the *safe price*, what it sold at for 4+ weeks in both past seasons, up to the usual peak), when it sells, and what you'd get after fees. Needs a key with `tradingpost`; owned counts are exact with `inventories` (and `characters`), otherwise estimated from your last 90 days of trades.
- **Crafting**: a recipe table for anything you're making, Exordium by default (type part of any item's name and pick a suggestion: Trading Post items match every word in any order, and book-icon suggestions come from the wiki, so account-bound items work too: only items that have a recipe are suggested (no skins), and an item with a few ways to make it is offered once per way, e.g. Exordium with Gift of Maguuma Mastery or Gift of Desert Mastery; or type the exact wiki name and press Enter). The ways to make the finished item are also named above it, and ☆ next to its name keeps it in a row of favourite recipes under the search box. The whole recipe is one table in the Cooking For Engineers format (as on [recipetables.com](https://recipetables.com)): every raw material in the first column, one line each, then each step to the right spanning the inputs it uses, ending with the finished item. The table goes all the way down to base materials, split by the step that uses them (three gifts that each need 100 logs are three rows of 100), so you don't have to remember what goes into each gift: › on any step shows the table for just that part, with a breadcrumb back up. Picking one of the ways to make it above the table swaps only the part that differs (Exordium: Gift of Maguuma Mastery or Gift of Desert Mastery); a step with its own choice of recipes has a button to show another. Materials and steps look the same: the name, a progress bar with how many you have of how many you need, and for steps how they're made (crafting discipline, Mystic Forge or vendor exchange). What you own is taken off first, so a step you already hold needs no inputs. Every input stays in the table, owned or not, so you can see what goes into each step: its background is green when you have all of it and gold when you have some. Steps you have every input for get a green check-in-a-circle before their icon (whether they're crafted, forged or traded at a vendor). The cart above the table totals those base materials across the whole recipe (the 300 logs): what to buy on the TP (with the cost) and what you have to earn. The ✓ list next to it is the same for what you already have. A recipe's whole tree is read from the wiki the first time you look it up, then cached; the coin next to each item to buy opens it in the Trading Post (Mine, searched), to see its prices and ☆ it. Where an item you make many times has several recipes that differ in one ingredient only (Mystic Curio: 35 of any one T6 fine material), the cart offers ⇄ for it: turned on, it reads the TP sell listings for each of those ingredients (what's actually for sale at each price, not just the lowest price) and gives each craft to whichever recipe is cheapest next, using what you own first. The cart then lists how many crafts go to each recipe, what to buy of each and the saving over the cheapest single recipe, so 10 cheap Large Claws don't get priced as if there were 1,700; the table follows the same split (a row per recipe used, the step marked ⇄). Recipes learned from a recipe sheet are marked on their step: red if you haven't learned it (the sheet goes in the cart, priced, or with its vendors if it isn't on the TP), gold if the sheet is in your inventory still to use, grey with ? if your key can't tell (that needs the `unlocks` permission); nothing if you know it. Materials that aren't on the TP (Obsidian Shard, Mystic Clover's ingredients and the like) carry a shop button: it reads, only then, who sells the item for what (one wiki query), and lists each deal once (the same deal at many vendors is one row; hover for who), best for you first: ×N is how many times the currency you have spare after the whole recipe has taken its share pays for it, e.g. map currencies the recipe doesn't use. Currencies the recipe needs are counted from your wallet, even where the wiki names them by their old item (Spirit Shard). A tradeable step is only broken down when crafting it from what you own is cheaper than buying it. On a phone the table becomes an indented outline instead (the finished item on top, each step's inputs under it), so nothing scrolls sideways. Click a material to copy its name for the TP search. Things that can't be crafted or forged and aren't on the TP but are bought from a vendor with currencies (Gift of Gliding: 300 each of Airship Parts, Lumps of Aurillium and Ley Line Crystals; Tribute to the Exitare: 20 of any one of six) get those deals as their recipe, so the currencies show in the table and what you're short of goes in the cart; where there are several deals, ⇄ splits them over the currencies you have spare. Recipes, Mystic Forge ones included, come from the wiki's recipe data (about 10 items per request); the API is only asked for what you own, item names and prices. Owned counts need `inventories` (plus `characters` for bags and `wallet` for currencies).
- **Unlocks**: dyes, wardrobe skins, miniatures, tonics and other novelties, outfits, gliders, mail carriers and finishers you can buy on the Trading Post, cheapest first, so you can see how far your gold goes. One row per unlock (the cheapest item that gives it), with its price and a running total, and the cost of the cheapest 10, 50, 100 and 500 above the list. Pick a kind of unlock (skins by weapon, armour or back), go by buy-now or bid prices, or sort by most sold or name; click a name to copy it for the TP search. Which item unlocks what comes from the API (refreshed weekly) and each item's default skin; prices from DataWars2. With a key that has `unlocks`, what you already have is hidden (or shown with ✓).

## Install

The easiest way is a release build from the [Releases page](https://github.com/AntVena/tyrian-sidecar/releases/latest):

- **macOS**: download `Tyrian-Sidecar-macOS.zip`, unzip it and move **Tyrian Sidecar** to Applications. It isn't notarised, so the first time, right-click it and choose **Open** (or run `xattr -dr com.apple.quarantine "/Applications/Tyrian Sidecar.app"`). Intel and Apple silicon.
- **Linux**: download `tyrian-sidecar-linux.tar.gz`, unpack it and run `./tyrian-sidecar/linux/install.sh`. x86_64 and arm64. It needs WebKitGTK from your distro:

  | Distro | Command |
  | --- | --- |
  | Debian, Ubuntu, Mint, Pop!_OS | `sudo apt install libwebkit2gtk-4.1-0` |
  | Fedora | `sudo dnf install webkit2gtk4.1` |
  | Arch, Manjaro, SteamOS | `sudo pacman -S webkit2gtk-4.1` |

  Start **Tyrian Sidecar** from your app menu, or run `tyrian-sidecar`. "On top" uses the window manager's keep-above hint. It works on X11 and most Wayland desktops, but some Wayland compositors ignore it.
- **Android**: on your phone, tap **[Download for Android](https://github.com/AntVena/tyrian-sidecar/releases/latest/download/tyrian-sidecar-android.apk)** (`tyrian-sidecar-android.apk`, always the latest release) and open it (allow installs from your browser when asked). ★ alerts are handed to Android ahead of time, so they arrive while the app is closed, for two days after you last opened it.

Or build it from source as below.

### Updates

Release builds for macOS and Linux update themselves. About every 12 hours the app checks the latest GitHub release. If there's a newer one, it downloads the file for your system, checks it against the release's `SHA256SUMS`, and installs it in place. A bar then offers to restart. You can turn auto-install off in that bar, and then it only tells you and offers an **Install** button. Click the version number in the header to check now. Android and copies built from source only tell you about new versions, with a link to the release.

Copies of the earlier Swift (macOS) and Python (Linux) versions update into this one the same way, keeping their settings.

### Build from source

All platforms need [Rust](https://rustup.rs) and Node.js.

- **macOS** (and the Xcode command line tools, `xcode-select --install`): `./macos/build.sh` builds `Tyrian Sidecar.app` and installs it to `/Applications`. Use `--no-install` to only build it.
- **Linux**: install the build packages (Debian/Ubuntu: `sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libsoup-3.0-dev`; see Tauri's [prerequisites](https://v2.tauri.app/start/prerequisites/) for others), then `cd app && npm ci && npx tauri build --no-bundle`, then `./linux/install.sh`.
- **Android** (and Android Studio's SDK and NDK): in `app/`, `npx tauri android init`, then `./android-setup.sh`, then `npx tauri android dev` with your phone connected.

While working on it, `cd app && npx tauri dev` runs the desktop app straight from the checkout.

## Where things are stored

| | macOS | Linux |
| --- | --- | --- |
| Settings and caches (moved automatically from the old `GW2Companion` / `gw2-companion` folder) | `~/Library/Application Support/TyrianSidecar/` | `~/.config/tyrian-sidecar/` |

On Android they're in the app's own storage.

Files are readable only by you (mode 600). If something breaks inside the app window, the last few script errors are kept in `errors.json` in the same folder. Your API key stays in the settings file and is only ever sent to `api.guildwars2.com`.

## Releasing

The version is in `VERSION`, and `Cargo.toml` (`[workspace.package] version`) must say the same; CI checks. Bump both in a pull request (e.g. `1.1.0` → `1.2.0`); CI fails it if that version is already released or not above `main`'s. A pull request from a branch of this repository (not a fork, not a draft) is merged by itself as soon as CI passes (**Auto-merge**, squash), and VERSION is checked again against `main` right before, so two pull requests can't both take a version: the second is left open with a comment. If it raised VERSION, the same run then releases the merge commit itself. When a version change reaches `main` any other way, the **Release** workflow builds the macOS app, the Linux archive and the Android APK, writes `SHA256SUMS`, and publishes them as GitHub Release `v1.2.0` with notes generated from the merged pull requests. Installed apps pick it up on their next check. The workflow can also be run by hand from the Actions tab; it skips a version that's already released.

The APK is signed with the key in the `ANDROID_KEYSTORE` secret (base64 of a Java keystore, password in `ANDROID_KEYSTORE_PASSWORD`). Android only installs an update signed with the same key, so keep a copy of it. Without the secret, a release has no APK, and CI builds use a throwaway key.

## How it works

The interface is a plain web page in `web/` (`app.js` for timers and mastery, `tp.js` for the Trading Post, `craft.js` for Crafting, `unlocks.js` for Unlocks). A native shell (`app/`, [Tauri](https://tauri.app)) shows it in a window, the same on every platform, and adds what a web page can't do on its own: notifications, clipboard, opening links, saving files, fetching from the GW2 Wiki (which blocks browser requests) including its images, and updates.

Logic shared by every platform lives in a Rust crate, `core/`, so it works the same everywhere and, on phones, without the page running:

- **Timers**: `core/src/events.rs` works out the schedule from the wiki's data. `core/tests/js_parity.rs` checks it against output recorded from the page's own code, so the port can't drift (`node tools/js-parity-fixture.cjs` records it again after changing either).
- **★ alerts**: `core/src/alerts.rs` plans them from the saved settings. Desktop checks every 15 seconds; Android hands the next two days to the system.

The page talks to the shell through three commands: `bridge` (messages such as saving settings), `ask` (requests with an answer: reading caches, fetches, updates) and `occurrences` (the timer list). `web/index.html` also opens in a normal browser for development. Settings then go to `localStorage`, and wiki requests need a proxy.

It's built to stay light next to the game. Only small data loads at startup: the Mastery, Trading Post, recipe and unlocks data is read from disk when you first open those tabs. The timer list is rebuilt once a minute, with only the countdowns updated in between, and nothing is drawn while the window is hidden. The Trading Post price history is saved only after a refresh, and order-size estimates go in their own small file.

CI (`.github/workflows/ci.yml`) checks the JavaScript, runs the Rust tests and builds every download (`build.yml`, the same build Release uses). The Linux archive is installed with its `install.sh` and started headless with `--selftest`, which checks that the timers render, the native fetch works, and caches get saved.

## Licence

The app's own code (everything in `web/`, `core/`, `app/`, `macos/`, `linux/`, `tools/` and the build files) is free software under the [GNU General Public License v3.0 or later](LICENSE). You can use, change and share it, but versions you distribute must stay under the GPL with their source available.

The bundled `data/wiki-events.json` isn't ours. It comes from the Guild Wars 2 Wiki, whose community content is under the [GNU FDL 1.3](https://www.gnu.org/licenses/fdl-1.3.html). Game names, text and other ArenaNet material remain ArenaNet's and NCSoft's.

## Data sources

- Event schedule and mastery locations: [Guild Wars 2 Wiki](https://wiki.guildwars2.com). A copy of the schedule ships in `data/wiki-events.json` for offline starts.
- Account, waypoints and current prices: the official [GW2 API](https://wiki.guildwars2.com/wiki/API:Main).
- Price history and sales volume: [DataWars2](https://datawars2.ie).

Trading Post ideas are estimates from past prices, not financial advice.

Guild Wars 2 is a trademark of ArenaNet, LLC. This is an unofficial fan project and isn't affiliated with or endorsed by ArenaNet or NCSoft.
