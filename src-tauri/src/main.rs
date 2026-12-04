// Release builds have no console window.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod autostart;
mod diag;
mod network;
mod notify;
mod storage;
mod updater;

use network::Device;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use storage::Storage;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::DialogExt;

struct AppState {
    storage: Mutex<Storage>,
    diag_stop: Arc<AtomicBool>,
    update_cancel: Arc<AtomicBool>,
    /// Set once the UI has started. Until then the close button closes the app,
    /// so a broken UI can never leave a window that can't be closed.
    ui_ready: AtomicBool,
}

/// Everything the UI needs at start-up and after switching the data folder.
#[derive(Serialize)]
struct Snapshot {
    version: String,
    release: bool,
    repo_url: String,
    data_dir: String,
    is_custom: bool,
    devices: Value,
    settings: Value,
    history: Value,
}

fn snapshot(storage: &Storage) -> Snapshot {
    Snapshot {
        version: updater::VERSION.to_string(),
        release: updater::IS_RELEASE,
        repo_url: format!("https://github.com/{}", updater::REPO),
        data_dir: storage.dir().display().to_string(),
        is_custom: storage.custom_dir.is_some(),
        devices: storage.load_devices(),
        settings: storage.load_settings(),
        history: storage.load_history(),
    }
}

/// Runs blocking work (network, files, dialogs) off the UI thread.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

// ---------- data ----------

#[tauri::command]
fn get_state(state: State<AppState>) -> Snapshot {
    snapshot(&state.storage.lock().unwrap())
}

#[tauri::command]
fn save_devices(state: State<AppState>, devices: Value) -> Result<(), String> {
    state.storage.lock().unwrap().save_devices(&devices)
}

#[tauri::command]
fn save_history(state: State<AppState>, history: Value) -> Result<(), String> {
    state.storage.lock().unwrap().save_history(&history)
}

#[tauri::command]
fn save_settings(state: State<AppState>, settings: Value) -> Result<(), String> {
    state.storage.lock().unwrap().save_settings(&settings)
}

#[tauri::command]
async fn pick_folder(app: AppHandle) -> Result<Option<String>, String> {
    blocking(move || {
        app.dialog()
            .file()
            .blocking_pick_folder()
            .and_then(|p| p.into_path().ok())
            .map(|p| p.display().to_string())
    })
    .await
}

#[tauri::command]
fn folder_has_devices(path: String) -> bool {
    storage::has_devices(&PathBuf::from(path))
}

/// path = None switches back to the default folder. If `devices` is given, they are
/// copied into the new folder.
#[tauri::command]
fn set_data_dir(state: State<AppState>, path: Option<String>, devices: Option<Value>) -> Result<Snapshot, String> {
    let mut storage = state.storage.lock().unwrap();
    storage.set_data_dir(path.map(PathBuf::from))?;
    if let Some(devices) = devices {
        storage.save_devices(&devices)?;
    }
    Ok(snapshot(&storage))
}

#[tauri::command]
fn open_data_folder(state: State<AppState>) -> Result<(), String> {
    let dir = state.storage.lock().unwrap().dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::process::Command::new("explorer").arg(dir).spawn().map(|_| ()).map_err(|e| e.to_string())
}

// ---------- network ----------

#[tauri::command]
async fn wake(device: Device) -> Result<usize, String> {
    blocking(move || network::wake(&device)).await?
}

/// Returns { id: online } for every device with an IP or host name.
#[tauri::command]
async fn check_status(devices: Vec<Device>) -> Result<HashMap<String, bool>, String> {
    blocking(move || {
        let handles: Vec<_> = devices
            .into_iter()
            .filter(|d| !d.ip.trim().is_empty())
            .map(|d| std::thread::spawn(move || (if d.id.is_empty() { d.mac.clone() } else { d.id.clone() }, network::is_online(&d))))
            .collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    })
    .await
}

#[tauri::command]
async fn lookup_mac(host: String) -> Result<Option<String>, String> {
    blocking(move || network::lookup_mac(&host)).await?
}

#[tauri::command]
async fn scan_network() -> Result<Vec<network::Found>, String> {
    blocking(network::scan).await
}

/// Opens Windows Remote Desktop Connection (mstsc) for the device.
#[tauri::command]
fn open_rdp(host: String, port: Option<u16>) -> Result<(), String> {
    let host = checked_host(&host)?;
    let target = match port {
        Some(p) if p != 3389 => format!("{host}:{p}"),
        _ => host.to_string(),
    };
    std::process::Command::new("mstsc").arg(format!("/v:{target}")).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// Opens the device's shared folders in File Explorer.
#[tauri::command]
fn open_share(host: String) -> Result<(), String> {
    let host = checked_host(&host)?;
    std::process::Command::new("explorer").arg(format!("\\\\{host}")).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// Opens the device's web page (http://host) in the default browser.
#[tauri::command]
fn open_web(host: String) -> Result<(), String> {
    let host = checked_host(&host)?;
    std::process::Command::new("explorer").arg(format!("http://{host}/")).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// Opens an SSH session (Windows' built-in ssh) in a new terminal window.
#[tauri::command]
fn open_ssh(host: String, user: Option<String>) -> Result<(), String> {
    let host = checked_host(&host)?;
    let target = match user.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
        Some(u) if u.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) && !u.starts_with('-') => format!("{u}@{host}"),
        Some(u) => return Err(format!("invalid user name: {u}")),
        None => host.to_string(),
    };
    let mut cmd = std::process::Command::new("ssh");
    cmd.arg(target);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0000_0010); // CREATE_NEW_CONSOLE
    }
    cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
}

fn checked_host(host: &str) -> Result<&str, String> {
    let host = host.trim();
    if network::is_valid_host(host) {
        Ok(host)
    } else {
        Err(format!("invalid address: {host}"))
    }
}

#[tauri::command]
async fn notify(title: String, body: String) -> Result<(), String> {
    blocking(move || notify::show(&title, &body)).await?
}

#[tauri::command]
fn local_ips() -> Vec<String> {
    network::local_ipv4_addresses()
}

#[tauri::command]
async fn diag_start(app: AppHandle, state: State<'_, AppState>, mac: String, ip: String, source: Option<String>) -> Result<(), String> {
    // Off the UI thread: looking up a host name can take a while.
    let stop = state.diag_stop.clone();
    blocking(move || diag::run(app, stop, mac, ip, source)).await?
}

#[tauri::command]
fn diag_stop(state: State<AppState>) {
    state.diag_stop.store(true, Ordering::SeqCst);
}

// ---------- system ----------

#[tauri::command]
async fn create_shortcut() -> Result<(), String> {
    blocking(|| {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let dir = exe.parent().map(|p| p.to_path_buf()).unwrap_or_default();
        // Paths go in through environment variables, never into the script text.
        let script = "$d = [Environment]::GetFolderPath('Desktop'); \
            $s = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $d 'Wake-on-LAN.lnk')); \
            $s.TargetPath = $env:WOL_TARGET; $s.WorkingDirectory = $env:WOL_WORKDIR; $s.Save()";
        let mut cmd = std::process::Command::new("powershell");
        cmd.args(["-NoProfile", "-NonInteractive", "-Command", script])
            .env("WOL_TARGET", &exe)
            .env("WOL_WORKDIR", &dir);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let out = cmd.output().map_err(|e| e.to_string())?;
        if out.status.success() {
            Ok(())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
        }
    })
    .await?
}

/// Asks where to save, then writes the text. Returns the path, or None if cancelled.
#[tauri::command]
async fn save_text_file(app: AppHandle, name: String, text: String) -> Result<Option<String>, String> {
    blocking(move || {
        let ext = if name.ends_with(".csv") { "csv" } else { "json" };
        let Some(path) = app
            .dialog()
            .file()
            .set_file_name(&name)
            .add_filter(ext.to_uppercase(), &[ext])
            .blocking_save_file()
            .and_then(|p| p.into_path().ok())
        else {
            return Ok(None);
        };
        std::fs::write(&path, text).map_err(|e| e.to_string())?;
        Ok(Some(path.display().to_string()))
    })
    .await?
}

/// Asks for a JSON or CSV file and returns its text, or None if cancelled.
#[tauri::command]
async fn open_text_file(app: AppHandle) -> Result<Option<String>, String> {
    blocking(move || {
        let Some(path) = app
            .dialog()
            .file()
            .add_filter("JSON, CSV", &["json", "csv"])
            .blocking_pick_file()
            .and_then(|p| p.into_path().ok())
        else {
            return Ok(None);
        };
        std::fs::read_to_string(&path).map(Some).map_err(|e| e.to_string())
    })
    .await?
}

#[tauri::command]
fn open_github() -> Result<(), String> {
    let url = format!("https://github.com/{}", updater::REPO);
    std::process::Command::new("explorer").arg(url).spawn().map(|_| ()).map_err(|e| e.to_string())
}

// ---------- window and tray ----------

#[tauri::command]
fn ui_ready(state: State<AppState>) {
    state.ui_ready.store(true, Ordering::SeqCst);
}

#[tauri::command]
fn hide_window(app: AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.hide();
    }
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
fn set_tray_text(app: AppHandle, show: String, quit: String) -> Result<(), String> {
    let menu = tray_menu(&app, &show, &quit).map_err(|e| e.to_string())?;
    if let Some(tray) = app.tray_by_id("main") {
        tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn get_autostart() -> bool {
    autostart::is_enabled()
}

#[tauri::command]
fn set_autostart(enabled: bool) -> Result<(), String> {
    autostart::set(enabled)
}

fn tray_menu(app: &AppHandle, show: &str, quit: &str) -> tauri::Result<Menu<tauri::Wry>> {
    let show = MenuItem::with_id(app, "show", show, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", quit, true, None::<&str>)?;
    Menu::with_items(app, &[&show, &quit])
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

// ---------- updates ----------

#[tauri::command]
async fn check_update() -> Result<Option<updater::Release>, String> {
    if !updater::IS_RELEASE {
        return Err("dev".into());
    }
    blocking(updater::check).await?
}

#[tauri::command]
async fn install_update(app: AppHandle, state: State<'_, AppState>, release: updater::Release) -> Result<(), String> {
    let cancel = state.update_cancel.clone();
    cancel.store(false, Ordering::SeqCst);
    let handle = app.clone();
    blocking(move || updater::download_and_install(&handle, &release, &cancel)).await??;
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn cancel_update(state: State<AppState>) {
    state.update_cancel.store(true, Ordering::SeqCst);
}

fn main() {
    let storage = Storage::new();
    let webview_dir = storage.default_dir.join(storage::WEBVIEW_NAME);

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState {
            storage: Mutex::new(storage),
            diag_stop: Arc::new(AtomicBool::new(false)),
            update_cancel: Arc::new(AtomicBool::new(false)),
            ui_ready: AtomicBool::new(false),
        })
        .on_window_event(|window, event| {
            // The UI decides: quit, hide in the tray, or ask (see app.js).
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.state::<AppState>().ui_ready.load(Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.emit("close-requested", ());
                }
            }
        })
        .setup(move |app| {
            updater::cleanup(true);
            std::thread::spawn(|| {
                // The previous version may still be closing right after an update.
                std::thread::sleep(std::time::Duration::from_secs(5));
                updater::cleanup(false);
            });
            let title = if updater::IS_RELEASE {
                format!("Wake-on-LAN v{}", updater::VERSION)
            } else {
                "Wake-on-LAN (dev build)".to_string()
            };
            let handle = app.handle().clone();
            TrayIconBuilder::with_id("main")
                .icon(app.default_window_icon().cloned().ok_or("no icon")?)
                .tooltip("Wake-on-LAN")
                .menu(&tray_menu(&handle, "Show", "Quit")?)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;

            // Started by "Start with Windows": stay in the tray.
            let hidden = std::env::args().any(|a| a == autostart::TRAY_ARG);
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .visible(!hidden)
                // Keep timers (status checks, scheduled wakes) running while hidden in the tray.
                // The first part repeats Tauri's own default arguments, which this replaces.
                .additional_browser_args(
                    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
                     --disable-background-timer-throttling --disable-renderer-backgrounding \
                     --disable-backgrounding-occluded-windows",
                )
                .title(title)
                .inner_size(940.0, 680.0)
                .min_inner_size(720.0, 480.0)
                // Keep the browser engine's files next to the app's data, not in %LOCALAPPDATA%.
                .data_directory(webview_dir.clone())
                .incognito(true)
                .build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_state,
            save_devices,
            save_settings,
            save_history,
            pick_folder,
            folder_has_devices,
            set_data_dir,
            open_data_folder,
            wake,
            check_status,
            local_ips,
            lookup_mac,
            scan_network,
            open_rdp,
            open_share,
            open_web,
            open_ssh,
            ui_ready,
            hide_window,
            quit_app,
            set_tray_text,
            get_autostart,
            set_autostart,
            notify,
            save_text_file,
            open_text_file,
            diag_start,
            diag_stop,
            create_shortcut,
            open_github,
            check_update,
            install_update,
            cancel_update,
        ])
        .run(tauri::generate_context!())
        .expect("error while running the app");
}
