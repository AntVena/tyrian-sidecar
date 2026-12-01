// SPDX-License-Identifier: GPL-3.0-or-later
// Tyrian Sidecar — native macOS wrapper around web/index.html (Linux: see linux/tyrian-sidecar.py).
// Provides: a real window (optionally always on top), macOS notifications, clipboard,
// opening links in the default browser, settings/cache files, and a live refresh of the
// GW2 Wiki event-timer schedule (fetched natively, so no CORS issues).
import AppKit
import CryptoKit
import WebKit

let supportDir: URL = {
    let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    let u = base.appendingPathComponent("TyrianSidecar", isDirectory: true)
    let old = base.appendingPathComponent("GW2Companion", isDirectory: true)   // the app's earlier name
    if !FileManager.default.fileExists(atPath: u.path), FileManager.default.fileExists(atPath: old.path) {
        try? FileManager.default.moveItem(at: old, to: u)
    }
    try? FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
    return u
}()
let settingsURL = supportDir.appendingPathComponent("settings.json")
let eventCacheURL = supportDir.appendingPathComponent("wiki-events.json")
let wikiDataURL = URL(string: "https://wiki.guildwars2.com/index.php?title=Widget:Event_timer/data.json&action=raw")!

func readText(_ u: URL) -> String? { try? String(contentsOf: u, encoding: .utf8) }
func writePrivate(_ text: String, to u: URL) {
    try? text.write(to: u, atomically: true, encoding: .utf8)
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: u.path)
}
func isEventJSON(_ s: String) -> Bool {
    guard let d = s.data(using: .utf8),
          let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { return false }
    return (o["events"] as? [String: Any])?.isEmpty == false
}
/// Safely embed a JSON (or any) string as a JS string literal.
func jsString(_ s: String) -> String {
    let d = try! JSONSerialization.data(withJSONObject: [s], options: [])
    let arr = String(data: d, encoding: .utf8)!   // ["..."]
    return String(arr.dropFirst().dropLast())
}

// ---- updates from this repository's GitHub releases ----------------------------------------
let appVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
let updateRepo = "AntVena/tyrian-sidecar"
let macAsset = "Tyrian-Sidecar-macOS.zip"
/// A release build in a folder we can write to (e.g. /Applications for an admin user) updates itself.
var appUpdatable: Bool {
    !appVersion.isEmpty && appVersion != "dev"
        && FileManager.default.isWritableFile(atPath: Bundle.main.bundleURL.deletingLastPathComponent().path)
}

enum Updater {
    struct Release { let version: String; let url: String; let notes: String; let asset: URL?; let sums: URL? }

    static func get(_ u: URL, limit: Int, _ done: @escaping (Data?, String?) -> Void) {
        var req = URLRequest(url: u, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 120)
        req.setValue("TyrianSidecar/1.0 (personal macOS app)", forHTTPHeaderField: "User-Agent")
        URLSession.shared.dataTask(with: req) { data, resp, err in
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            if code == 200, let data, data.count <= limit { done(data, nil) }
            else { done(nil, err?.localizedDescription ?? "HTTP \(code)") }
        }.resume()
    }

    static func latest(_ done: @escaping (Release?, String?) -> Void) {
        get(URL(string: "https://api.github.com/repos/\(updateRepo)/releases/latest")!, limit: 5_000_000) { data, err in
            guard let data, let j = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                done(nil, err ?? "bad reply"); return
            }
            var assets: [String: URL] = [:]
            for a in j["assets"] as? [[String: Any]] ?? [] {
                if let n = a["name"] as? String, let s = a["browser_download_url"] as? String, let u = URL(string: s) { assets[n] = u }
            }
            let tag = j["tag_name"] as? String ?? ""
            done(Release(version: tag.hasPrefix("v") ? String(tag.dropFirst()) : tag, url: j["html_url"] as? String ?? "",
                         notes: String((j["body"] as? String ?? "").prefix(4000)), asset: assets[macAsset], sums: assets["SHA256SUMS"]), nil)
        }
    }

    /// Only this repository's release downloads.
    static func isReleaseDownload(_ u: URL?) -> Bool {
        guard let u, u.scheme == "https", u.host == "github.com" else { return false }
        return u.path.hasPrefix("/\(updateRepo)/releases/download/")
    }

    /// Download the macOS zip, check it against SHA256SUMS, unpack it and swap it in for this app.
    static func install(want: String?, _ done: @escaping (String?, String?) -> Void) {
        guard appUpdatable else { done(nil, "This copy can't update itself (its folder isn't writable)."); return }
        latest { rel, err in
            guard let rel else { done(nil, err); return }
            if let want, !want.isEmpty, rel.version != want { done(nil, "the latest release is \(rel.version), not \(want)"); return }
            guard isReleaseDownload(rel.asset), isReleaseDownload(rel.sums), let asset = rel.asset, let sums = rel.sums else {
                done(nil, "the release has no macOS download"); return
            }
            get(sums, limit: 100_000) { sd, err in
                guard let sd, let text = String(data: sd, encoding: .utf8) else { done(nil, err ?? "no checksums"); return }
                let expect = text.split(separator: "\n")
                    .map { $0.split(separator: " ", omittingEmptySubsequences: true).map(String.init) }
                    .first(where: { $0.last == macAsset })?.first?.lowercased()
                get(asset, limit: 200_000_000) { data, err in
                    guard let data else { done(nil, err ?? "download failed"); return }
                    let hex = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
                    guard let expect, hex == expect else { done(nil, "the download doesn't match its checksum"); return }
                    let fm = FileManager.default
                    let tmp = fm.temporaryDirectory.appendingPathComponent("tyrian-sidecar-update-\(UUID().uuidString)")
                    defer { try? fm.removeItem(at: tmp) }
                    do {
                        try fm.createDirectory(at: tmp, withIntermediateDirectories: true)
                        let zipURL = tmp.appendingPathComponent(macAsset), out = tmp.appendingPathComponent("x")
                        try data.write(to: zipURL)
                        let p = Process()
                        p.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
                        p.arguments = ["-x", "-k", zipURL.path, out.path]
                        try p.run(); p.waitUntilExit()
                        let newApp = out.appendingPathComponent("Tyrian Sidecar.app")
                        guard p.terminationStatus == 0,
                              fm.fileExists(atPath: newApp.appendingPathComponent("Contents/MacOS/TyrianSidecar").path) else {
                            done(nil, "couldn't unpack the update"); return
                        }
                        _ = try fm.replaceItemAt(Bundle.main.bundleURL, withItemAt: newApp)
                        done(rel.version, nil)
                    } catch { done(nil, error.localizedDescription) }
                }
            }
        }
    }
}

/// JS: `await window.webkit.messageHandlers.gw2ask.postMessage({cmd, ...})` -> text.
///   {cmd: "readCache", name}  a cache file's text ("" if missing). Big caches are read when a tab
///                             needs them instead of being injected at startup.
///   {cmd: "fetch", url}       the wiki blocks cross-site browser requests, so the app fetches for
///                             the page. Only GW2 wiki / API URLs are allowed.
///   {cmd: "fetchImage", url}  a wiki image as a data: URL (insight screenshots).
///   {cmd: "checkUpdate"}      the latest GitHub release: {version, url, notes, asset}.
///   {cmd: "installUpdate", version}  download, verify and install it; restart with {cmd: "restart"}.
final class NativeAsk: NSObject, WKScriptMessageHandlerWithReply {
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let b = m.body as? [String: Any] else { replyHandler(nil, "bad request"); return }
        if b["cmd"] as? String == "readCache" {
            guard let name = b["name"] as? String, name.range(of: "^[a-z0-9-]+$", options: .regularExpression) != nil else {
                replyHandler(nil, "bad cache name"); return
            }
            replyHandler(readText(supportDir.appendingPathComponent(name + ".json")) ?? "", nil); return
        }
        if let cmd = b["cmd"] as? String, cmd == "checkUpdate" || cmd == "installUpdate" {
            let reply: (Any?, String?) -> Void = { t, e in DispatchQueue.main.async { replyHandler(t, e) } }
            let json: ([String: Any]) -> String? = { o in
                (try? JSONSerialization.data(withJSONObject: o)).flatMap { String(data: $0, encoding: .utf8) }
            }
            if cmd == "checkUpdate" {
                Updater.latest { rel, err in
                    guard let rel else { reply(nil, err); return }
                    reply(json(["version": rel.version, "url": rel.url, "notes": rel.notes, "asset": rel.asset != nil]), nil)
                }
            } else {
                Updater.install(want: b["version"] as? String) { v, err in
                    if let v { reply(json(["version": v]), nil) } else { reply(nil, err ?? "update failed") }
                }
            }
            return
        }
        guard let s = b["url"] as? String, let u = URL(string: s),
              u.scheme == "https", ["wiki.guildwars2.com", "api.guildwars2.com"].contains(u.host ?? "") else {
            replyHandler(nil, "URL not allowed"); return
        }
        if b["cmd"] as? String == "fetchImage" {
            // wiki screenshots for insights, returned as a data: URL (images only, up to 5 MB)
            guard u.host == "wiki.guildwars2.com" else { replyHandler(nil, "URL not allowed"); return }
            var req = URLRequest(url: u, timeoutInterval: 30)
            req.setValue("TyrianSidecar/1.0 (personal macOS app)", forHTTPHeaderField: "User-Agent")
            URLSession.shared.dataTask(with: req) { data, resp, err in
                let http = resp as? HTTPURLResponse
                let type = (http?.mimeType ?? "").lowercased()
                DispatchQueue.main.async {
                    if http?.statusCode == 200, type.hasPrefix("image/"), let data, data.count <= 5_000_000 {
                        replyHandler("data:\(type);base64,\(data.base64EncodedString())", nil)
                    } else { replyHandler(nil, err?.localizedDescription ?? "not an image") }
                }
            }.resume()
            return
        }
        var req = URLRequest(url: u, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        req.setValue("TyrianSidecar/1.0 (personal macOS app)", forHTTPHeaderField: "User-Agent")
        URLSession.shared.dataTask(with: req) { data, resp, err in
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            let text = data.flatMap { String(data: $0, encoding: .utf8) }
            DispatchQueue.main.async {
                if code == 200, let text { replyHandler(text, nil) }
                else { replyHandler(nil, err?.localizedDescription ?? "HTTP \(code)") }
            }
        }.resume()
    }
}

final class App: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate, NSWindowDelegate {
    var window: NSWindow!
    var web: WKWebView!

    func applicationDidFinishLaunching(_ n: Notification) {
        buildMenu()
        let res = Bundle.main.resourceURL!.appendingPathComponent("web")

        // Boot data injected before the page's scripts run.
        let settings = readText(settingsURL).flatMap { s -> String? in
            (try? JSONSerialization.jsonObject(with: Data(s.utf8))) != nil ? s : nil } ?? "{}"
        var eventsJSON = readText(eventCacheURL) ?? ""
        var eventSource = "cached"
        if !isEventJSON(eventsJSON) {
            eventsJSON = readText(res.appendingPathComponent("wiki-events.json")) ?? "{}"
            eventSource = "bundled"
        }
        // Only small things go in at startup; tab data is read on demand (gw2ask readCache).
        let waypoints = readText(supportDir.appendingPathComponent("waypoints.json")) ?? "null"
        let boot = """
        window.GW2C_BOOT = {
          settings: JSON.parse(\(jsString(settings))),
          eventData: JSON.parse(\(jsString(eventsJSON))),
          eventSource: \(jsString(eventSource)),
          version: \(jsString(appVersion)),
          updatable: \(appUpdatable ? "true" : "false"),
          waypoints: (function(){ try { return JSON.parse(\(jsString(waypoints))); } catch(e) { return null; } })()
        };
        """

        let cfg = WKWebViewConfiguration()
        cfg.userContentController.addUserScript(WKUserScript(source: boot, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        cfg.userContentController.add(self, name: "gw2c")
        cfg.userContentController.addScriptMessageHandler(NativeAsk(), contentWorld: .page, name: "gw2ask")
        web = WKWebView(frame: .zero, configuration: cfg)
        web.navigationDelegate = self
        web.setValue(false, forKey: "drawsBackground")

        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 440, height: 760),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "Tyrian Sidecar"
        window.minSize = NSSize(width: 340, height: 400)
        window.backgroundColor = NSColor(red: 0.086, green: 0.09, blue: 0.106, alpha: 1)
        window.contentView = web
        window.delegate = self
        window.setFrameAutosaveName("TyrianSidecarMain")
        if !window.setFrameUsingName("TyrianSidecarMain") {
            // first run: park it on the right edge of the main screen
            if let vf = NSScreen.main?.visibleFrame {
                window.setFrame(NSRect(x: vf.maxX - 450, y: vf.minY + 20, width: 440, height: min(800, vf.height - 40)), display: false)
            }
        }
        if let d = try? JSONSerialization.jsonObject(with: Data(settings.utf8)) as? [String: Any],
           d["onTop"] as? Bool == true { window.level = .floating }
        window.collectionBehavior = [.fullScreenAuxiliary, .canJoinAllSpaces]

        web.loadFileURL(res.appendingPathComponent("index.html"), allowingReadAccessTo: res)
        window.makeKeyAndOrderFront(nil)
        if !CommandLine.arguments.contains("--background") { NSApp.activate(ignoringOtherApps: true) }

        refreshWikiData()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ s: NSApplication) -> Bool { true }

    // Live schedule from the wiki; cached for offline starts.
    func refreshWikiData() {
        var req = URLRequest(url: wikiDataURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.setValue("TyrianSidecar/1.0 (personal macOS app)", forHTTPHeaderField: "User-Agent")
        URLSession.shared.dataTask(with: req) { data, resp, _ in
            guard let data, (resp as? HTTPURLResponse)?.statusCode == 200,
                  let text = String(data: data, encoding: .utf8), isEventJSON(text) else { return }
            writePrivate(text, to: eventCacheURL)
            DispatchQueue.main.async {
                self.web.evaluateJavaScript("window.GW2C_onEventData && GW2C_onEventData(JSON.parse(\(jsString(text))), 'live from wiki')")
            }
        }.resume()
    }

    // JS -> native
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        guard let b = m.body as? [String: Any], let cmd = b["cmd"] as? String else { return }
        switch cmd {
        case "saveSettings":
            if let s = b["data"] as? String { writePrivate(s, to: settingsURL) }
        case "saveCache":
            if let name = b["name"] as? String, let s = b["data"] as? String,
               name.range(of: "^[a-z0-9-]+$", options: .regularExpression) != nil {
                writePrivate(s, to: supportDir.appendingPathComponent(name + ".json"))
            }
        case "setOnTop":
            window.level = (b["on"] as? Bool == true) ? .floating : .normal
        case "copy":
            if let t = b["text"] as? String {
                NSPasteboard.general.clearContents(); NSPasteboard.general.setString(t, forType: .string)
            }
        case "open":
            if let s = b["url"] as? String, let u = URL(string: s), u.scheme == "https" { NSWorkspace.shared.open(u) }
        case "notify":
            notify(title: b["title"] as? String ?? "GW2", body: b["body"] as? String ?? "")
        case "restart":
            // start the (updated) app again once this one has quit
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/bin/sh")
            p.arguments = ["-c", "sleep 1; /usr/bin/open \"$0\"", Bundle.main.bundlePath]
            try? p.run()
            NSApp.terminate(nil)
        default: break
        }
    }

    // macOS notification via osascript (works for an unsigned local app) + a sound.
    func notify(title: String, body: String) {
        let esc: (String) -> String = { $0.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        p.arguments = ["-e", "display notification \"\(esc(body))\" with title \"\(esc(title))\" sound name \"Glass\""]
        try? p.run()
    }

    // Links clicked inside the page open in the default browser, never inside the app.
    func webView(_ w: WKWebView, decidePolicyFor a: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let u = a.request.url, u.scheme == "https" || u.scheme == "http" {
            NSWorkspace.shared.open(u); decisionHandler(.cancel)
        } else { decisionHandler(.allow) }
    }

    func buildMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem(); main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Reload", action: #selector(reload), keyEquivalent: "r").target = self
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide Tyrian Sidecar", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Quit Tyrian Sidecar", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        // Edit menu so copy/paste work in the API-key field
        let editItem = NSMenuItem(); main.addItem(editItem)
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        NSApp.mainMenu = main
    }
    @objc func reload() { web.reload(); refreshWikiData() }
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
