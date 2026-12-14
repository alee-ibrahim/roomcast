//! Topmost, click-through, non-activating windows on the captured display:
//!  - the LIVE pill for presenters, excluded from every screen capture (WDA_EXCLUDEFROMCAPTURE);
//!  - the measurement pattern (tray -> Measurement pattern), which IS captured: a barcode of the server-synced
//!    clock that the viewer's diagnostics decode for a glass-to-glass latency estimate.

use crate::config::Region;
use crate::pattern;
use std::sync::Mutex;
use std::sync::atomic::{AtomicI64, Ordering};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::{PCWSTR, w};

/// Server clock offset in ms (local + offset = server time), shared with the pattern painter.
pub static CLOCK_OFFSET_MS: AtomicI64 = AtomicI64::new(0);

const PATTERN_CLASS: PCWSTR = w!("roomcast-pattern-overlay");
const PILL_CLASS: PCWSTR = w!("roomcast-live-pill");

/// Text of the LIVE indicator ("LIVE · 12 watching").
static PILL_TEXT: Mutex<Vec<u16>> = Mutex::new(Vec::new());

fn now_server_ms() -> u64 {
    (crate::api::now_ms() + CLOCK_OFFSET_MS.load(Ordering::Relaxed)).max(0) as u64
}

unsafe extern "system" fn pattern_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_ERASEBKGND => LRESULT(1),
        WM_TIMER => {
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
                let white = CreateSolidBrush(COLORREF(0x00ff_ffff));
                let black = CreateSolidBrush(COLORREF(0));
                let cells = pattern::encode(now_server_ms());
                let w = (rc.right - rc.left) as f64 / pattern::CELLS as f64;
                for (i, c) in cells.iter().enumerate() {
                    let r = RECT {
                        left: (i as f64 * w).floor() as i32,
                        top: 0,
                        right: ((i + 1) as f64 * w).ceil() as i32,
                        bottom: rc.bottom,
                    };
                    FillRect(hdc, &r, if *c { white } else { black });
                }
                let _ = DeleteObject(white.into());
                let _ = DeleteObject(black.into());
                let _ = EndPaint(hwnd, &ps);
            }
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

unsafe extern "system" fn pill_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_ERASEBKGND => LRESULT(1),
        WM_PAINT => {
            unsafe {
                let mut ps = PAINTSTRUCT::default();
                let hdc = BeginPaint(hwnd, &mut ps);
                let mut rc = RECT::default();
                let _ = GetClientRect(hwnd, &mut rc);
                let red = CreateSolidBrush(COLORREF(0x0026_26dc)); // BGR: #dc2626
                FillRect(hdc, &rc, red);
                let font = CreateFontW(
                    ((rc.bottom - rc.top) as f32 * 0.5) as i32,
                    0,
                    0,
                    0,
                    FW_SEMIBOLD.0 as i32,
                    0,
                    0,
                    0,
                    DEFAULT_CHARSET,
                    OUT_DEFAULT_PRECIS,
                    CLIP_DEFAULT_PRECIS,
                    CLEARTYPE_QUALITY,
                    (DEFAULT_PITCH.0 | FF_SWISS.0) as u32,
                    w!("Segoe UI"),
                );
                let old = SelectObject(hdc, font.into());
                SetBkMode(hdc, TRANSPARENT);
                SetTextColor(hdc, COLORREF(0x00ff_ffff));
                let mut text = PILL_TEXT.lock().map(|t| t.clone()).unwrap_or_default();
                if !text.is_empty() {
                    DrawTextW(hdc, &mut text, &mut rc, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
                }
                SelectObject(hdc, old);
                let _ = DeleteObject(font.into());
                let _ = DeleteObject(red.into());
                let _ = EndPaint(hwnd, &ps);
            }
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

pub fn register_classes() {
    unsafe {
        let instance = GetModuleHandleW(None).unwrap_or_default();
        for (name, proc) in [
            (PATTERN_CLASS, pattern_proc as unsafe extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT),
            (PILL_CLASS, pill_proc as unsafe extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT),
        ] {
            let wc = WNDCLASSW {
                lpfnWndProc: Some(proc),
                hInstance: instance.into(),
                lpszClassName: name,
                hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
                ..Default::default()
            };
            RegisterClassW(&wc);
        }
    }
}

fn create(class: PCWSTR, rect: RECT, exclude_from_capture: bool) -> Option<HWND> {
    unsafe {
        let instance = GetModuleHandleW(None).ok()?;
        let hwnd = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            class,
            w!("roomcast"),
            WS_POPUP,
            rect.left,
            rect.top,
            rect.right - rect.left,
            rect.bottom - rect.top,
            None,
            None,
            Some(instance.into()),
            None,
        )
        .ok()?;
        let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 255, LWA_ALPHA);
        if exclude_from_capture {
            if let Err(e) = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) {
                tracing::warn!("overlay cannot be excluded from capture ({e}); not showing it");
                let _ = DestroyWindow(hwnd);
                return None;
            }
        }
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        Some(hwnd)
    }
}

/// Screen rectangle of the captured area: display rect + optional region.
pub fn capture_rect(display: RECT, region: Option<Region>) -> RECT {
    match region {
        Some(r) => RECT {
            left: display.left + r.x,
            top: display.top + r.y,
            right: display.left + r.x + r.width as i32,
            bottom: display.top + r.y + r.height as i32,
        },
        None => display,
    }
}

pub struct PatternOverlay {
    hwnd: HWND,
}

impl PatternOverlay {
    /// Covers the barcode strip of the captured area (see pattern.rs) and repaints it every ~16 ms.
    pub fn show(area: RECT) -> Option<Self> {
        let (aw, ah) = ((area.right - area.left) as f64, (area.bottom - area.top) as f64);
        let rect = RECT {
            left: area.left + (aw * pattern::STRIP_X0) as i32,
            top: area.top + (ah * pattern::STRIP_Y0) as i32,
            right: area.left + (aw * pattern::STRIP_X1) as i32,
            bottom: area.top + (ah * pattern::STRIP_Y1) as i32,
        };
        let hwnd = create(PATTERN_CLASS, rect, false)?;
        unsafe {
            SetTimer(Some(hwnd), 1, 16, None);
        }
        Some(Self { hwnd })
    }

    pub fn raise(&self) {
        unsafe {
            let _ = SetWindowPos(self.hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        }
    }
}

impl Drop for PatternOverlay {
    fn drop(&mut self) {
        unsafe {
            let _ = KillTimer(Some(self.hwnd), 1);
            let _ = DestroyWindow(self.hwnd);
        }
    }
}

/// "LIVE · N watching" pill in the top corner of the shared area, so presenters always know they are live.
/// Excluded from capture.
pub struct LivePill {
    hwnd: HWND,
    text: String,
}

impl LivePill {
    pub fn show(area: RECT) -> Option<Self> {
        let (aw, ah) = (area.right - area.left, area.bottom - area.top);
        let h = ((aw.min(ah) as f64) * 0.045).clamp(26.0, 56.0) as i32;
        let w = h * 6;
        let margin = (aw.min(ah) as f64 * 0.02) as i32;
        let rect = RECT {
            left: area.right - margin - w,
            top: area.top + margin,
            right: area.right - margin,
            bottom: area.top + margin + h,
        };
        let hwnd = create(PILL_CLASS, rect, true)?;
        Some(Self { hwnd, text: String::new() })
    }

    pub fn set_text(&mut self, text: &str) {
        if text != self.text {
            if let Ok(mut t) = PILL_TEXT.lock() {
                *t = text.encode_utf16().collect();
            }
            self.text = text.to_string();
            unsafe {
                let _ = InvalidateRect(Some(self.hwnd), None, false);
            }
        }
    }

    pub fn raise(&self) {
        unsafe {
            let _ = SetWindowPos(self.hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        }
    }
}

impl Drop for LivePill {
    fn drop(&mut self) {
        unsafe {
            let _ = DestroyWindow(self.hwnd);
        }
    }
}

/// Screen rectangle of a window (for overlays on a shared window).
pub fn window_rect(hwnd: isize) -> Option<RECT> {
    let mut r = RECT::default();
    unsafe { GetWindowRect(HWND(hwnd as _), &mut r) }.ok()?;
    Some(r)
}
