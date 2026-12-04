//! Windows notifications ("toasts").
//!
//! Windows only shows toasts from an app it knows. An app without an installer isn't
//! registered anywhere, so the first notification registers the app's name under
//! HKCU\Software\Classes\AppUserModelId (current user only, no admin rights needed).

#[cfg(windows)]
pub fn show(title: &str, body: &str) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    use std::sync::Once;
    use windows::core::HSTRING;
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};

    const APP_ID: &str = "com.jakublgr.wakeonlan";
    static REGISTER: Once = Once::new();
    REGISTER.call_once(|| {
        let key = format!(r"HKCU\Software\Classes\AppUserModelId\{APP_ID}");
        let _ = std::process::Command::new("reg")
            .args(["add", &key, "/v", "DisplayName", "/t", "REG_SZ", "/d", "Wake-on-LAN", "/f"])
            .creation_flags(0x0800_0000)
            .status();
    });

    let xml = format!(
        "<toast><visual><binding template=\"ToastGeneric\"><text>{}</text><text>{}</text></binding></visual></toast>",
        escape(title),
        escape(body)
    );
    let doc = XmlDocument::new().map_err(|e| e.to_string())?;
    doc.LoadXml(&HSTRING::from(xml)).map_err(|e| e.to_string())?;
    let toast = ToastNotification::CreateToastNotification(&doc).map_err(|e| e.to_string())?;
    ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_ID))
        .and_then(|n| n.Show(&toast))
        .map_err(|e| e.to_string())
}

#[cfg(not(windows))]
pub fn show(_title: &str, _body: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(windows)]
fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}
