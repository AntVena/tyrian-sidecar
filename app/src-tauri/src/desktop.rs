// SPDX-License-Identifier: GPL-3.0-or-later
//! Desktop window behaviour, as the earlier shells had it:
//!
//! - macOS: an app menu with Reload, Hide and Quit, and an Edit menu (so copy and paste work in
//!   the API-key field); the window shows on every Space and floats over a full-screen game; on
//!   first run it opens on the right edge of the main screen; `--background` starts it without
//!   bringing it to the front.
//! - Ctrl+R (⌘R) reloads the page, which also fetches the schedule again; Ctrl+Q quits (the page
//!   sends both, see `web/app.js`).

use tauri::{AppHandle, Manager, WebviewWindow};

/// The page's background, so the window doesn't flash white before it loads.
pub const BACKGROUND: tauri::window::Color = tauri::window::Color(22, 23, 27, 255);

pub fn background_start() -> bool {
    std::env::args().any(|a| a == "--background")
}

/// Whether the window has never been opened before (nothing saved by the window-state plugin).
pub fn first_run(app: &AppHandle) -> bool {
    app.path()
        .app_config_dir()
        .map(|d| !d.join(tauri_plugin_window_state::DEFAULT_FILENAME).exists())
        .unwrap_or(false)
}

/// After the window is built.
pub fn setup(app: &AppHandle, w: &WebviewWindow, first_run: bool) -> tauri::Result<()> {
    #[cfg(target_os = "macos")]
    {
        app.set_menu(menu(app)?)?;
        app.on_menu_event(|app, e| {
            if e.id() == "reload" {
                reload(app);
            }
        });
        float_over_fullscreen(w);
        if first_run {
            park_on_right_edge(w);
        }
    }
    let _ = (app, w, first_run);
    Ok(())
}

pub fn reload(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.reload(); // the page then says "ready", which fetches the schedule again
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
    let reload = MenuItemBuilder::with_id("reload", "Reload").accelerator("CmdOrCtrl+R").build(app)?;
    let app_menu = SubmenuBuilder::new(app, "Tyrian Sidecar")
        .item(&reload)
        .separator()
        .hide()
        .quit()
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit").cut().copy().paste().select_all().build()?;
    MenuBuilder::new(app).items(&[&app_menu, &edit]).build()
}

/// On every Space, and above a full-screen game (the reason to keep it on top at all).
#[cfg(target_os = "macos")]
fn float_over_fullscreen(w: &WebviewWindow) {
    use objc2_app_kit::{NSWindow, NSWindowCollectionBehavior};
    let Ok(ptr) = w.ns_window() else { return };
    // SAFETY: Tauri hands out the window's NSWindow, and setup runs on the main thread.
    let ns: &NSWindow = unsafe { &*(ptr as *const NSWindow) };
    ns.setCollectionBehavior(NSWindowCollectionBehavior::FullScreenAuxiliary | NSWindowCollectionBehavior::CanJoinAllSpaces);
}

/// First run: 440 wide on the right edge of the main screen, up to 800 high.
#[cfg(target_os = "macos")]
fn park_on_right_edge(w: &WebviewWindow) {
    use tauri::{LogicalPosition, LogicalSize};
    let Ok(Some(m)) = w.primary_monitor() else { return };
    let scale = m.scale_factor();
    let area = m.work_area();
    let (x, y) = (area.position.x as f64 / scale, area.position.y as f64 / scale);
    let (width, height) = (area.size.width as f64 / scale, area.size.height as f64 / scale);
    let h = (height - 40.0).min(800.0);
    let _ = w.set_size(LogicalSize::new(440.0, h));
    let _ = w.set_position(LogicalPosition::new(x + width - 450.0, y + height - 20.0 - h));
}
