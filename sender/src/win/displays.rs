//! Monitors in Windows' order (\\.\DISPLAY1, \\.\DISPLAY2, ...), each with a stable id (the monitor's device path)
//! and its friendly name from the display configuration; and the screen a PowerPoint slideshow runs on.

use crate::screens::Screen;
use std::collections::{HashMap, HashSet};
use windows::Win32::Devices::Display::{
    DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME, DISPLAYCONFIG_MODE_INFO,
    DISPLAYCONFIG_PATH_INFO, DISPLAYCONFIG_SOURCE_DEVICE_NAME, DISPLAYCONFIG_TARGET_DEVICE_NAME,
    DisplayConfigGetDeviceInfo, GetDisplayConfigBufferSizes, QDC_ONLY_ACTIVE_PATHS, QueryDisplayConfig,
};
use windows::Win32::Foundation::{ERROR_SUCCESS, LPARAM, RECT};
use windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW};
use windows::Win32::UI::WindowsAndMessaging::MONITORINFOF_PRIMARY;
use windows::core::BOOL;

#[derive(Debug, Clone)]
pub struct Display {
    pub handle: HMONITOR,
    /// Number in the device name (\\.\DISPLAY2 -> 2)
    pub number: u32,
    pub name: String,
    pub rect: RECT,
    pub primary: bool,
    /// Stable id: the monitor's device path (the same monitor on the same port keeps it); the GDI name without one
    pub id: String,
    /// Friendly monitor name ("DELL U2723QE"); "Display N" when Windows has none
    pub friendly: String,
}

impl Display {
    pub fn screen(&self) -> Screen {
        Screen {
            id: self.id.clone(),
            name: self.friendly.clone(),
            number: self.number,
            x: self.rect.left,
            y: self.rect.top,
            width: (self.rect.right - self.rect.left).max(0) as u32,
            height: (self.rect.bottom - self.rect.top).max(0) as u32,
            primary: self.primary,
        }
    }
}

fn wide(s: &[u16]) -> String {
    let len = s.iter().position(|c| *c == 0).unwrap_or(s.len());
    String::from_utf16_lossy(&s[..len])
}

/// GDI device name (\\.\DISPLAY2) -> (friendly name, monitor device path), for the active display paths.
fn monitor_names() -> HashMap<String, (String, String)> {
    let mut out = HashMap::new();
    unsafe {
        let (mut np, mut nm) = (0u32, 0u32);
        if GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut np, &mut nm) != ERROR_SUCCESS {
            return out;
        }
        let mut paths = vec![DISPLAYCONFIG_PATH_INFO::default(); np as usize];
        let mut modes = vec![DISPLAYCONFIG_MODE_INFO::default(); nm as usize];
        if QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &mut np, paths.as_mut_ptr(), &mut nm, modes.as_mut_ptr(), None)
            != ERROR_SUCCESS
        {
            return out;
        }
        paths.truncate(np as usize);
        for p in &paths {
            let mut src = DISPLAYCONFIG_SOURCE_DEVICE_NAME::default();
            src.header.r#type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
            src.header.size = std::mem::size_of::<DISPLAYCONFIG_SOURCE_DEVICE_NAME>() as u32;
            src.header.adapterId = p.sourceInfo.adapterId;
            src.header.id = p.sourceInfo.id;
            if DisplayConfigGetDeviceInfo(&mut src.header) != 0 {
                continue;
            }
            let mut tgt = DISPLAYCONFIG_TARGET_DEVICE_NAME::default();
            tgt.header.r#type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME;
            tgt.header.size = std::mem::size_of::<DISPLAYCONFIG_TARGET_DEVICE_NAME>() as u32;
            tgt.header.adapterId = p.targetInfo.adapterId;
            tgt.header.id = p.targetInfo.id;
            if DisplayConfigGetDeviceInfo(&mut tgt.header) != 0 {
                continue;
            }
            out.insert(
                wide(&src.viewGdiDeviceName),
                (wide(&tgt.monitorFriendlyDeviceName), wide(&tgt.monitorDevicePath)),
            );
        }
    }
    out
}

unsafe extern "system" fn collect(monitor: HMONITOR, _: HDC, _: *mut RECT, data: LPARAM) -> BOOL {
    let list = unsafe { &mut *(data.0 as *mut Vec<Display>) };
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
    if unsafe { GetMonitorInfoW(monitor, &mut info as *mut MONITORINFOEXW as *mut MONITORINFO) }.as_bool() {
        let name = wide(&info.szDevice);
        let number = name.trim_start_matches(r"\\.\DISPLAY").parse().unwrap_or(0);
        list.push(Display {
            handle: monitor,
            number,
            id: name.clone(),
            friendly: format!("Display {number}"),
            name,
            rect: info.monitorInfo.rcMonitor,
            primary: info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY != 0,
        });
    }
    true.into()
}

pub fn list() -> Vec<Display> {
    let mut out: Vec<Display> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(None, None, Some(collect), LPARAM(&mut out as *mut Vec<Display> as isize));
    }
    out.sort_by_key(|d| d.number);
    let names = monitor_names();
    for d in &mut out {
        if let Some((friendly, path)) = names.get(&d.name) {
            if !path.is_empty() {
                d.id = path.to_lowercase();
            }
            if !friendly.is_empty() {
                d.friendly = friendly.clone();
            }
        }
    }
    // Keep ids unique even if Windows reports the same path twice.
    let mut seen = HashSet::new();
    for d in &mut out {
        if !seen.insert(d.id.clone()) {
            d.id = format!("{}#{}", d.id, d.number);
        }
    }
    out
}

/// Display by stable id.
pub fn find_id(id: &str) -> Option<Display> {
    list().into_iter().find(|d| d.id == id)
}

/// The screen (stable id) a PowerPoint slideshow window is on, if one is showing.
pub fn slideshow_screen() -> Option<String> {
    use windows::Win32::Graphics::Gdi::{MONITOR_DEFAULTTONULL, MonitorFromWindow};
    use windows::Win32::UI::WindowsAndMessaging::{FindWindowExW, IsIconic, IsWindowVisible};
    let mut after = None;
    // PowerPoint's slideshow window class (the presenter view has another class). At most a few rounds.
    for _ in 0..8 {
        let hwnd = unsafe { FindWindowExW(None, after, windows::core::w!("screenClass"), None) }.ok()?;
        if hwnd.is_invalid() {
            return None;
        }
        after = Some(hwnd);
        if unsafe { IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool() } {
            let mon = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONULL) };
            if !mon.is_invalid() {
                return list().into_iter().find(|d| d.handle == mon).map(|d| d.id);
            }
        }
    }
    None
}

/// A top-level window someone might want to share.
#[derive(Debug, Clone)]
pub struct AppWindow {
    pub hwnd: isize,
    pub title: String,
}

unsafe extern "system" fn collect_window(hwnd: windows::Win32::Foundation::HWND, data: LPARAM) -> BOOL {
    use windows::Win32::UI::WindowsAndMessaging::{
        GWL_EXSTYLE, GetWindowLongPtrW, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
        WS_EX_TOOLWINDOW,
    };
    let list = unsafe { &mut *(data.0 as *mut Vec<AppWindow>) };
    unsafe {
        if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
            return true.into();
        }
        if GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TOOLWINDOW.0 as isize != 0 {
            return true.into();
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == std::process::id() {
            return true.into();
        }
        let mut buf = [0u16; 256];
        let n = GetWindowTextW(hwnd, &mut buf);
        if n > 0 {
            let title = String::from_utf16_lossy(&buf[..n as usize]);
            if title != "Program Manager" {
                list.push(AppWindow { hwnd: hwnd.0 as isize, title });
            }
        }
    }
    true.into()
}

/// Visible, titled top-level windows (no tool windows, not ours), in Z order, at most `max`.
pub fn windows(max: usize) -> Vec<AppWindow> {
    let mut out: Vec<AppWindow> = Vec::new();
    unsafe {
        let _ = windows::Win32::UI::WindowsAndMessaging::EnumWindows(
            Some(collect_window),
            LPARAM(&mut out as *mut Vec<AppWindow> as isize),
        );
    }
    out.truncate(max);
    out
}
