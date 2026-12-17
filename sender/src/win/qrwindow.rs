//! "Show QR code": a normal, resizable window with the QR card (QR, link, PIN). It can be dragged to another screen;
//! double-click or F11 toggles full screen, Esc leaves full screen. It updates when the link or PIN changes. Being a
//! normal window, it shows in the stream when it is on the shared screen (intended).

use super::card::{self, CardInfo};
use std::sync::Mutex;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{VK_ESCAPE, VK_F11};
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::{HSTRING, PCWSTR, w};

const CLASS: PCWSTR = w!("roomcast-qr-window");

struct State {
    info: Option<CardInfo>,
    /// Window placement before full screen
    restore: Option<(WINDOW_STYLE, RECT)>,
}

static STATE: Mutex<State> = Mutex::new(State { info: None, restore: None });

fn toggle_fullscreen(hwnd: HWND) {
    let Ok(mut s) = STATE.lock() else { return };
    unsafe {
        match s.restore.take() {
            Some((style, r)) => {
                SetWindowLongPtrW(hwnd, GWL_STYLE, style.0 as isize);
                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_NOTOPMOST),
                    r.left,
                    r.top,
                    r.right - r.left,
                    r.bottom - r.top,
                    SWP_FRAMECHANGED | SWP_NOOWNERZORDER,
                );
            }
            None => {
                let style = WINDOW_STYLE(GetWindowLongPtrW(hwnd, GWL_STYLE) as u32);
                let mut r = RECT::default();
                let _ = GetWindowRect(hwnd, &mut r);
                s.restore = Some((style, r));
                let mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
                let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
                let _ = GetMonitorInfoW(mon, &mut mi);
                let m = mi.rcMonitor;
                SetWindowLongPtrW(hwnd, GWL_STYLE, (WS_POPUP | WS_VISIBLE).0 as isize);
                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_TOP),
                    m.left,
                    m.top,
                    m.right - m.left,
                    m.bottom - m.top,
                    SWP_FRAMECHANGED | SWP_NOOWNERZORDER,
                );
            }
        }
    }
}

unsafe extern "system" fn proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_ERASEBKGND => LRESULT(1),
        WM_TIMER => {
            let rolling =
                STATE.lock().ok().and_then(|s| s.info.as_ref().map(|i| i.changes_at_ms.is_some())).unwrap_or(false);
            if rolling {
                unsafe {
                    let _ = InvalidateRect(Some(hwnd), None, false);
                }
            }
            LRESULT(0)
        }
        WM_SIZE => {
            unsafe {
                let _ = InvalidateRect(Some(hwnd), None, false);
            }
            LRESULT(0)
        }
        WM_PAINT => {
            unsafe {
                let mut ps = PAINTSTRUCT::default();
                let hdc = BeginPaint(hwnd, &mut ps);
                let mut rc = RECT::default();
                let _ = GetClientRect(hwnd, &mut rc);
                let (w, h) = (rc.right - rc.left, rc.bottom - rc.top);
                // Double-buffered: paint into a bitmap, then copy (no flicker while resizing).
                let mem = CreateCompatibleDC(Some(hdc));
                let bmp = CreateCompatibleBitmap(hdc, w.max(1), h.max(1));
                let old = SelectObject(mem, bmp.into());
                if let Some(info) = STATE.lock().ok().and_then(|s| s.info.clone()) {
                    card::paint(mem, w, h, &info);
                }
                let _ = BitBlt(hdc, 0, 0, w, h, Some(mem), 0, 0, SRCCOPY);
                SelectObject(mem, old);
                let _ = DeleteObject(bmp.into());
                let _ = DeleteDC(mem);
                let _ = EndPaint(hwnd, &ps);
            }
            LRESULT(0)
        }
        WM_LBUTTONDBLCLK => {
            toggle_fullscreen(hwnd);
            LRESULT(0)
        }
        WM_KEYDOWN => {
            let key = wparam.0 as u16;
            let full = STATE.lock().map(|s| s.restore.is_some()).unwrap_or(false);
            if key == VK_F11.0 || (key == VK_ESCAPE.0 && full) {
                toggle_fullscreen(hwnd);
            }
            LRESULT(0)
        }
        WM_GETMINMAXINFO => {
            unsafe {
                let mmi = &mut *(lparam.0 as *mut MINMAXINFO);
                mmi.ptMinTrackSize.x = 320;
                mmi.ptMinTrackSize.y = 240;
            }
            LRESULT(0)
        }
        WM_DESTROY => {
            if let Ok(mut s) = STATE.lock() {
                s.restore = None;
            }
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

pub fn register_class() {
    unsafe {
        let instance = GetModuleHandleW(None).unwrap_or_default();
        let wc = WNDCLASSW {
            style: CS_DBLCLKS | CS_HREDRAW | CS_VREDRAW,
            lpfnWndProc: Some(proc),
            hInstance: instance.into(),
            lpszClassName: CLASS,
            hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
            hIcon: LoadIconW(Some(instance.into()), PCWSTR(1 as _)).unwrap_or_default(),
            ..Default::default()
        };
        RegisterClassW(&wc);
    }
}

/// The QR window, while open.
pub struct QrWindow {
    hwnd: HWND,
}

impl QrWindow {
    /// Opens the window (centred on the primary screen, about half its size).
    pub fn open(info: &CardInfo) -> Option<Self> {
        if let Ok(mut s) = STATE.lock() {
            s.info = Some(info.clone());
            s.restore = None;
        }
        unsafe {
            let instance = GetModuleHandleW(None).ok()?;
            let (sw, sh) = (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));
            let (w, h) = ((sw / 2).max(640), (sh / 2).max(420));
            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                CLASS,
                &HSTRING::from(format!("{} · roomcast", info.name)),
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                (sw - w) / 2,
                (sh - h) / 2,
                w,
                h,
                None,
                None,
                Some(instance.into()),
                None,
            )
            .ok()?;
            let _ = SetForegroundWindow(hwnd);
            // Once a second: the countdown ring of the rolling PIN.
            let _ = SetTimer(Some(hwnd), 1, 1000, None);
            Some(Self { hwnd })
        }
    }

    /// Still open (the user may have closed it).
    pub fn is_open(&self) -> bool {
        unsafe { IsWindow(Some(self.hwnd)).as_bool() }
    }

    /// New link / PIN / name: repaint.
    pub fn update(&self, info: &CardInfo) {
        let changed = STATE.lock().map(|mut s| {
            let c = s.info.as_ref() != Some(info);
            if c {
                s.info = Some(info.clone());
            }
            c
        });
        if changed.unwrap_or(false) {
            unsafe {
                let _ = SetWindowTextW(self.hwnd, &HSTRING::from(format!("{} · roomcast", info.name)));
                let _ = InvalidateRect(Some(self.hwnd), None, false);
            }
        }
    }

    pub fn focus(&self) {
        unsafe {
            let _ = ShowWindow(self.hwnd, SW_RESTORE);
            let _ = SetForegroundWindow(self.hwnd);
        }
    }
}

impl Drop for QrWindow {
    fn drop(&mut self) {
        unsafe {
            if IsWindow(Some(self.hwnd)).as_bool() {
                let _ = DestroyWindow(self.hwnd);
            }
        }
    }
}
