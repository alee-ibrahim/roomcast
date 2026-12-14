//! Which screen to share, independent of Windows' numbering: screens are chosen by a stable id (the monitor's
//! device path: same monitor on the same port keeps it across reboots, reordering and replugging).
//!
//! Precedence: the screen the admin picked (always-on machines), else the tray's choice (presenters), else the
//! config's `display` number (0 = primary). If the chosen screen is not connected the primary is shared and the
//! fallback is reported; the chosen one is used again as soon as it is back. With "follow slideshow" a presenter's
//! capture moves to the screen a PowerPoint slideshow runs on, and back when it ends.

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Screen {
    /// Stable id (monitor device path); falls back to the GDI name when Windows has no path
    pub id: String,
    /// Friendly name ("DELL U2723QE"), or "Display N"
    pub name: String,
    /// Windows' display number (\\.\DISPLAYn)
    pub number: u32,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub primary: bool,
}

impl Screen {
    pub fn label(&self) -> String {
        format!("{}{} ({}×{})", self.name, if self.primary { ", primary" } else { "" }, self.width, self.height)
    }
}

/// What the user or admin asked for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Choice {
    Primary,
    Id(String),
    /// Config `display = N` (Windows number; 0 = primary)
    Number(u32),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    pub screen: Screen,
    /// The chosen screen is not connected: sharing the primary instead
    pub fallback: bool,
    /// Moved to a slideshow's screen
    pub following: bool,
}

fn primary(screens: &[Screen]) -> Option<&Screen> {
    screens.iter().find(|s| s.primary).or_else(|| screens.first())
}

/// The screen for `choice`, or the primary (fallback) when it is not connected. None only without any screen.
pub fn resolve(choice: &Choice, screens: &[Screen]) -> Option<Resolved> {
    let found = match choice {
        Choice::Primary | Choice::Number(0) => primary(screens),
        Choice::Id(id) => screens.iter().find(|s| &s.id == id),
        Choice::Number(n) => screens.iter().find(|s| s.number == *n),
    };
    match found {
        Some(s) => Some(Resolved { screen: s.clone(), fallback: false, following: false }),
        None => primary(screens).map(|s| Resolved { screen: s.clone(), fallback: true, following: false }),
    }
}

/// Like `resolve`, but a slideshow running on another connected screen wins (presenters with follow on).
pub fn resolve_following(choice: &Choice, screens: &[Screen], slideshow: Option<&str>) -> Option<Resolved> {
    if let Some(id) = slideshow {
        if let Some(s) = screens.iter().find(|s| s.id == id) {
            let base = resolve(choice, screens);
            if base.as_ref().is_some_and(|b| b.screen.id == s.id && !b.fallback) {
                return base;
            }
            return Some(Resolved { screen: s.clone(), fallback: false, following: true });
        }
    }
    resolve(choice, screens)
}

/// The admin's pick wins over the local one; an empty string means "not set".
pub fn choice(admin: Option<&str>, tray: Option<&str>, config_number: u32) -> Choice {
    match (admin.filter(|s| !s.is_empty()), tray.filter(|s| !s.is_empty())) {
        (Some(id), _) | (None, Some(id)) => Choice::Id(id.to_string()),
        (None, None) if config_number == 0 => Choice::Primary,
        (None, None) => Choice::Number(config_number),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(id: &str, number: u32, primary: bool) -> Screen {
        Screen { id: id.into(), name: format!("Screen {id}"), number, x: 0, y: 0, width: 1920, height: 1080, primary }
    }

    #[test]
    fn picks_by_id_regardless_of_windows_order() {
        let a = vec![s("dell", 1, true), s("led", 2, false)];
        let b = vec![s("led", 1, true), s("dell", 2, false)]; // renumbered after replugging
        let c = Choice::Id("led".into());
        assert_eq!(resolve(&c, &a).unwrap().screen.number, 2);
        assert_eq!(resolve(&c, &b).unwrap().screen.number, 1);
        assert!(!resolve(&c, &b).unwrap().fallback);
    }

    #[test]
    fn falls_back_to_primary_and_returns() {
        let c = Choice::Id("led".into());
        let gone = vec![s("dell", 1, true)];
        let r = resolve(&c, &gone).unwrap();
        assert_eq!(r.screen.id, "dell");
        assert!(r.fallback);
        let back = vec![s("dell", 1, true), s("led", 2, false)];
        let r = resolve(&c, &back).unwrap();
        assert_eq!(r.screen.id, "led");
        assert!(!r.fallback);
    }

    #[test]
    fn primary_and_numbers() {
        let l = vec![s("a", 1, false), s("b", 2, true)];
        assert_eq!(resolve(&Choice::Primary, &l).unwrap().screen.id, "b");
        assert_eq!(resolve(&Choice::Number(0), &l).unwrap().screen.id, "b");
        assert_eq!(resolve(&Choice::Number(1), &l).unwrap().screen.id, "a");
        let r = resolve(&Choice::Number(3), &l).unwrap();
        assert!(r.fallback && r.screen.id == "b");
        assert!(resolve(&Choice::Primary, &[]).is_none());
    }

    #[test]
    fn follows_the_slideshow_and_back() {
        let l = vec![s("laptop", 1, true), s("projector", 2, false)];
        let c = Choice::Primary;
        let r = resolve_following(&c, &l, Some("projector")).unwrap();
        assert!(r.following && r.screen.id == "projector");
        let r = resolve_following(&c, &l, None).unwrap();
        assert!(!r.following && r.screen.id == "laptop");
        // Slideshow on the chosen screen: not "following"
        let r = resolve_following(&Choice::Id("projector".into()), &l, Some("projector")).unwrap();
        assert!(!r.following && r.screen.id == "projector");
        // Slideshow on a screen that is not connected (stale): ignored
        let r = resolve_following(&c, &l, Some("gone")).unwrap();
        assert!(!r.following && r.screen.id == "laptop");
    }

    #[test]
    fn admin_pick_wins() {
        assert_eq!(choice(Some("led"), Some("dell"), 2), Choice::Id("led".into()));
        assert_eq!(choice(None, Some("dell"), 2), Choice::Id("dell".into()));
        assert_eq!(choice(Some(""), None, 2), Choice::Number(2));
        assert_eq!(choice(None, None, 0), Choice::Primary);
    }
}
