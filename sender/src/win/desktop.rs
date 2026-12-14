//! Whether this session owns the screen. Locked workstation (Winlogon desktop), the UAC secure desktop, or the
//! console taken by another session (sign-in of another user, Remote Desktop): Windows Graphics Capture then
//! delivers black frames, or none, and a capture session started before does not always recover afterwards.

use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_SWITCHDESKTOP, OpenInputDesktop,
};

/// True when the desktop that receives input is ours (unlocked, our session on the console).
/// A normal user cannot open the Winlogon or secure desktop, so the call fails while the screen is locked.
pub fn screen_available() -> bool {
    match unsafe { OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_SWITCHDESKTOP) } {
        Ok(h) => {
            let _ = unsafe { CloseDesktop(h) };
            true
        }
        Err(_) => false,
    }
}
