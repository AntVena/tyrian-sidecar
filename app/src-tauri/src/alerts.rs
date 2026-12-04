// SPDX-License-Identifier: GPL-3.0-or-later
//! ★ alerts, planned by `tyrian_core::alerts` from the saved settings.
//!
//! - Desktop: checked every 15 seconds while the app runs, as the page used to.
//! - Phones: the next two days of alerts are handed to the system, which delivers them while
//!   the app is closed (and after a restart of the phone). They're planned again whenever the
//!   settings or the schedule change, and every 10 minutes while the app is open.

use std::time::Duration;

use tauri::{AppHandle, Manager};
#[allow(unused_imports)] // macOS shows notifications through osascript
use tauri_plugin_notification::NotificationExt;
use tyrian_core::alerts::{self as plan, Alert};

use crate::files::write_private;
use crate::{now_ms, Shared};

#[cfg(desktop)]
const EVERY: Duration = Duration::from_secs(15);
#[cfg(mobile)]
const EVERY: Duration = Duration::from_secs(600);

/// How far ahead to plan: the longest lead is 15 minutes, so desktop only needs a little;
/// phones schedule two days ahead.
#[cfg(desktop)]
const HORIZON: i64 = 30 * 60_000;
#[cfg(mobile)]
const HORIZON: i64 = plan::HORIZON;

pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        #[cfg(mobile)]
        ask_permission(&app);
        loop {
            replan(&app);
            std::thread::sleep(EVERY);
        }
    });
}

/// Android 13+ asks the user before an app may post notifications.
#[cfg(mobile)]
fn ask_permission(app: &AppHandle) {
    use tauri::plugin::PermissionState;
    let n = app.notification();
    if !matches!(n.permission_state(), Ok(PermissionState::Granted)) {
        let _ = n.request_permission();
    }
}

/// Works out the alerts again: shows what's due now and (phones) schedules the rest.
pub fn replan(app: &AppHandle) {
    let sh = app.state::<Shared>();
    let data = sh.data.read().unwrap().clone();
    let prefs = sh.prefs.lock().unwrap().clone();
    let mut st = sh.alert_state.lock().unwrap();
    let before = serde_json::to_string(&*st).unwrap_or_default();
    let now = now_ms();

    #[cfg(mobile)]
    {
        let pending = st.take_scheduled(now);
        if !pending.is_empty() {
            let _ = app.notification().cancel(pending);
        }
    }
    let p = plan::plan(&data, &prefs, &mut st, now, HORIZON, &chrono::Local);
    if let Some(a) = &p.now {
        show(app, Some(a.id), &a.title, &a.body);
    }
    #[cfg(mobile)]
    {
        let scheduled: Vec<Alert> = p.later.into_iter().filter(|a| schedule(app, a)).collect();
        st.record_scheduled(&scheduled);
    }
    #[cfg(desktop)]
    let _: Vec<Alert> = p.later; // desktop just checks again in 15 seconds

    let after = serde_json::to_string(&*st).unwrap_or_default();
    if after != before {
        let _ = write_private(&sh.path("alerts"), &after);
    }
}

/// A notification now, with a sound on desktop.
pub fn show(app: &AppHandle, id: Option<i32>, title: &str, body: &str) {
    // macOS: through osascript, which works for an app that isn't notarised
    #[cfg(target_os = "macos")]
    {
        let _ = (app, id);
        let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
        let script = format!("display notification \"{}\" with title \"{}\" sound name \"Glass\"", esc(body), esc(title));
        let _ = std::process::Command::new("/usr/bin/osascript").arg("-e").arg(script).spawn();
    }
    #[cfg(not(target_os = "macos"))]
    {
        let mut b = app.notification().builder().title(title).body(body).large_body(body);
        if let Some(id) = id {
            b = b.id(id);
        }
        let _ = b.show();
    }
    // Linux: the desktop's "new message" sound, when it has one
    #[cfg(target_os = "linux")]
    {
        use std::process::{Command, Stdio};
        let _ = Command::new("canberra-gtk-play")
            .args(["-i", "message-new-instant"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
}

/// Hands one alert to the system for later. False if it refused.
#[cfg(mobile)]
fn schedule(app: &AppHandle, a: &Alert) -> bool {
    use tauri_plugin_notification::Schedule;
    let Ok(date) = time::OffsetDateTime::from_unix_timestamp_nanos(a.at as i128 * 1_000_000) else { return false };
    app.notification()
        .builder()
        .id(a.id)
        .title(&a.title)
        .body(&a.body)
        .large_body(&a.body)
        .schedule(Schedule::At { date, repeating: false, allow_while_idle: true })
        .show()
        .is_ok()
}
