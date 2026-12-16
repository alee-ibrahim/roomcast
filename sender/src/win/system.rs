//! Per-user install, autostart, single instance, priority, shell helpers.

use anyhow::{Context, Result};
use std::path::{Path, PathBuf};
use windows::Win32::Foundation::{ERROR_ALREADY_EXISTS, GetLastError, HANDLE};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree, IPersistFile,
};
use windows::Win32::System::Registry::{HKEY_CURRENT_USER, RegDeleteKeyValueW, RegDeleteTreeW};
use windows::Win32::System::SystemInformation::GetLocalTime;
use windows::Win32::System::Threading::{
    BELOW_NORMAL_PRIORITY_CLASS, CreateMutexW, GetCurrentProcess, GetCurrentThread,
    PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
    PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION, PROCESS_POWER_THROTTLING_STATE, ProcessPowerThrottling,
    SetPriorityClass, SetProcessInformation, SetThreadInformation, SetThreadPriority,
    THREAD_POWER_THROTTLING_CURRENT_VERSION, THREAD_POWER_THROTTLING_EXECUTION_SPEED, THREAD_POWER_THROTTLING_STATE,
    THREAD_PRIORITY_HIGHEST, ThreadPowerThrottling,
};
use windows::Win32::UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext};
use windows::Win32::UI::Shell::{
    FOLDERID_Startup, IShellLinkW, KNOWN_FOLDER_FLAG, SHGetKnownFolderPath, ShellExecuteW, ShellLink,
};
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use windows::core::{HSTRING, Interface, PCWSTR, w};

// Only used to remove the autostart value of earlier builds.
const RUN_KEY: PCWSTR = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
const RUN_VALUE: PCWSTR = w!("roomcast-sender");

/// Minutes since local midnight (for the nightly update window).
pub fn local_minute_of_day() -> u32 {
    let t = unsafe { GetLocalTime() };
    u32::from(t.wHour) * 60 + u32::from(t.wMinute)
}

pub fn install_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    base.join("roomcast").join("app")
}

pub fn installed_exe() -> PathBuf {
    install_dir().join("roomcast-sender.exe")
}

/// First run of a downloaded exe: copy it to the per-user install folder and start it from there.
/// Returns true when the caller should exit (the installed copy was started).
pub fn install_if_needed() -> Result<bool> {
    let exe = std::env::current_exe()?;
    let target = installed_exe();
    let same = exe.canonicalize().ok() == target.canonicalize().ok();
    if same {
        return Ok(false);
    }
    std::fs::create_dir_all(install_dir())?;
    if target.exists() {
        // An installed copy already exists: replace it only if it is not running (single instance check below).
        let tmp = target.with_extension("exe.new");
        std::fs::copy(&exe, &tmp)?;
        let _ = std::fs::remove_file(target.with_file_name("roomcast-sender.old.exe"));
        let _ = std::fs::rename(&target, target.with_file_name("roomcast-sender.old.exe"));
        std::fs::rename(&tmp, &target).context("replace the installed copy")?;
    } else {
        std::fs::copy(&exe, &target).context("install")?;
    }
    set_autostart(&target, true)?;
    std::process::Command::new(&target).spawn().context("start the installed copy")?;
    Ok(true)
}

/// The per-user Startup folder (shell:startup).
fn startup_dir() -> Option<PathBuf> {
    unsafe {
        let p = SHGetKnownFolderPath(&FOLDERID_Startup, KNOWN_FOLDER_FLAG(0), None).ok()?;
        let path = p.to_string().ok().map(PathBuf::from);
        CoTaskMemFree(Some(p.0 as *const _));
        path
    }
}

fn shortcut_path() -> Option<PathBuf> {
    startup_dir().map(|d| d.join("roomcast.lnk"))
}

/// Toast notifications were removed in 0.1.15 (they popped up on the shared screen, i.e. on the LED wall and in the
/// stream). Removes the AppUserModelId registration older versions created under HKCU.
pub fn remove_toast_registration() {
    unsafe {
        let _ = RegDeleteTreeW(HKEY_CURRENT_USER, w!("Software\\Classes\\AppUserModelId\\roomcast.sender"));
    }
}

/// Start with Windows through a shortcut in the user's Startup folder. (Earlier builds wrote the HKCU Run key;
/// Defender's behaviour model flags new unsigned apps doing that as persistence, so that value is removed.)
pub fn set_autostart(exe: &Path, on: bool) -> Result<()> {
    unsafe {
        let _ = RegDeleteKeyValueW(HKEY_CURRENT_USER, RUN_KEY, RUN_VALUE);
    }
    let lnk = shortcut_path().context("no Startup folder")?;
    if !on {
        let _ = std::fs::remove_file(&lnk);
        return Ok(());
    }
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None::<&windows::core::IUnknown>, CLSCTX_INPROC_SERVER)
            .context("ShellLink")?;
        link.SetPath(&HSTRING::from(exe.as_os_str()))?;
        if let Some(dir) = exe.parent() {
            link.SetWorkingDirectory(&HSTRING::from(dir.as_os_str()))?;
        }
        link.SetDescription(w!("roomcast tray app"))?;
        let file: IPersistFile = link.cast()?;
        file.Save(&HSTRING::from(lnk.as_os_str()), true).context("save the Startup shortcut")?;
    }
    Ok(())
}

pub fn autostart_enabled() -> bool {
    shortcut_path().is_some_and(|p| p.exists())
}

/// Holds the named mutex for the life of the process; None if another instance runs.
pub fn single_instance() -> Option<HANDLE> {
    unsafe {
        let h = CreateMutexW(None, true, w!("Local\\roomcast-sender")).ok()?;
        if GetLastError() == ERROR_ALREADY_EXISTS {
            return None;
        }
        Some(h)
    }
}

pub fn low_priority_and_dpi() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let _ = SetPriorityClass(GetCurrentProcess(), BELOW_NORMAL_PRIORITY_CLASS);
    }
    no_power_throttling();
}

/// Opts the process out of Windows power throttling (EcoQoS). Windows 11 throttles processes it considers background
/// (no visible window, below-normal priority: exactly the sender since 0.1.15 draws nothing on screen): lower clocks
/// and coalesced timers. On a long-running kiosk the network thread then fell further and further behind the encoders
/// (viewers waited 7-16 s for a first frame, LiveKit saw packets up to 259 s behind the sender reports).
pub fn no_power_throttling() {
    let state = PROCESS_POWER_THROTTLING_STATE {
        Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED | PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION,
        StateMask: 0,
    };
    unsafe {
        let _ = SetProcessInformation(
            GetCurrentProcess(),
            ProcessPowerThrottling,
            (&raw const state).cast(),
            size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
        );
    }
}

/// For the capture/encode/network threads: normal scheduling priority (THREAD_PRIORITY_HIGHEST inside the
/// below-normal process class = base priority 8, the same as a normal-priority process; the process itself stays
/// below normal so the UI of the presenting PC always wins) and no power throttling for this thread.
pub fn media_thread() {
    let state = THREAD_POWER_THROTTLING_STATE {
        Version: THREAD_POWER_THROTTLING_CURRENT_VERSION,
        ControlMask: THREAD_POWER_THROTTLING_EXECUTION_SPEED,
        StateMask: 0,
    };
    unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
        let _ = SetThreadInformation(
            GetCurrentThread(),
            ThreadPowerThrottling,
            (&raw const state).cast(),
            size_of::<THREAD_POWER_THROTTLING_STATE>() as u32,
        );
    }
}

pub fn open(path: &Path) {
    unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            &HSTRING::from(path.as_os_str()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        );
    }
}

/// Puts text on the clipboard (CF_UNICODETEXT).
pub fn copy_text(text: &str) -> Result<()> {
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData};
    use windows::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock};
    const CF_UNICODETEXT: u32 = 13;
    let wide: Vec<u16> = text.encode_utf16().chain([0]).collect();
    unsafe {
        OpenClipboard(None).context("open clipboard")?;
        let result = (|| -> Result<()> {
            EmptyClipboard()?;
            let mem = GlobalAlloc(GMEM_MOVEABLE, wide.len() * 2)?;
            let ptr = GlobalLock(mem) as *mut u16;
            if ptr.is_null() {
                anyhow::bail!("GlobalLock failed");
            }
            std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
            let _ = GlobalUnlock(mem);
            SetClipboardData(CF_UNICODETEXT, Some(HANDLE(mem.0)))?;
            Ok(())
        })();
        let _ = CloseClipboard();
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::System::Registry::{HKEY, KEY_READ, REG_SZ, RegCloseKey, RegOpenKeyExW, RegSetKeyValueW};

    const KEY: PCWSTR = w!("Software\\Classes\\AppUserModelId\\roomcast.sender");

    fn key_exists() -> bool {
        let mut h = HKEY::default();
        let ok = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, KEY, None, KEY_READ, &mut h) }.is_ok();
        if ok {
            let _ = unsafe { RegCloseKey(h) };
        }
        ok
    }

    #[test]
    fn toast_registration_from_old_versions_is_removed() {
        let name: Vec<u16> = "roomcast".encode_utf16().chain(Some(0)).collect();
        let set = unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                KEY,
                w!("DisplayName"),
                REG_SZ.0,
                Some(name.as_ptr().cast()),
                (name.len() * 2) as u32,
            )
        };
        assert!(set.is_ok(), "set up the old registration");
        assert!(key_exists());
        remove_toast_registration();
        assert!(!key_exists(), "AppUserModelId key removed");
        remove_toast_registration(); // nothing left: still fine
    }
}
