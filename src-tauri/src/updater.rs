//! Self-update from GitHub Releases (portable exe).
//!
//! The app asks GitHub for the latest release, downloads WakeOnLAN.exe next to itself as
//! WakeOnLAN.exe.new, verifies it, swaps it with the running exe and restarts.
//! Windows can't overwrite a running exe, but it can rename it, so the old one becomes
//! WakeOnLAN.exe.old and is deleted on the next start.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter};

pub const REPO: &str = "jakub-lgr/wake-on-lan";
const ASSET_NAME: &str = "WakeOnLAN.exe";
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
/// Set to "1" by the release workflow. Local builds are dev builds and never update.
pub const IS_RELEASE: bool = match option_env!("WOL_RELEASE") {
    Some(v) => v.len() == 1 && v.as_bytes()[0] == b'1',
    None => false,
};

#[derive(Clone, Serialize, Deserialize)]
pub struct Release {
    pub version: String,
    pub url: String,
    pub size: u64,
    pub sha256: Option<String>,
}

#[derive(Clone, Serialize)]
pub struct Progress {
    pub done: u64,
    pub total: u64,
}

fn api_url() -> String {
    // WOL_UPDATE_API is only for testing the updater against a local server.
    std::env::var("WOL_UPDATE_API").unwrap_or_else(|_| format!("https://api.github.com/repos/{REPO}/releases/latest"))
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout_read(std::time::Duration::from_secs(30))
        .user_agent(&format!("WakeOnLAN-updater/{VERSION}"))
        .build()
}

fn exe_paths() -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let name = exe.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    Ok((exe.clone(), exe.with_file_name(format!("{name}.new")), exe.with_file_name(format!("{name}.old"))))
}

pub fn parse_version(text: &str) -> Option<Vec<u64>> {
    text.trim().trim_start_matches(['v', 'V']).split('.').map(|p| p.parse().ok()).collect()
}

fn is_newer(new: &str, current: &str) -> bool {
    match (parse_version(new), parse_version(current)) {
        (Some(n), Some(c)) => n > c,
        _ => false,
    }
}

/// Returns Some(release) if a newer version is available.
pub fn check() -> Result<Option<Release>, String> {
    let resp = agent()
        .get(&api_url())
        .set("Accept", "application/vnd.github+json")
        .call()
        .map_err(|e| e.to_string())?;
    let data: serde_json::Value = serde_json::from_reader(resp.into_reader()).map_err(|e| e.to_string())?;
    let version = data["tag_name"].as_str().unwrap_or_default().trim_start_matches(['v', 'V']).to_string();
    if !is_newer(&version, VERSION) {
        return Ok(None);
    }
    let asset = data["assets"]
        .as_array()
        .and_then(|a| a.iter().find(|x| x["name"] == ASSET_NAME))
        .ok_or("no-asset")?;
    let sha256 = asset["digest"].as_str().and_then(|d| d.strip_prefix("sha256:")).map(str::to_lowercase);
    Ok(Some(Release {
        version,
        url: asset["browser_download_url"].as_str().unwrap_or_default().to_string(),
        size: asset["size"].as_u64().unwrap_or(0),
        sha256,
    }))
}

/// Download, verify, swap and start the new version. The caller then exits the app.
pub fn download_and_install(app: &AppHandle, release: &Release, cancel: &AtomicBool) -> Result<(), String> {
    let (exe, new_exe, old_exe) = exe_paths()?;
    let dir = exe.parent().ok_or("no exe folder")?.to_path_buf();
    if !crate::storage::is_writable(&dir) {
        return Err(format!("not-writable:{}", dir.display()));
    }

    let result = (|| -> Result<(), String> {
        let resp = agent().get(&release.url).call().map_err(|e| e.to_string())?;
        let total = resp.header("Content-Length").and_then(|v| v.parse().ok()).unwrap_or(release.size);
        let mut reader = resp.into_reader();
        let mut file = File::create(&new_exe).map_err(|e| e.to_string())?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 64 * 1024];
        let mut done: u64 = 0;
        loop {
            if cancel.load(Ordering::SeqCst) {
                return Err("cancelled".into());
            }
            let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            file.write_all(&buf[..n]).map_err(|e| e.to_string())?;
            hasher.update(&buf[..n]);
            done += n as u64;
            let _ = app.emit("update-progress", Progress { done, total });
        }
        file.flush().map_err(|e| e.to_string())?;
        drop(file);

        let hash = format!("{:x}", hasher.finalize());
        let bad_size = release.size > 0 && done != release.size;
        let bad_hash = release.sha256.as_deref().is_some_and(|h| h != hash);
        if bad_size || bad_hash || done < 1024 * 1024 {
            return Err("bad-file".into());
        }
        Ok(())
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&new_exe);
        return Err(e);
    }

    let _ = fs::remove_file(&old_exe);
    fs::rename(&exe, &old_exe).map_err(|e| e.to_string())?;
    if let Err(e) = fs::rename(&new_exe, &exe) {
        let _ = fs::rename(&old_exe, &exe);
        return Err(e.to_string());
    }
    std::process::Command::new(&exe).current_dir(&dir).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// Remove leftovers of a previous update. `include_new` only at start-up.
pub fn cleanup(include_new: bool) {
    if let Ok((_, new_exe, old_exe)) = exe_paths() {
        let _ = fs::remove_file(old_exe);
        if include_new {
            let _ = fs::remove_file(new_exe);
        }
    }
}
