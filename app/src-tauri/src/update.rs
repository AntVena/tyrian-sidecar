// SPDX-License-Identifier: GPL-3.0-or-later
//! Updates from this repository's GitHub releases, as the earlier shells did them.
//!
//! The page asks `checkUpdate` (about every 12 hours) and, for a newer version, `installUpdate`,
//! then `restart`. Installing downloads this platform's file from the latest release, checks it
//! against the release's `SHA256SUMS`, and puts it in place:
//!
//! - macOS (`Tyrian-Sidecar-macOS.zip`): the new app bundle replaces this one, if its folder is
//!   writable (e.g. /Applications for an admin user)
//! - Linux (`tyrian-sidecar-linux.tar.gz`): the new archive's `linux/install.sh` runs, if this
//!   copy is the one install.sh put in `~/.local/share/tyrian-sidecar`
//!
//! Phones and other copies only say that a new version is out, with a link to it.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::AppHandle;

use crate::{err, Shared, REPO};

const MAX_DOWNLOAD: usize = 200_000_000;

/// This platform's file in a release.
pub fn asset() -> &'static str {
    match std::env::consts::OS {
        "android" => "tyrian-sidecar-android.apk",
        "macos" => "Tyrian-Sidecar-macOS.zip",
        _ => "tyrian-sidecar-linux.tar.gz",
    }
}

/// This copy can install updates itself.
pub fn updatable() -> bool {
    let v = crate::version();
    if v.is_empty() || v == "dev" || cfg!(debug_assertions) {
        return false;
    }
    match install_target() {
        Some(dir) => writable(dir.parent().unwrap_or(&dir)),
        None => false,
    }
}

/// What an update replaces: the .app bundle (macOS) or the install folder (Linux).
fn install_target() -> Option<PathBuf> {
    let exe = running_exe()?;
    if cfg!(target_os = "macos") {
        // …/Tyrian Sidecar.app/Contents/MacOS/TyrianSidecar
        let bundle = exe.parent()?.parent()?.parent()?.to_path_buf();
        bundle.extension().is_some_and(|e| e == "app").then_some(bundle)
    } else if cfg!(target_os = "linux") {
        let data = std::env::var_os("XDG_DATA_HOME")
            .filter(|d| !d.is_empty())
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))?;
        let dir = data.join("tyrian-sidecar");
        let dir = dir.canonicalize().ok()?;
        exe.starts_with(&dir).then_some(dir)
    } else {
        None
    }
}

/// The running program. On Linux an update replaces it while it runs, and the kernel then
/// reports the old file as "… (deleted)": the path is still where the new one is.
fn running_exe() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let s = exe.to_string_lossy();
    let exe = match s.strip_suffix(" (deleted)") {
        Some(p) => PathBuf::from(p),
        None => exe,
    };
    exe.canonicalize().ok().or(Some(exe))
}

fn writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".tyrian-sidecar-write-test-{}", std::process::id()));
    let ok = std::fs::write(&probe, b"").is_ok();
    let _ = std::fs::remove_file(&probe);
    ok
}

struct Release {
    version: String,
    url: String,
    notes: String,
    asset: Option<String>,
    sums: Option<String>,
}

async fn latest(sh: &Shared) -> Result<Release, String> {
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
    let find = |name: &str| {
        rel["assets"].as_array().and_then(|a| {
            a.iter()
                .find(|x| x["name"] == name)
                .and_then(|x| x["browser_download_url"].as_str().map(String::from))
        })
    };
    Ok(Release {
        version: rel["tag_name"].as_str().unwrap_or("").trim_start_matches('v').to_string(),
        url: rel["html_url"].as_str().unwrap_or("").to_string(),
        notes: rel["body"].as_str().unwrap_or("").chars().take(4000).collect(),
        asset: find(asset()),
        sums: find("SHA256SUMS"),
    })
}

/// `checkUpdate`: {version, url, notes, asset}
pub async fn check(sh: &Shared) -> Result<String, String> {
    let rel = latest(sh).await?;
    Ok(json!({ "version": rel.version, "url": rel.url, "notes": rel.notes, "asset": rel.asset.is_some() }).to_string())
}

/// `installUpdate`: download, verify and install the latest release; {version}.
pub async fn install(sh: &Shared, want: Option<&str>) -> Result<String, String> {
    if !updatable() {
        return Err("This copy can't update itself (its folder isn't writable, or it wasn't installed from a release).".into());
    }
    let target = install_target().ok_or("can't tell where this copy is installed")?;
    let rel = latest(sh).await?;
    if let Some(w) = want.filter(|w| !w.is_empty()) {
        if rel.version != w {
            return Err(format!("the latest release is {}, not {w}", rel.version));
        }
    }
    let (Some(asset_url), Some(sums_url)) = (rel.asset.as_deref(), rel.sums.as_deref()) else {
        return Err("the release has no download for this system".into());
    };
    let sums = String::from_utf8(download(sh, sums_url, 100_000).await?).map_err(err)?;
    let data = download(sh, asset_url, MAX_DOWNLOAD).await?;
    verify(&data, &sums, asset())?;
    let tmp = target.parent().unwrap_or(&target).join(format!(".tyrian-sidecar-update-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(err)?;
    let result = tauri::async_runtime::spawn_blocking({
        let (tmp, target) = (tmp.clone(), target.clone());
        move || put_in_place(&data, &tmp, &target)
    })
    .await
    .map_err(err)
    .and_then(|r| r);
    let _ = std::fs::remove_dir_all(&tmp);
    result.map(|_| json!({ "version": rel.version }).to_string())
}

/// Only this repository's release downloads, and no more than `limit` bytes.
async fn download(sh: &Shared, url: &str, limit: usize) -> Result<Vec<u8>, String> {
    if !url.starts_with(&format!("https://github.com/{REPO}/releases/download/")) {
        return Err("unexpected download URL".into());
    }
    let r = sh.http.get(url).send().await.map_err(err)?.error_for_status().map_err(err)?;
    if r.content_length().is_some_and(|n| n as usize > limit) {
        return Err("download too large".into());
    }
    let bytes = r.bytes().await.map_err(err)?;
    if bytes.len() > limit {
        return Err("download too large".into());
    }
    Ok(bytes.to_vec())
}

/// `data` must match its line in SHA256SUMS (`<hex>  <file name>`).
fn verify(data: &[u8], sums: &str, name: &str) -> Result<(), String> {
    let expect = sums
        .lines()
        .filter_map(|l| {
            let mut parts = l.split_whitespace();
            Some((parts.next()?, parts.last()?))
        })
        .find(|(_, file)| file.trim_start_matches('*') == name)
        .map(|(hex, _)| hex.to_ascii_lowercase())
        .ok_or("the release's checksums don't list this download")?;
    let got: String = Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect();
    if got == expect {
        Ok(())
    } else {
        Err("the download doesn't match its checksum".into())
    }
}

#[cfg(target_os = "macos")]
fn put_in_place(data: &[u8], tmp: &Path, bundle: &Path) -> Result<(), String> {
    let zip = tmp.join(asset());
    std::fs::write(&zip, data).map_err(err)?;
    let out = tmp.join("x");
    let st = std::process::Command::new("/usr/bin/ditto").arg("-x").arg("-k").arg(&zip).arg(&out).status().map_err(err)?;
    let new_app = out.join("Tyrian Sidecar.app");
    if !st.success() || !new_app.join("Contents/MacOS/TyrianSidecar").is_file() {
        return Err("couldn't unpack the update".into());
    }
    // swap the bundles, putting the old one back if the new one can't go in
    let old = tmp.join("old.app");
    std::fs::rename(bundle, &old).map_err(err)?;
    if let Err(e) = std::fs::rename(&new_app, bundle) {
        let _ = std::fs::rename(&old, bundle);
        return Err(e.to_string());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn put_in_place(data: &[u8], tmp: &Path, _dir: &Path) -> Result<(), String> {
    let out = tmp.join("x");
    unpack_tar_gz(data, &out)?;
    let script = out.join("tyrian-sidecar/linux/install.sh");
    if !script.is_file() {
        return Err("the archive has no install script".into());
    }
    let o = std::process::Command::new("sh").arg(&script).output().map_err(err)?;
    if !o.status.success() {
        let text = format!("{}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr));
        let tail: String = text.trim().chars().rev().take(400).collect::<Vec<_>>().into_iter().rev().collect();
        return Err(if tail.is_empty() { "install failed".into() } else { tail });
    }
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn put_in_place(_: &[u8], _: &Path, _: &Path) -> Result<(), String> {
    Err("updates aren't installed on this system".into())
}

/// Unpacks a .tar.gz, refusing absolute paths, `..`, links and device files.
#[cfg(any(target_os = "linux", test))]
fn unpack_tar_gz(data: &[u8], out: &Path) -> Result<(), String> {
    use std::path::Component;
    let mut ar = tar::Archive::new(flate2::read::GzDecoder::new(data));
    std::fs::create_dir_all(out).map_err(err)?;
    for entry in ar.entries().map_err(err)? {
        let mut e = entry.map_err(err)?;
        let path = e.path().map_err(err)?.into_owned();
        let kind = e.header().entry_type();
        let safe = path.components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir));
        if !safe || !(kind.is_file() || kind.is_dir()) {
            return Err(format!("unexpected file in the archive: {}", path.display()));
        }
        e.unpack_in(out).map_err(err)?;
    }
    Ok(())
}

/// Starts the app again, then quits this one. After an update that's the new version.
pub fn restart(app: &AppHandle) {
    let args: Vec<String> = std::env::args().skip(1).filter(|a| a != "--selftest").collect();
    #[cfg(target_os = "macos")]
    if let Some(bundle) = install_target() {
        let _ = std::process::Command::new("/bin/sh")
            .args(["-c", "sleep 1; /usr/bin/open \"$0\""])
            .arg(bundle)
            .spawn();
        app.exit(0);
        return;
    }
    #[cfg(target_os = "linux")]
    if let Some(exe) = running_exe() {
        if std::process::Command::new(exe).args(&args).spawn().is_ok() {
            app.exit(0);
            return;
        }
    }
    let _ = args;
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checksums() {
        let data = b"hello";
        let hex = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
        let sums = format!("0000  Tyrian-Sidecar-macOS.zip\n{hex}  tyrian-sidecar-linux.tar.gz\n");
        assert!(verify(data, &sums, "tyrian-sidecar-linux.tar.gz").is_ok());
        assert!(verify(b"other", &sums, "tyrian-sidecar-linux.tar.gz").is_err());
        assert!(verify(data, &sums, "missing.apk").is_err());
        assert!(verify(data, &format!("{}  *x", hex.to_uppercase()), "x").is_ok(), "binary mode, upper case");
    }

    fn tar_gz(entries: &[(&str, tar::EntryType)]) -> Vec<u8> {
        let mut b = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
        for (name, kind) in entries {
            let mut h = tar::Header::new_gnu();
            h.set_entry_type(*kind);
            h.set_size(if kind.is_file() { 2 } else { 0 });
            h.set_mode(0o755);
            if kind.is_symlink() {
                h.set_link_name("/etc/passwd").unwrap();
            }
            // set the raw name so unsafe paths get through the builder
            let raw = &mut h.as_old_mut().name;
            raw[..name.len()].copy_from_slice(name.as_bytes());
            h.set_cksum();
            b.append(&h, if kind.is_file() { &b"hi"[..] } else { &b""[..] }).unwrap();
        }
        b.into_inner().unwrap().finish().unwrap()
    }

    #[test]
    fn archives_unpack_inside_only() {
        use tar::EntryType::{Directory, Regular, Symlink};
        let out = std::env::temp_dir().join(format!("tyrian-unpack-{}", std::process::id()));
        let good = tar_gz(&[("tyrian-sidecar/", Directory), ("tyrian-sidecar/linux/install.sh", Regular)]);
        unpack_tar_gz(&good, &out).unwrap();
        assert!(out.join("tyrian-sidecar/linux/install.sh").is_file());
        for bad in [
            tar_gz(&[("../escape", Regular)]),
            tar_gz(&[("/abs", Regular)]),
            tar_gz(&[("tyrian-sidecar/link", Symlink)]),
        ] {
            assert!(unpack_tar_gz(&bad, &out).is_err());
        }
        std::fs::remove_dir_all(out).unwrap();
    }
}
