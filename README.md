# Wake on LAN

A small, portable Windows app that wakes a computer or server on your network (Wake-on-LAN) and shows whether it's running.

Built with [Tauri](https://tauri.app): the interface is HTML/CSS/JavaScript, and the system parts (network, files, updates) are Rust.

## Download

Get `WakeOnLAN.exe` from the [latest release](https://github.com/jakub-lgr/wake-on-lan/releases/latest) and run it. No installation needed.

A good place for it is `%LOCALAPPDATA%\Programs\WakeOnLAN`. It's the standard folder for apps installed for one user, so it needs no admin rights and the app can update itself there. (In `Program Files` the app still works, but automatic updates can't replace the exe.)

Windows may show a SmartScreen warning because the exe isn't code-signed. Click **More info → Run anyway**.

## Features

- **Devices**: enter a name, an IP address or host name (e.g. `192.168.1.20` or `server1`) and the MAC address, then click **Save**. **Find** next to the MAC field looks the MAC up from the IP (the device must be on); it also runs by itself when you type an IP and leave the MAC empty. **New** clears the form for another device.
- **Advanced**: tick it to see the icon, group, broadcast address, WoL port, check port, RDP port, SecureOn password, SSH user and which connect options the right-click menu shows. Empty fields use the defaults, so most people never need it.
- **Scan network**: finds the devices on your network (IP, MAC and host name) and adds the ones you tick.
- **Wake**: double-click a device, or use **Wake** / the right-click menu. The magic packet goes to several addresses (the broadcast of the device's network, worked out from your network adapter, 255.255.255.255 from every adapter, and the device IP) on ports 9 and 7, so it also works with several network adapters or behind another router. Then the app waits up to 180 s for the device to respond.
- **Groups**: give devices a group (in Advanced) and wake the whole group with one click.
- **Remote Desktop**: opens Windows Remote Desktop Connection for the selected device.
- **Right-click menu**: wake, Remote Desktop, open shared folders (File Explorer), open in browser, SSH (Windows' built-in client), check status, copy IP or MAC, duplicate (fills the form with a copy, without IP and MAC), wake history, notifications, delete.
- **Tray**: closing the window asks whether to quit or keep running in the tray (with "Don't ask again"). In the tray, status checks, notifications and scheduled wakes keep working. Change the choice later in **File → Settings**, which also has **Start with Windows** (starts hidden in the tray; current user only).
- **Scheduled wakes** (**Tools → Scheduled wakes**): wake a device or a group at a set time on chosen days. They only run while the app is running (in the tray is enough) and this PC is on and awake; a wake more than 15 minutes late is skipped.
- **Wake history** (**Tools → Wake history**, or per device in the right-click menu): when each device was woken, how and how long it took to start. The last 500 wakes are kept in `wol_history.json`.
- **Icons**: each device gets an icon, guessed from its name and changeable in Advanced.
- **SecureOn**: for network cards that only wake with a password (6 bytes like a MAC address, or 4).
- **Status**: checked every 10 s by ping and, because Windows Firewall blocks ping by default, also by TCP ports 3389, 445, 22 and 80 (plus your check port). The **Last seen** column shows when each device was last running.
- **Notifications**: right-click a device → **Notify me when it starts** for a Windows notification. You also get one when a device you woke starts while the app is in the background. (The first notification registers the app's name for the current user under `HKCU\Software\Classes\AppUserModelId`, which Windows needs for apps without an installer.)
- **Search and sort**: type in the search box (Ctrl+F) and click a column header to sort.
- **Import / export**: in the **File** menu, as JSON (everything) or CSV (opens in Excel). Importing updates devices with the same MAC and adds the rest.
- **Automatic updates**: the app checks GitHub for a new version at start-up and every 6 hours. If there is one, it asks, downloads it with a progress bar, verifies it and restarts. Nothing is saved to your Downloads folder.
- **Languages**: English and Czech, in the **Language** menu.
- **Light and dark mode**: follows your Windows setting.

### Menu

| Menu | Item | What it does |
|---|---|---|
| File | Import devices… / Export devices… | Load or save the device list as JSON or CSV. |
| File | Settings… | What the close button does, and Start with Windows. |
| File | Data folder… | Save devices and settings in a different folder, e.g. for testing. The window shows the active folder while it's not the default one. |
| File | Use default folder | Switch back to the default folder. |
| File | Open data folder | Open the active data folder in File Explorer. |
| Tools | Scan network… | Find the devices on your network and add them. |
| Tools | Scheduled wakes… | Wake devices or groups at set times. |
| Tools | Wake history… | The last 500 wakes. |
| Tools | Diagnostics… | Sends the magic packet in every variant (all local addresses, targets and ports) and shows a live log of when the device responds. Useful when waking doesn't work. |
| Tools | Create desktop shortcut | Adds a Wake-on-LAN shortcut to the desktop. |
| Language | English / Čeština | Switch the UI language. |
| Help | Check for updates | Check for a new version right now. |
| Help | GitHub page / About | Project page, version and license. |

### Where data is saved

- **Next to the exe** (portable mode) if the folder is writable, for example on the desktop or a USB stick.
- **`%APPDATA%\WakeOnLAN`** if the exe's folder can't be written to, for example in `Program Files`.
- **Any folder you choose** with **File → Data folder…**.

Files there: `wol_devices.json` (devices), `wol_settings.json` (language, settings, scheduled wakes and the chosen data folder), `wol_history.json` (wake history) and a `webview` folder with the browser engine's own files (Windows' WebView2 needs one).

The target device must have Wake-on-LAN enabled in its BIOS/UEFI and in its network adapter settings.

## Development

Requires Windows with [Rust](https://rustup.rs) and the Visual Studio C++ Build Tools:

```powershell
winget install Rustlang.Rustup
winget install Microsoft.VisualStudio.2022.BuildTools --override "--quiet --wait --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
```

Build:

```powershell
.\build.ps1
```

This runs the tests and then builds `testing\WakeOnLAN.exe`. If a test fails, nothing is built. The release workflow uses the same script, so a version with failing tests is never published. The `testing` folder is your local test copy of the app: it runs in portable mode, so it keeps its devices and settings in that same folder, separate from your normal installation. Local builds show "(dev build)" in the window title and never update themselves.

The tests are the Rust unit tests in `src-tauri/src/*.rs` (`cargo test`) and the UI tests in `tests/` (`node --test "tests/*.test.js"`, needs [Node.js](https://nodejs.org); skipped with a warning if it isn't installed). `.\build.ps1 -SkipTests` builds without them.

During development you can also run `cargo run --manifest-path src-tauri\Cargo.toml`, which opens a debug build with a console window for error messages.

### Project structure

| Path | Description |
|---|---|
| `src/index.html` | page layout |
| `src/styles.css` | design (light and dark) |
| `src/app.js` | UI logic: menu, devices, waking, dialogs, schedules, history, diagnostics, updates |
| `src/util.js` | helpers without UI (validation, CSV, schedules), shared with the tests |
| `src/i18n.js` | translations |
| `src/icons.js` | line icons (Lucide, ISC license), embedded so the app works offline |
| `src-tauri/src/main.rs` | app start-up and the commands the UI calls |
| `src-tauri/src/network.rs` | magic packets, status checks, MAC lookup and network scan |
| `src-tauri/src/notify.rs` | Windows notifications |
| `src-tauri/src/autostart.rs` | Start with Windows |
| `src-tauri/src/storage.rs` | where devices and settings are saved |
| `src-tauri/src/diag.rs` | diagnostics |
| `src-tauri/src/updater.rs` | self-update from GitHub Releases |
| `src-tauri/tauri.conf.json`, `Cargo.toml` | app and build settings (version is set by the release workflow) |
| `src-tauri/icons/` | app icon: `app-icon.png` is the source image, `icon.ico` goes into the exe |
| `tests/` | UI tests |
| `build.ps1` | runs the tests and builds the exe |
| `.github/workflows/release.yml` | builds and publishes a release |

### Adding a language

Add the language to `LANGUAGES` in `src/i18n.js` and a translated copy of the English strings to `STRINGS`. Missing strings fall back to English.

### Releasing a new version

1. Build and test locally with `.\build.ps1`.
2. Commit and push.
3. Publish the release, either:
   - on GitHub: **Actions → Release → Run workflow** and enter a version like `0.1.0`, or
   - from git: `git tag v0.1.0` and `git push origin v0.1.0`.

GitHub builds the exe, stamps the version into it and publishes it as a release. Running copies of the app then offer the update.

## Future ideas

- **Wake over the internet**: send the magic packet to a public address or DDNS name, through a port forward on the router.
- **Manufacturer in scan results**: download a compact manufacturer list from our own server and show the maker of each device (Synology, Epson…).
- **Remember the window size and position.**

## License

[MIT](LICENSE)
