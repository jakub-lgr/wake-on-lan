//! Where devices and settings are saved.
//!
//! Default folder ("smart storage"):
//!   - next to the exe (portable mode) if data already exists there or the folder is writable,
//!   - otherwise %APPDATA%\WakeOnLAN (e.g. when the exe is in Program Files).
//!
//! The user can pick a different data folder in the menu. That choice is remembered
//! in the default folder's settings file as "data_dir".

use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};

pub const DEVICES_NAME: &str = "wol_devices.json";
pub const SETTINGS_NAME: &str = "wol_settings.json";
pub const HISTORY_NAME: &str = "wol_history.json";
/// Folder for the browser engine's own files (WebView2 needs one).
pub const WEBVIEW_NAME: &str = "webview";

pub fn app_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."))
}

fn appdata_dir() -> PathBuf {
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("WakeOnLAN")
}

pub fn is_writable(folder: &Path) -> bool {
    if fs::create_dir_all(folder).is_err() {
        return false;
    }
    let probe = folder.join(".wol_write_test");
    let ok = fs::write(&probe, b"x").is_ok();
    let _ = fs::remove_file(&probe);
    ok
}

fn default_data_dir() -> PathBuf {
    let dir = app_dir();
    if dir.join(DEVICES_NAME).exists() || dir.join(SETTINGS_NAME).exists() || is_writable(&dir) {
        dir
    } else {
        appdata_dir()
    }
}

fn read_json(path: &Path) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

/// Writes atomically (temp file + rename) so a crash never leaves half a file.
fn write_json(path: &Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

pub struct Storage {
    pub default_dir: PathBuf,
    pub custom_dir: Option<PathBuf>,
}

impl Storage {
    pub fn new() -> Self {
        let default_dir = default_data_dir();
        let custom_dir = read_json(&default_dir.join(SETTINGS_NAME))
            .and_then(|v| v.get("data_dir").and_then(Value::as_str).map(PathBuf::from))
            .filter(|p| p.is_dir());
        Storage { default_dir, custom_dir }
    }

    pub fn dir(&self) -> PathBuf {
        self.custom_dir.clone().unwrap_or_else(|| self.default_dir.clone())
    }

    pub fn load_devices(&self) -> Value {
        match read_json(&self.dir().join(DEVICES_NAME)) {
            Some(v @ Value::Array(_)) => v,
            _ => json!([]),
        }
    }

    pub fn save_devices(&self, devices: &Value) -> Result<(), String> {
        write_json(&self.dir().join(DEVICES_NAME), devices)
    }

    pub fn load_history(&self) -> Value {
        match read_json(&self.dir().join(HISTORY_NAME)) {
            Some(v @ Value::Array(_)) => v,
            _ => json!([]),
        }
    }

    pub fn save_history(&self, history: &Value) -> Result<(), String> {
        write_json(&self.dir().join(HISTORY_NAME), history)
    }

    pub fn load_settings(&self) -> Value {
        match read_json(&self.dir().join(SETTINGS_NAME)) {
            Some(Value::Object(mut map)) => {
                map.remove("data_dir");
                Value::Object(map)
            }
            _ => json!({}),
        }
    }

    pub fn save_settings(&self, settings: &Value) -> Result<(), String> {
        let mut map = settings.as_object().cloned().unwrap_or_default();
        map.remove("data_dir");
        // In default mode the pointer to a custom folder must survive (it is absent anyway).
        write_json(&self.dir().join(SETTINGS_NAME), &Value::Object(map))
    }

    /// Switch to a custom folder, or back to the default one with None.
    pub fn set_data_dir(&mut self, folder: Option<PathBuf>) -> Result<(), String> {
        let folder = folder.filter(|f| !same_path(f, &self.default_dir));
        if let Some(f) = &folder {
            if !is_writable(f) {
                return Err(format!("{} is not writable", f.display()));
            }
        }
        let path = self.default_dir.join(SETTINGS_NAME);
        let mut base: Map<String, Value> = read_json(&path)
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        match &folder {
            Some(f) => {
                base.insert("data_dir".into(), Value::String(f.display().to_string()));
            }
            None => {
                base.remove("data_dir");
            }
        }
        write_json(&path, &Value::Object(base))?;
        self.custom_dir = folder;
        Ok(())
    }
}

pub fn has_devices(folder: &Path) -> bool {
    folder.join(DEVICES_NAME).exists()
}

fn same_path(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}
