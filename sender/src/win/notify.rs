//! Windows toast notifications for key events (started / stopped sharing, viewer milestones, relay lost / back,
//! update installed). An unpackaged app needs a registered AppUserModelID (HKCU, no admin rights) for toasts.

use windows::Data::Xml::Dom::XmlDocument;
use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};
use windows::Win32::System::Registry::{HKEY_CURRENT_USER, REG_SZ, RegSetKeyValueW};
use windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;
use windows::core::{HSTRING, w};

const APP_ID: &str = "roomcast.sender";

/// Registers the app id (display name "roomcast") once per start.
pub fn init() {
    unsafe {
        let _ = SetCurrentProcessExplicitAppUserModelID(&HSTRING::from(APP_ID));
        let name: Vec<u16> = "roomcast".encode_utf16().chain(Some(0)).collect();
        let _ = RegSetKeyValueW(
            HKEY_CURRENT_USER,
            w!("Software\\Classes\\AppUserModelId\\roomcast.sender"),
            w!("DisplayName"),
            REG_SZ.0,
            Some(name.as_ptr().cast()),
            (name.len() * 2) as u32,
        );
    }
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn show(title: &str, body: &str) -> windows::core::Result<()> {
    let xml = format!(
        "<toast><visual><binding template=\"ToastGeneric\"><text>{}</text><text>{}</text></binding></visual><audio silent=\"true\"/></toast>",
        escape(title),
        escape(body)
    );
    let doc = XmlDocument::new()?;
    doc.LoadXml(&HSTRING::from(xml))?;
    let toast = ToastNotification::CreateToastNotification(&doc)?;
    ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_ID))?.Show(&toast)
}

/// Shows a toast; failures (notifications off, Focus Assist) are only logged.
pub fn toast(title: &str, body: &str) {
    tracing::info!("notification: {title}: {body}");
    if let Err(e) = show(title, body) {
        tracing::debug!("toast failed: {e}");
    }
}

/// Viewer counts worth a notification: the first viewer, then 10, 25, 50, 100, 250, 500, 1000.
pub fn milestone(before: u64, now: u64) -> Option<u64> {
    [1u64, 10, 25, 50, 100, 250, 500, 1000].into_iter().rev().find(|&m| before < m && now >= m)
}

#[cfg(test)]
mod tests {
    use super::milestone;

    #[test]
    fn viewer_milestones() {
        assert_eq!(milestone(0, 1), Some(1));
        assert_eq!(milestone(1, 2), None);
        assert_eq!(milestone(8, 12), Some(10));
        assert_eq!(milestone(9, 30), Some(25));
        assert_eq!(milestone(30, 20), None);
    }
}
