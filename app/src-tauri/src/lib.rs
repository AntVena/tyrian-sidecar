// SPDX-License-Identifier: GPL-3.0-or-later
//! Tyrian Sidecar's shell for desktop and Android: shows the page in `web/` and gives it what a
//! web page can't do on its own, as `macos/main.swift` and `linux/tyrian-sidecar.py` do. The
//! page calls three commands:
//!
//! - `bridge`: fire-and-forget messages (saveSettings, saveCache, copy, open, notify, …), the
//!   same `{cmd, …}` objects the other shells receive
//! - `ask`: requests with an answer (readCache, fetch, fetchImage, checkUpdate, installUpdate)
//! - `occurrences`: the timer list, worked out by `tyrian-core`
//!
//! ★ alerts are planned here, from the saved settings, so they don't depend on the page running:
//! on Android they're handed to the system ahead of time.

mod alerts;
mod files;

use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use base64::Engine;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_opener::OpenerExt;
use tyrian_core::alerts::Prefs;
use tyrian_core::events::{EventData, Occurrence};

use files::{cache_name_ok, read_text, write_private};

const VERSION: &str = include_str!("../../../VERSION");
const WIKI_DATA: &str = "https://wiki.guildwars2.com/index.php?title=Widget:Event_timer/data.json&action=raw";
const ALLOWED_HOSTS: &[&str] = &["wiki.guildwars2.com", "api.guildwars2.com"];
const REPO: &str = "AntVena/tyrian-sidecar";

/// What every command shares.
pub struct Shared {
    support: PathBuf,
    data: RwLock<Arc<EventData>>,
    prefs: Mutex<Prefs>,
    alert_state: Mutex<tyrian_core::alerts::State>,
    http: reqwest::Client,
    selftest: bool,
}

impl Shared {
    fn path(&self, name: &str) -> PathBuf {
        self.support.join(format!("{name}.json"))
    }
}

fn version() -> &'static str {
    VERSION.trim()
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init());
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_window_state::Builder::default().build());
    }
    builder
        .setup(|app| {
            let handle = app.handle().clone();
            let support = files::support_dir(&handle);
            files::ensure_dir(&support);
            let (data, source) = event_data(&support);
            let settings = read_text(&support.join("settings.json")).unwrap_or_default();
            let prefs = Prefs::from_settings(&serde_json::from_str(&settings).unwrap_or(Value::Null));
            let alert_state = read_text(&support.join("alerts.json"))
                .and_then(|t| serde_json::from_str(&t).ok())
                .unwrap_or_default();
            let shared = Shared {
                http: reqwest::Client::builder()
                    .user_agent(format!("TyrianSidecar/{} (personal app)", version()))
                    .timeout(Duration::from_secs(30))
                    .build()?,
                data: RwLock::new(Arc::new(data.0)),
                prefs: Mutex::new(prefs),
                alert_state: Mutex::new(alert_state),
                selftest: std::env::args().any(|a| a == "--selftest"),
                support,
            };
            let boot = boot_script(&shared, &data.1, source);
            app.manage(shared);
            open_window(&handle, &boot)?;
            alerts::start(handle);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![bridge, ask, occurrences])
        .run(tauri::generate_context!())
        .expect("error while running Tyrian Sidecar");
}

/// The last schedule fetched from the wiki, or the one shipped with the app.
fn event_data(support: &std::path::Path) -> ((EventData, String), &'static str) {
    if let Some(text) = read_text(&support.join("wiki-events.json")) {
        if let Ok(d) = EventData::parse(&text) {
            if !d.events.is_empty() {
                return ((d, text), "cached");
            }
        }
    }
    ((EventData::bundled(), tyrian_core::BUNDLED_EVENTS.to_string()), "bundled")
}

/// Any string as a JS string literal.
fn js_str(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

/// `window.GW2C_BOOT`, as the other shells set it up, plus what this shell adds.
fn boot_script(sh: &Shared, events: &str, source: &str) -> String {
    let settings = read_text(&sh.path("settings")).filter(|t| serde_json::from_str::<Value>(t).is_ok());
    let waypoints = read_text(&sh.path("waypoints")).unwrap_or_else(|| "null".into());
    format!(
        r#"window.GW2C_BOOT = {{
  settings: JSON.parse({settings}),
  eventData: JSON.parse({events}),
  eventSource: {source},
  version: {version},
  updatable: false,
  waypoints: (function () {{ try {{ return JSON.parse({waypoints}); }} catch (e) {{ return null; }} }})(),
  platform: {platform},
  core: true,
  nativeAlerts: true
}};"#,
        settings = js_str(settings.as_deref().unwrap_or("{}")),
        events = js_str(events),
        source = js_str(source),
        version = js_str(version()),
        waypoints = js_str(&waypoints),
        platform = js_str(std::env::consts::OS),
    )
}

fn open_window(app: &AppHandle, boot: &str) -> tauri::Result<()> {
    let opener = app.clone();
    let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .initialization_script(boot)
        // links inside the page open in the browser, never in the app
        .on_navigation(move |url| {
            let external = matches!(url.scheme(), "http" | "https")
                && !matches!(url.host_str(), Some("tauri.localhost") | Some("localhost"));
            if external {
                let _ = opener.opener().open_url(url.as_str(), None::<&str>);
            }
            !external
        });
    #[cfg(desktop)]
    let builder = {
        let on_top = app.state::<Shared>().prefs_on_top();
        builder
            .title("Tyrian Sidecar")
            .inner_size(440.0, 760.0)
            .min_inner_size(340.0, 400.0)
            .always_on_top(on_top)
    };
    builder.build()?;
    Ok(())
}

impl Shared {
    #[cfg(desktop)]
    fn prefs_on_top(&self) -> bool {
        read_text(&self.path("settings"))
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|s| s.get("onTop").and_then(Value::as_bool))
            .unwrap_or(false)
    }
}

// ---------------------------------------------------------------- commands

/// Fire-and-forget messages from the page.
#[tauri::command]
fn bridge(app: AppHandle, sh: State<Shared>, msg: Value) {
    let s = |k: &str| msg.get(k).and_then(Value::as_str);
    match s("cmd").unwrap_or("") {
        "saveSettings" => {
            let Some(text) = s("data") else { return };
            let Ok(v) = serde_json::from_str::<Value>(text) else { return };
            let _ = write_private(&sh.path("settings"), text);
            let after = Prefs::from_settings(&v);
            let before = std::mem::replace(&mut *sh.prefs.lock().unwrap(), after.clone());
            if before != after {
                sh.alert_state.lock().unwrap().settings_changed(&before, &after, now_ms());
                alerts::replan(&app);
            }
        }
        "saveCache" => {
            if let (Some(name), Some(data)) = (s("name"), s("data")) {
                if cache_name_ok(name) {
                    let _ = write_private(&sh.path(name), data);
                }
            }
        }
        "setOnTop" => {
            #[cfg(desktop)]
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_always_on_top(msg.get("on").and_then(Value::as_bool).unwrap_or(false));
            }
        }
        "copy" => {
            if let Some(t) = s("text") {
                let _ = app.clipboard().write_text(t);
            }
        }
        "open" => {
            if let Some(url) = s("url").filter(|u| u.starts_with("https://")) {
                let _ = app.opener().open_url(url, None::<&str>);
            }
        }
        "notify" => alerts::show(&app, None, s("title").unwrap_or("GW2"), s("body").unwrap_or("")),
        "restart" => app.restart(),
        // the page has started: fetch the live schedule (and run the self-test)
        "ready" => {
            refresh_wiki_data(app.clone());
            if sh.selftest {
                selftest::start(&app);
            }
        }
        "selftest" if sh.selftest => selftest::finish(&app, &sh, msg.get("result").cloned().unwrap_or(Value::Null)),
        _ => {}
    }
}

/// Requests that need an answer. The answer is text, as in the other shells.
#[tauri::command]
async fn ask(sh: State<'_, Shared>, req: Value) -> Result<String, String> {
    let s = |k: &str| req.get(k).and_then(Value::as_str);
    match s("cmd").unwrap_or("") {
        "readCache" => {
            let name = s("name").filter(|n| cache_name_ok(n)).ok_or("bad cache name")?;
            Ok(read_text(&sh.path(name)).unwrap_or_default())
        }
        "fetch" => {
            let url = allowed(s("url"), ALLOWED_HOSTS)?;
            let r = sh.http.get(url).header("Cache-Control", "no-cache").send().await.map_err(err)?;
            r.error_for_status().map_err(err)?.text().await.map_err(err)
        }
        "fetchImage" => {
            let url = allowed(s("url"), &["wiki.guildwars2.com"])?;
            let r = sh.http.get(url).send().await.map_err(err)?.error_for_status().map_err(err)?;
            let ctype = r
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.split(';').next())
                .unwrap_or("")
                .trim()
                .to_string();
            let bytes = r.bytes().await.map_err(err)?;
            if !ctype.starts_with("image/") || bytes.len() > 5_000_000 {
                return Err("not an image".into());
            }
            Ok(format!("data:{ctype};base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes)))
        }
        "checkUpdate" => check_update(&sh).await,
        "installUpdate" => Err("This build can't update itself yet: download the new version from the release page.".into()),
        _ => Err("unknown request".into()),
    }
}

/// The timer list for `[from, to)`, without the hidden events.
#[tauri::command]
fn occurrences(sh: State<Shared>, from: i64, to: i64, hidden: Vec<String>) -> Vec<Occurrence> {
    sh.data.read().unwrap().occurrences(from, to, &hidden)
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Only https URLs on the given hosts.
fn allowed<'a>(url: Option<&'a str>, hosts: &[&str]) -> Result<&'a str, String> {
    let url = url.unwrap_or("");
    let rest = url.strip_prefix("https://").ok_or("URL not allowed")?;
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    if hosts.contains(&host) {
        Ok(url)
    } else {
        Err("URL not allowed".into())
    }
}

/// The latest GitHub release, for the page's "new version" bar.
async fn check_update(sh: &Shared) -> Result<String, String> {
    let r = sh
        .http
        .get(format!("https://api.github.com/repos/{REPO}/releases/latest"))
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(err)?
        .error_for_status()
        .map_err(err)?;
    let rel: Value = serde_json::from_str(&r.text().await.map_err(err)?).map_err(err)?;
    let asset = match std::env::consts::OS {
        "android" => "tyrian-sidecar-android.apk",
        "macos" => "Tyrian-Sidecar-macOS.zip",
        _ => "tyrian-sidecar-linux.tar.gz",
    };
    let has_asset = rel["assets"].as_array().is_some_and(|a| a.iter().any(|x| x["name"] == asset));
    let notes: String = rel["body"].as_str().unwrap_or("").chars().take(4000).collect();
    Ok(json!({
        "version": rel["tag_name"].as_str().unwrap_or("").trim_start_matches('v'),
        "url": rel["html_url"].as_str().unwrap_or(""),
        "notes": notes,
        "asset": has_asset,
    })
    .to_string())
}

/// The live schedule from the wiki, cached for offline starts and handed to the page.
fn refresh_wiki_data(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let sh = app.state::<Shared>();
        let Ok(r) = sh.http.get(WIKI_DATA).header("Cache-Control", "no-cache").send().await else { return };
        let Ok(text) = r.error_for_status().map(|r| r.text()) else { return };
        let Ok(text) = text.await else { return };
        let Ok(data) = EventData::parse(&text) else { return };
        if data.events.is_empty() {
            return;
        }
        let _ = write_private(&sh.path("wiki-events"), &text);
        *sh.data.write().unwrap() = Arc::new(data);
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.eval(format!(
                "window.GW2C_onEventData && GW2C_onEventData(JSON.parse({}), 'live from wiki')",
                js_str(&text)
            ));
        }
        alerts::replan(&app);
    });
}

/// `--selftest` (CI): loads the page, then checks the timers, the native fetch and the cache
/// files, like the Linux shell's self-test. Prints PASS or FAIL and exits.
mod selftest {
    use super::*;

    const JS: &str = r#"
(async () => {
  const r = {};
  try {
    r.native = typeof hasNative !== 'undefined' && hasNative;
    r.core = !!(window.GW2C_BOOT && GW2C_BOOT.core);
    r.timers = document.querySelectorAll('#ev-now li:not(.empty), #ev-next li:not(.empty)').length;
    r.tabs = document.querySelectorAll('.tab').length;
    const t = await nativeAsk({ cmd: 'fetch', url: 'https://api.guildwars2.com/v2/build' });
    r.fetch = !!JSON.parse(t).id;
  } catch (e) { r.error = String(e); }
  try {
    native('saveCache', { name: 'selftest', data: '{"ok":true}' });
    await new Promise((ok) => setTimeout(ok, 300));
    r.readCache = JSON.parse(await nativeAsk({ cmd: 'readCache', name: 'selftest' })).ok === true;
  } catch (e) { r.cacheError = String(e); }
  native('selftest', { result: r });
})();
"#;

    pub fn start(app: &AppHandle) {
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(5));
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.eval(JS);
            }
            std::thread::sleep(Duration::from_secs(85));
            println!("selftest: TIMEOUT (page never reported back)");
            app.exit(2);
        });
    }

    pub fn finish(app: &AppHandle, sh: &Shared, mut r: Value) {
        r["cacheWritten"] = json!(sh.path("selftest").exists());
        let ok = r["native"] == true
            && r["core"] == true
            && r["timers"].as_u64().unwrap_or(0) > 0
            && r["tabs"].as_u64().unwrap_or(0) >= 3
            && r["cacheWritten"] == true
            && r["readCache"] == true
            && (r["fetch"] == true || std::env::var_os("SELFTEST_OFFLINE").is_some());
        println!("selftest: {r} {}", if ok { "PASS" } else { "FAIL" });
        app.exit(if ok { 0 } else { 1 });
    }
}

#[cfg(test)]
mod tests {
    use super::allowed;

    #[test]
    fn only_https_on_listed_hosts() {
        let hosts = &["wiki.guildwars2.com"];
        assert!(allowed(Some("https://wiki.guildwars2.com/api.php?x=1"), hosts).is_ok());
        for bad in [
            "http://wiki.guildwars2.com/",
            "https://wiki.guildwars2.com.evil.example/",
            "https://evil.example/?https://wiki.guildwars2.com/",
            "https://user@wiki.guildwars2.com/",
            "",
        ] {
            assert!(allowed(Some(bad), hosts).is_err(), "{bad}");
        }
    }
}
