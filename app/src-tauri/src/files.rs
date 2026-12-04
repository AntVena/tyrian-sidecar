// SPDX-License-Identifier: GPL-3.0-or-later
//! Where settings and caches live, and writing them so only the user can read them.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

#[allow(unused_imports)]
use tauri::{AppHandle, Manager, Runtime};

/// The same folder the earlier shells use on desktop, so settings carry over:
/// Linux `~/.config/tyrian-sidecar` (or `$GW2C_CONFIG_DIR`), macOS
/// `~/Library/Application Support/TyrianSidecar`. Elsewhere, the app's own config folder.
/// A folder under the app's earlier name (GW2 Companion) is moved over the first time.
pub fn support_dir<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    if let Some(d) = std::env::var_os("GW2C_CONFIG_DIR").filter(|d| !d.is_empty()) {
        return PathBuf::from(d);
    }
    #[cfg(target_os = "linux")]
    {
        let base = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|d| !d.is_empty())
            .map(PathBuf::from)
            .or_else(|| app.path().home_dir().ok().map(|h| h.join(".config")));
        if let Some(b) = base {
            return adopt_old(b.join("tyrian-sidecar"), b.join("gw2-companion"));
        }
    }
    #[cfg(target_os = "macos")]
    if let Ok(h) = app.path().home_dir() {
        let base = h.join("Library/Application Support");
        return adopt_old(base.join("TyrianSidecar"), base.join("GW2Companion"));
    }
    app.path().app_config_dir().unwrap_or_else(|_| PathBuf::from("."))
}

#[allow(dead_code)]
fn adopt_old(dir: PathBuf, old: PathBuf) -> PathBuf {
    if !dir.exists() && old.is_dir() {
        let _ = fs::rename(&old, &dir);
    }
    dir
}

pub fn ensure_dir(dir: &Path) {
    let _ = fs::create_dir_all(dir);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
}

pub fn read_text(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok()
}

/// Writes through a temporary file, readable only by the user (mode 600).
pub fn write_private(path: &Path, text: &str) -> std::io::Result<()> {
    let tmp = path.with_extension("json.tmp");
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&tmp)?;
    f.write_all(text.as_bytes())?;
    f.sync_all()?;
    fs::rename(tmp, path)
}

/// Cache names come from the page: letters, digits and dashes only.
pub fn cache_name_ok(name: &str) -> bool {
    !name.is_empty() && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

#[cfg(test)]
mod tests {
    #[test]
    fn cache_names() {
        assert!(super::cache_name_ok("tp-history2"));
        for bad in ["", "../settings", "a/b", "Tp", "x.json"] {
            assert!(!super::cache_name_ok(bad), "{bad}");
        }
    }
}

#[cfg(test)]
mod adopt_tests {
    #[test]
    fn earlier_folder_moves_over_once() {
        let base = std::env::temp_dir().join(format!("tyrian-adopt-{}", std::process::id()));
        let (dir, old) = (base.join("tyrian-sidecar"), base.join("gw2-companion"));
        std::fs::create_dir_all(&old).unwrap();
        std::fs::write(old.join("settings.json"), "{}").unwrap();
        assert_eq!(super::adopt_old(dir.clone(), old.clone()), dir);
        assert!(dir.join("settings.json").exists() && !old.exists());
        // with both there, the current one wins and the old one is left alone
        std::fs::create_dir_all(&old).unwrap();
        super::adopt_old(dir.clone(), old.clone());
        assert!(old.exists());
        std::fs::remove_dir_all(base).unwrap();
    }
}
