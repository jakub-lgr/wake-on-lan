//! "Start with Windows": a value under HKCU\...\Run (current user only, no admin rights).
//! The app is started with --tray, so it starts hidden in the tray.

pub const TRAY_ARG: &str = "--tray";

#[cfg(windows)]
mod imp {
    use windows::core::{w, HSTRING, PCWSTR};
    use windows::Win32::System::Registry::{
        RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_SZ,
    };

    const RUN_KEY: PCWSTR = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
    const VALUE: PCWSTR = w!("WakeOnLAN");

    fn command_line() -> Result<String, String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        Ok(format!("\"{}\" {}", exe.display(), super::TRAY_ARG))
    }

    fn read() -> Option<String> {
        let mut buf = vec![0u16; 2048];
        let mut len = (buf.len() * 2) as u32;
        let status = unsafe {
            RegGetValueW(HKEY_CURRENT_USER, RUN_KEY, VALUE, RRF_RT_REG_SZ, None, Some(buf.as_mut_ptr().cast()), Some(&mut len))
        };
        if status.is_err() {
            return None;
        }
        let chars = (len as usize / 2).saturating_sub(1);
        Some(String::from_utf16_lossy(&buf[..chars]))
    }

    /// True only if the entry starts this copy of the exe (a portable exe may have moved).
    pub fn is_enabled() -> bool {
        match (read(), command_line()) {
            (Some(current), Ok(ours)) => current.eq_ignore_ascii_case(&ours),
            _ => false,
        }
    }

    pub fn set(enabled: bool) -> Result<(), String> {
        let status = if enabled {
            let text = HSTRING::from(command_line()?);
            let bytes = ((text.len() + 1) * 2) as u32;
            unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, RUN_KEY, VALUE, REG_SZ.0, Some(text.as_ptr().cast()), bytes) }
        } else {
            if read().is_none() {
                return Ok(());
            }
            unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, RUN_KEY, VALUE) }
        };
        status.ok().map_err(|e| e.to_string())
    }
}

#[cfg(not(windows))]
mod imp {
    pub fn is_enabled() -> bool {
        false
    }
    pub fn set(_enabled: bool) -> Result<(), String> {
        Err("only on Windows".into())
    }
}

pub use imp::{is_enabled, set};
