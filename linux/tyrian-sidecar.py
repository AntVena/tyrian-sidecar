#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Tyrian Sidecar — Linux wrapper around web/index.html (macOS: see macos/main.swift).

Provides the same native bridge as the macOS app: a window (optionally kept on top),
desktop notifications, clipboard, opening links in the default browser, settings/cache
files, a native fetch for the GW2 wiki/API, and a live refresh of the wiki event schedule.

Needs GTK 3 + WebKitGTK through PyGObject, e.g. on Debian/Ubuntu:
    sudo apt install python3-gi gir1.2-webkit2-4.1
"""
import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import urllib.parse
import urllib.request

import gi

gi.require_version("Gtk", "3.0")
for _v in ("4.1", "4.0"):
    try:
        gi.require_version("WebKit2", _v)
        break
    except ValueError:
        continue
else:
    sys.exit("Tyrian Sidecar needs WebKitGTK (gir1.2-webkit2-4.1). See README.md for install commands.")
from gi.repository import Gdk, Gio, GLib, Gtk, WebKit2  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
WEB = os.path.join(ROOT, "web")
BUNDLED_EVENTS = os.path.join(ROOT, "data", "wiki-events.json")
SUPPORT = os.environ.get("GW2C_CONFIG_DIR") or os.path.join(
    os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config"), "tyrian-sidecar")
_OLD = os.path.join(os.path.dirname(SUPPORT), "gw2-companion")   # the app's earlier name
if not os.environ.get("GW2C_CONFIG_DIR") and not os.path.exists(SUPPORT) and os.path.isdir(_OLD):
    os.rename(_OLD, SUPPORT)
os.makedirs(SUPPORT, mode=0o700, exist_ok=True)
SETTINGS = os.path.join(SUPPORT, "settings.json")
EVENT_CACHE = os.path.join(SUPPORT, "wiki-events.json")
WINDOW_STATE = os.path.join(SUPPORT, "window.json")
WIKI_DATA = "https://wiki.guildwars2.com/index.php?title=Widget:Event_timer/data.json&action=raw"
ALLOWED_HOSTS = {"wiki.guildwars2.com", "api.guildwars2.com"}
UA = "TyrianSidecar/1.0 (personal desktop app)"
# Updates come from this repository's GitHub releases.
REPO = "AntVena/tyrian-sidecar"
LATEST_URL = f"https://api.github.com/repos/{REPO}/releases/latest"
LINUX_ASSET = "tyrian-sidecar-linux.tar.gz"
SELFTEST = "--selftest" in sys.argv


def read_text(path):
    try:
        with open(path, encoding="utf-8") as f:
            return f.read()
    except OSError:
        return None


VERSION = (read_text(os.path.join(ROOT, "VERSION")) or "").strip()
# Only a copy put in place by install.sh updates itself (it runs the new install.sh);
# a git checkout is updated with git pull.
INSTALL_DIR = os.path.join(os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share"), "tyrian-sidecar")
UPDATABLE = bool(VERSION) and os.path.realpath(ROOT) == os.path.realpath(INSTALL_DIR) and os.access(ROOT, os.W_OK)


def write_private(text, path):
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def is_event_json(s):
    try:
        return bool(json.loads(s).get("events"))
    except (ValueError, AttributeError, TypeError):
        return False


def js_string(s):
    """Embed any string as a JS string literal (ASCII-only, so no U+2028 surprises)."""
    return json.dumps(s)


def http_get(url, timeout=30):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Cache-Control": "no-cache"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8")


def boot_script():
    settings = read_text(SETTINGS) or "{}"
    try:
        json.loads(settings)
    except ValueError:
        settings = "{}"
    events, source = read_text(EVENT_CACHE) or "", "cached"
    if not is_event_json(events):
        events, source = read_text(BUNDLED_EVENTS) or "{}", "bundled"

    def cache(name):
        return js_string(read_text(os.path.join(SUPPORT, name + ".json")) or "null")

    def lenient(name):
        return f"(function(){{ try {{ return JSON.parse({cache(name)}); }} catch(e) {{ return null; }} }})()"

    # Only small things go in at startup; tab data is read on demand (ask: readCache).

    return f"""
    window.GW2C_BOOT = {{
      settings: JSON.parse({js_string(settings)}),
      eventData: JSON.parse({js_string(events)}),
      eventSource: {js_string(source)},
      version: {js_string(VERSION)},
      updatable: {"true" if UPDATABLE else "false"},
      waypoints: {lenient("waypoints")}
    }};
    // Ask the shell and wait for the answer (fetch, readCache). The macOS shell has
    // reply-capable handlers; here replies are matched by id.
    (function () {{
      var n = 0, pending = {{}};
      window.GW2C_ASK = function (req) {{
        return new Promise(function (resolve, reject) {{
          var id = ++n; pending[id] = {{ resolve: resolve, reject: reject }};
          window.webkit.messageHandlers.gw2c.postMessage({{ cmd: 'ask', id: id, req: req }});
        }});
      }};
      window.GW2C_REPLY = function (id, text, err) {{
        var p = pending[id]; delete pending[id];
        if (p) err ? p.reject(new Error(err)) : p.resolve(text);
      }};
    }})();
    """


SELFTEST_JS = """
(async () => {
  const r = {};
  try {
    r.native = typeof hasNative !== 'undefined' && hasNative;
    r.timers = document.querySelectorAll('#ev-now li, #ev-next li').length;
    r.tabs = document.querySelectorAll('.tab').length;
    const t = await nativeAsk({ cmd: 'fetch', url: 'https://api.guildwars2.com/v2/build' });
    r.fetch = !!JSON.parse(t).id;
    native('saveCache', { name: 'selftest', data: '{"ok":true}' });
    r.readCache = JSON.parse(await nativeAsk({ cmd: 'readCache', name: 'selftest' })).ok === true;
  } catch (e) { r.error = String(e); }
  window.webkit.messageHandlers.gw2c.postMessage({ cmd: 'selftest', result: r });
})();
"""


class Sidecar(Gtk.Application):
    def __init__(self):
        super().__init__(application_id="local.tyriansidecar.app", flags=Gio.ApplicationFlags.NON_UNIQUE)
        self.win = self.web = None
        self.exit_code = 0

    # ---- window ---------------------------------------------------------------------
    def do_activate(self):
        ucm = WebKit2.UserContentManager()
        ucm.add_script(WebKit2.UserScript(
            boot_script(), WebKit2.UserContentInjectedFrames.TOP_FRAME,
            WebKit2.UserScriptInjectionTime.START, None, None))
        ucm.connect("script-message-received::gw2c", self.on_message)
        ucm.register_script_message_handler("gw2c")

        self.web = WebKit2.WebView.new_with_user_content_manager(ucm)
        self.web.set_background_color(Gdk.RGBA(0.086, 0.09, 0.106, 1))
        s = self.web.get_settings()
        s.set_enable_developer_extras("--devtools" in sys.argv)
        s.set_javascript_can_access_clipboard(True)
        self.web.connect("decide-policy", self.on_policy)
        self.web.connect("load-changed", self.on_load)

        self.win = Gtk.ApplicationWindow(application=self, title="Tyrian Sidecar")
        self.win.set_size_request(340, 400)
        st = self.load_window_state()
        self.win.set_default_size(st.get("w", 440), st.get("h", 760))
        if "x" in st and "y" in st:
            self.win.move(st["x"], st["y"])
        self.win.add(self.web)
        self.win.connect("delete-event", self.on_close)
        self.win.connect("key-press-event", self.on_key)
        try:
            if json.loads(read_text(SETTINGS) or "{}").get("onTop"):
                self.win.set_keep_above(True)
        except ValueError:
            pass
        self.web.load_uri(GLib.filename_to_uri(os.path.join(WEB, "index.html"), None))
        self.win.show_all()
        if SELFTEST:
            GLib.timeout_add_seconds(90, self.selftest_timeout)
        self.refresh_wiki_data()

    def load_window_state(self):
        try:
            return json.loads(read_text(WINDOW_STATE) or "{}")
        except ValueError:
            return {}

    def on_close(self, *_):
        w, h = self.win.get_size()
        x, y = self.win.get_position()
        write_private(json.dumps({"w": w, "h": h, "x": x, "y": y}), WINDOW_STATE)
        return False

    def on_key(self, _w, ev):
        ctrl = ev.state & Gdk.ModifierType.CONTROL_MASK
        if ctrl and ev.keyval in (Gdk.KEY_r, Gdk.KEY_R):
            self.web.reload()
            self.refresh_wiki_data()
            return True
        if ctrl and ev.keyval in (Gdk.KEY_q, Gdk.KEY_Q):
            self.on_close()
            self.quit()
            return True
        return False

    # ---- JS helpers -----------------------------------------------------------------
    def js(self, code):
        if hasattr(self.web, "evaluate_javascript"):   # WebKitGTK >= 2.40
            self.web.evaluate_javascript(code, -1, None, None, None, None, None)
        else:
            self.web.run_javascript(code, None, None, None)

    def on_load(self, _view, event):
        if SELFTEST and event == WebKit2.LoadEvent.FINISHED:
            GLib.timeout_add_seconds(5, lambda: (self.js(SELFTEST_JS), False)[1])

    # Links clicked inside the page open in the default browser, never inside the app.
    def on_policy(self, _view, decision, kind):
        if kind in (WebKit2.PolicyDecisionType.NAVIGATION_ACTION, WebKit2.PolicyDecisionType.NEW_WINDOW_ACTION):
            uri = decision.get_navigation_action().get_request().get_uri() or ""
            if uri.startswith(("https://", "http://")):
                self.open_uri(uri)
                decision.ignore()
                return True
        return False

    # Live schedule from the wiki; cached for offline starts.
    def refresh_wiki_data(self):
        def work():
            try:
                text = http_get(WIKI_DATA, 20)
            except Exception:
                return
            if not is_event_json(text):
                return
            write_private(text, EVENT_CACHE)
            GLib.idle_add(lambda: self.js(
                f"window.GW2C_onEventData && GW2C_onEventData(JSON.parse({js_string(text)}), 'live from wiki')") and False)
        threading.Thread(target=work, daemon=True).start()

    # ---- JS -> native ---------------------------------------------------------------
    def on_message(self, _ucm, result):
        value = result.get_js_value() if hasattr(result, "get_js_value") else result
        try:
            b = json.loads(value.to_json(0))
        except (ValueError, TypeError):
            return
        if not isinstance(b, dict):
            return
        cmd = b.get("cmd")
        if cmd == "saveSettings" and isinstance(b.get("data"), str):
            write_private(b["data"], SETTINGS)
        elif cmd == "saveCache":
            name, data = b.get("name"), b.get("data")
            if isinstance(name, str) and isinstance(data, str) and re.fullmatch(r"[a-z0-9-]+", name):
                write_private(data, os.path.join(SUPPORT, name + ".json"))
        elif cmd == "setOnTop":
            self.win.set_keep_above(bool(b.get("on")))
        elif cmd == "copy" and isinstance(b.get("text"), str):
            cb = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)
            cb.set_text(b["text"], -1)
            cb.store()
        elif cmd == "open" and isinstance(b.get("url"), str) and b["url"].startswith("https://"):
            self.open_uri(b["url"])
        elif cmd == "notify":
            self.notify(str(b.get("title") or "GW2"), str(b.get("body") or ""))
        elif cmd == "ask" and isinstance(b.get("req"), dict):
            self.ask(b.get("id"), b["req"])
        elif cmd == "restart":
            self.restart()
        elif cmd == "selftest" and SELFTEST:
            self.finish_selftest(b.get("result") or {})

    def reply(self, req_id, text, err=None):
        self.js(f"GW2C_REPLY({req_id}, {js_string(text)}, {js_string(err)})")

    def ask(self, req_id, req):
        """Requests that need an answer. Replies via GW2C_REPLY(id, text, err)."""
        if not isinstance(req_id, int):
            return
        if req.get("cmd") == "readCache":
            name = req.get("name")
            if not isinstance(name, str) or not re.fullmatch(r"[a-z0-9-]+", name):
                self.reply(req_id, None, "bad cache name")
            else:
                self.reply(req_id, read_text(os.path.join(SUPPORT, name + ".json")) or "")
        elif req.get("cmd") == "fetch":
            self.native_fetch(req_id, req.get("url"))
        elif req.get("cmd") == "fetchImage":
            self.native_fetch_image(req_id, req.get("url"))
        elif req.get("cmd") == "checkUpdate":
            self.check_update(req_id)
        elif req.get("cmd") == "installUpdate":
            self.install_update(req_id, req.get("version"))
        else:
            self.reply(req_id, None, "unknown request")

    def native_fetch(self, req_id, url):
        """Only GW2 wiki / API URLs, as in the macOS app."""
        u = urllib.parse.urlparse(url if isinstance(url, str) else "")
        if u.scheme != "https" or u.hostname not in ALLOWED_HOSTS:
            self.reply(req_id, None, "URL not allowed")
            return

        def work():
            try:
                text, err = http_get(url), None
            except Exception as e:  # noqa: BLE001 — any network error goes back to the page
                text, err = None, str(e)
            GLib.idle_add(lambda: self.reply(req_id, text, err) and False)
        threading.Thread(target=work, daemon=True).start()

    def native_fetch_image(self, req_id, url):
        """A wiki image (insight screenshots), returned as a data: URL. Images only, up to 5 MB."""
        u = urllib.parse.urlparse(url if isinstance(url, str) else "")
        if u.scheme != "https" or u.hostname != "wiki.guildwars2.com":
            self.reply(req_id, None, "URL not allowed")
            return

        def work():
            text, err = None, None
            try:
                req = urllib.request.Request(url, headers={"User-Agent": UA})
                with urllib.request.urlopen(req, timeout=30) as r:
                    ctype = (r.headers.get("Content-Type") or "").split(";")[0].strip()
                    data = r.read(5_000_001)
                if not ctype.startswith("image/") or len(data) > 5_000_000:
                    err = "not an image"
                else:
                    text = "data:%s;base64,%s" % (ctype, base64.b64encode(data).decode("ascii"))
            except Exception as e:  # noqa: BLE001
                err = str(e)
            GLib.idle_add(lambda: self.reply(req_id, text, err) and False)
        threading.Thread(target=work, daemon=True).start()

    # ---- updates from GitHub releases ---------------------------------------------------
    def latest_release(self):
        req = urllib.request.Request(LATEST_URL, headers={"User-Agent": UA, "Accept": "application/vnd.github+json"})
        with urllib.request.urlopen(req, timeout=20) as r:
            rel = json.loads(r.read().decode("utf-8"))
        assets = {a.get("name"): a.get("browser_download_url") for a in rel.get("assets") or []}
        return {"version": (rel.get("tag_name") or "").lstrip("v"), "url": rel.get("html_url") or "",
                "notes": (rel.get("body") or "")[:4000], "asset": assets.get(LINUX_ASSET), "sums": assets.get("SHA256SUMS")}

    def check_update(self, req_id):
        def work():
            try:
                rel, err = self.latest_release(), None
                rel.pop("sums", None)
                rel["asset"] = bool(rel["asset"])
                text = json.dumps(rel)
            except Exception as e:  # noqa: BLE001
                text, err = None, str(e)
            GLib.idle_add(lambda: self.reply(req_id, text, err) and False)
        threading.Thread(target=work, daemon=True).start()

    def install_update(self, req_id, want):
        """Download the release archive, check it against SHA256SUMS, unpack it and run its install.sh."""
        if not UPDATABLE:
            self.reply(req_id, None, "This copy can't update itself (running from source, or not writable).")
            return

        def get(url, limit=100_000_000):
            u = urllib.parse.urlparse(url or "")
            if u.scheme != "https" or u.hostname != "github.com" or not u.path.startswith(f"/{REPO}/releases/download/"):
                raise ValueError("unexpected download URL")
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=120) as r:
                data = r.read(limit + 1)
            if len(data) > limit:
                raise ValueError("download too large")
            return data

        def work():
            text, err = None, None
            try:
                rel = self.latest_release()
                if want and rel["version"] != want:
                    raise ValueError(f"latest release is {rel['version']}, not {want}")
                if not rel["asset"] or not rel["sums"]:
                    raise ValueError("the release has no Linux download")
                data = get(rel["asset"])
                sums = get(rel["sums"], 100_000).decode("utf-8")
                expect = next((ln.split()[0] for ln in sums.splitlines() if ln.split()[-1:] == [LINUX_ASSET]), None)
                if not expect or hashlib.sha256(data).hexdigest() != expect.lower():
                    raise ValueError("download doesn't match its checksum")
                with tempfile.TemporaryDirectory() as tmp:
                    arc = os.path.join(tmp, LINUX_ASSET)
                    with open(arc, "wb") as f:
                        f.write(data)
                    out = os.path.join(tmp, "x")
                    with tarfile.open(arc, "r:gz") as t:
                        for m in t.getmembers():   # no absolute paths, .. or links out of the folder
                            if m.name.startswith("/") or ".." in m.name.split("/") or m.issym() or m.islnk() or m.isdev():
                                raise ValueError("unexpected file in the archive: " + m.name)
                        t.extractall(out)
                    script = os.path.join(out, "tyrian-sidecar", "linux", "install.sh")
                    if not os.path.isfile(script):
                        raise ValueError("archive has no install script")
                    p = subprocess.run(["sh", script], capture_output=True, text=True, timeout=120)
                    if p.returncode:
                        raise ValueError((p.stdout + p.stderr).strip()[-400:] or "install failed")
                text = json.dumps({"version": rel["version"]})
            except Exception as e:  # noqa: BLE001
                err = str(e)
            GLib.idle_add(lambda: self.reply(req_id, text, err) and False)
        threading.Thread(target=work, daemon=True).start()

    def restart(self):
        self.on_close()
        os.execv(sys.executable, [sys.executable, os.path.realpath(__file__)] + [a for a in sys.argv[1:] if a != "--selftest"])

    def open_uri(self, uri):
        try:
            Gio.AppInfo.launch_default_for_uri(uri, None)
        except GLib.Error:
            if shutil.which("xdg-open"):
                subprocess.Popen(["xdg-open", uri])

    def notify(self, title, body):
        if shutil.which("notify-send"):
            subprocess.Popen(["notify-send", "--app-name=Tyrian Sidecar", title, body])
        else:
            n = Gio.Notification.new(title)
            n.set_body(body)
            self.send_notification(None, n)
        if shutil.which("canberra-gtk-play"):
            subprocess.Popen(["canberra-gtk-play", "-i", "message-new-instant"],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    # ---- self-test (CI) -------------------------------------------------------------
    def finish_selftest(self, r):
        r["cacheWritten"] = os.path.exists(os.path.join(SUPPORT, "selftest.json"))
        ok = r.get("native") and r.get("fetch") and r.get("timers", 0) > 0 and r.get("tabs", 0) >= 3 and r["cacheWritten"] and r.get("readCache")
        print("selftest:", json.dumps(r), "PASS" if ok else "FAIL", flush=True)
        self.exit_code = 0 if ok else 1
        self.quit()

    def selftest_timeout(self):
        print("selftest: TIMEOUT (page never reported back)", flush=True)
        self.exit_code = 2
        self.quit()
        return False


if __name__ == "__main__":
    app = Sidecar()
    app.run([sys.argv[0]])
    sys.exit(app.exit_code)
