//! First-run setup: a small native window to paste the enrol link from the admin (or a server address and a machine
//! token) instead of editing sender.toml by hand.

use crate::config::{self, Setup};
use std::sync::Mutex;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::GetDpiForSystem;
use windows::Win32::UI::Input::KeyboardAndMouse::SetFocus;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::{HSTRING, PCWSTR, w};

const CLASS: PCWSTR = w!("roomcast-setup");
const ID_OK: usize = 1;
const ID_CANCEL: usize = 2;
const ID_LINK: i32 = 10;
const ID_TOKEN: i32 = 11;
const ID_NAME: i32 = 12;
const ID_ERROR: i32 = 13;

#[derive(Default)]
struct DialogState {
    result: Option<(Setup, String)>,
    done: bool,
}

static STATE: Mutex<DialogState> = Mutex::new(DialogState { result: None, done: false });

fn text_of(hwnd: HWND, id: i32) -> String {
    unsafe {
        let Ok(ctl) = GetDlgItem(Some(hwnd), id) else { return String::new() };
        let mut buf = vec![0u16; 2048];
        let n = GetWindowTextW(ctl, &mut buf);
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }
}

unsafe extern "system" fn proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_COMMAND => {
            let id = wparam.0 & 0xffff;
            if id == ID_OK {
                match config::parse_setup(&text_of(hwnd, ID_LINK), &text_of(hwnd, ID_TOKEN)) {
                    Ok(s) => {
                        if let Ok(mut g) = STATE.lock() {
                            g.result = Some((s, text_of(hwnd, ID_NAME)));
                            g.done = true;
                        }
                        unsafe {
                            let _ = DestroyWindow(hwnd);
                        }
                    }
                    Err(e) => unsafe {
                        if let Ok(ctl) = GetDlgItem(Some(hwnd), ID_ERROR) {
                            let _ = SetWindowTextW(ctl, &HSTRING::from(e.to_string()));
                        }
                    },
                }
            } else if id == ID_CANCEL {
                unsafe {
                    let _ = DestroyWindow(hwnd);
                }
            }
            LRESULT(0)
        }
        WM_CTLCOLORSTATIC => unsafe {
            // Error line in red, labels in the normal text colour, on the window background.
            let hdc = HDC(wparam.0 as _);
            let ctl = HWND(lparam.0 as _);
            let is_error = GetDlgCtrlID(ctl) == ID_ERROR;
            SetTextColor(
                hdc,
                if is_error {
                    windows::Win32::Foundation::COLORREF(0x0026_26dc)
                } else {
                    windows::Win32::Foundation::COLORREF(GetSysColor(COLOR_WINDOWTEXT))
                },
            );
            SetBkMode(hdc, TRANSPARENT);
            LRESULT(GetSysColorBrush(COLOR_WINDOW).0 as isize)
        },
        WM_CLOSE => {
            unsafe {
                let _ = DestroyWindow(hwnd);
            }
            LRESULT(0)
        }
        WM_DESTROY => {
            if let Ok(mut g) = STATE.lock() {
                g.done = true;
            }
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

/// Shows the setup window and waits for it (own message loop). Returns the setup and the optional name, or None if
/// the user cancelled. `error`: why the previous attempt failed (shown in red).
pub fn run(error: Option<&str>, link: &str) -> Option<(Setup, String)> {
    if let Ok(mut g) = STATE.lock() {
        *g = DialogState::default();
    }
    unsafe {
        let instance = GetModuleHandleW(None).ok()?;
        let wc = WNDCLASSW {
            lpfnWndProc: Some(proc),
            hInstance: instance.into(),
            lpszClassName: CLASS,
            hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
            hbrBackground: GetSysColorBrush(COLOR_WINDOW),
            ..Default::default()
        };
        RegisterClassW(&wc);
        let dpi = GetDpiForSystem().max(96) as i32;
        let s = |v: i32| v * dpi / 96;
        let (cw, ch) = (s(520), s(330));
        let style = WS_CAPTION | WS_SYSMENU | WS_VISIBLE;
        let mut r = windows::Win32::Foundation::RECT { left: 0, top: 0, right: cw, bottom: ch };
        let _ = AdjustWindowRectEx(&mut r, style, false, WINDOW_EX_STYLE::default());
        let (ww, wh) = (r.right - r.left, r.bottom - r.top);
        let (sw, sh) = (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));
        let hwnd = CreateWindowExW(
            WS_EX_DLGMODALFRAME | WS_EX_TOPMOST,
            CLASS,
            w!("Set up roomcast"),
            style,
            (sw - ww) / 2,
            (sh - wh) / 2,
            ww,
            wh,
            None,
            None,
            Some(instance.into()),
            None,
        )
        .ok()?;
        let font = CreateFontW(
            -s(15),
            0,
            0,
            0,
            FW_NORMAL.0 as i32,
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
        let child = |class: PCWSTR,
                     text: &str,
                     style: WINDOW_STYLE,
                     ex: WINDOW_EX_STYLE,
                     x: i32,
                     y: i32,
                     w: i32,
                     h: i32,
                     id: i32| {
            let c = CreateWindowExW(
                ex,
                class,
                &HSTRING::from(text),
                WS_CHILD | WS_VISIBLE | style,
                s(x),
                s(y),
                s(w),
                s(h),
                Some(hwnd),
                Some(HMENU(id as isize as _)),
                Some(instance.into()),
                None,
            );
            if let Ok(c) = c {
                SendMessageW(c, WM_SETFONT, Some(WPARAM(font.0 as usize)), Some(LPARAM(1)));
            }
            c
        };
        let label = WINDOW_STYLE(0);
        let edit = WS_TABSTOP | WINDOW_STYLE(ES_AUTOHSCROLL as u32);
        let border = WS_EX_CLIENTEDGE;
        let none = WINDOW_EX_STYLE::default();
        child(
            w!("STATIC"),
            "Paste the enrol link from the admin (Machines > Set up a new PC):",
            label,
            none,
            20,
            18,
            480,
            20,
            -1,
        )
        .ok();
        let link_box = child(w!("EDIT"), link, edit, border, 20, 42, 480, 28, ID_LINK).ok();
        child(
            w!("STATIC"),
            "Or a server address above and the machine token here (only if you were given one):",
            label,
            none,
            20,
            84,
            480,
            20,
            -1,
        )
        .ok();
        child(w!("EDIT"), "", edit, border, 20, 108, 480, 28, ID_TOKEN).ok();
        child(
            w!("STATIC"),
            "Name shown in the admin (optional, default: this computer's name):",
            label,
            none,
            20,
            150,
            480,
            20,
            -1,
        )
        .ok();
        let default_name = std::env::var("COMPUTERNAME").unwrap_or_default();
        child(w!("EDIT"), &default_name, edit, border, 20, 174, 480, 28, ID_NAME).ok();
        child(w!("STATIC"), error.unwrap_or(""), label, none, 20, 214, 480, 40, ID_ERROR).ok();
        child(w!("BUTTON"), "Cancel", WS_TABSTOP, none, 300, 276, 96, 32, ID_CANCEL as i32).ok();
        child(
            w!("BUTTON"),
            "Connect",
            WS_TABSTOP | WINDOW_STYLE(BS_DEFPUSHBUTTON as u32),
            none,
            404,
            276,
            96,
            32,
            ID_OK as i32,
        )
        .ok();
        if let Some(b) = link_box {
            let _ = SetFocus(Some(b));
        }
        let _ = SetForegroundWindow(hwnd);

        let mut msg = MSG::default();
        while !STATE.lock().map(|g| g.done).unwrap_or(true) {
            if !GetMessageW(&mut msg, None, 0, 0).as_bool() {
                // WM_QUIT: hand it back to the main loop.
                PostQuitMessage(msg.wParam.0 as i32);
                break;
            }
            // Tab between fields, Enter = Connect, Esc = Cancel.
            if IsDialogMessageW(hwnd, &msg).as_bool() {
                continue;
            }
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        let _ = DeleteObject(font.into());
    }
    STATE.lock().ok().and_then(|mut g| g.result.take())
}
