//! Monitors in Windows' order (\\.\DISPLAY1, \\.\DISPLAY2, ...).

use windows::Win32::Foundation::{LPARAM, RECT};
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
}

unsafe extern "system" fn collect(monitor: HMONITOR, _: HDC, _: *mut RECT, data: LPARAM) -> BOOL {
    let list = unsafe { &mut *(data.0 as *mut Vec<Display>) };
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
    if unsafe { GetMonitorInfoW(monitor, &mut info as *mut MONITORINFOEXW as *mut MONITORINFO) }.as_bool() {
        let len = info.szDevice.iter().position(|c| *c == 0).unwrap_or(info.szDevice.len());
        let name = String::from_utf16_lossy(&info.szDevice[..len]);
        let number = name.trim_start_matches(r"\\.\DISPLAY").parse().unwrap_or(0);
        list.push(Display {
            handle: monitor,
            number,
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
    out
}

/// Display by Windows number; 0 = primary.
pub fn find(number: u32) -> Option<Display> {
    let all = list();
    if number == 0 {
        return all.iter().find(|d| d.primary).cloned().or_else(|| all.first().cloned());
    }
    all.into_iter().find(|d| d.number == number)
}
