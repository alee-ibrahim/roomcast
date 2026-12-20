//! Before this machine starts publishing into a room, is another device live there? A person who clicked Start /
//! Share to is asked first ("Committee Room 7 is showing COM-7-HEDY. Take over?"); auto-start (nobody at the PC)
//! never takes a room over and waits until it is free. Switching screens in a room this machine already shows, or
//! starting in an empty room, needs no question.

use crate::api::{DeviceConfig, RoomRef};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Takeover {
    /// Start publishing.
    Go,
    /// Ask the person at the PC first.
    Ask { room: String, machine: String },
    /// Do not publish now; check again later (auto-start while another device is live, or nothing known yet).
    Wait,
}

/// The room a share goes to: `share_to` (a room code from "Share to"), else the machine's own room.
pub fn target_room<'a>(device: &'a DeviceConfig, share_to: Option<&str>) -> Option<&'a RoomRef> {
    match share_to {
        Some(code) => {
            device.rooms.iter().find(|r| r.code == code).or(device.share_room.as_ref().filter(|r| r.code == code))
        }
        None => device.room.as_ref(),
    }
}

/// What to do before publishing into `target`. `device_known`: the server's view has arrived (heartbeat);
/// `user`: a person just asked for this share.
pub fn decide(target: Option<&RoomRef>, device_known: bool, user: bool) -> Takeover {
    if !device_known {
        // A person clicked: go (the server's latest-wins still applies). Auto-start: wait for the server's view so a
        // PC booting during a meeting does not take the room from the presenter.
        return if user { Takeover::Go } else { Takeover::Wait };
    }
    match target.and_then(|r| r.live.as_ref().filter(|l| !l.is_self).map(|l| (r, l))) {
        None => Takeover::Go,
        Some((r, l)) if user => Takeover::Ask { room: r.name.clone(), machine: l.machine.clone() },
        Some(_) => Takeover::Wait,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::LiveRef;

    fn room(live: Option<(&str, bool)>) -> RoomRef {
        RoomRef {
            code: "com7".into(),
            name: "Committee Room 7".into(),
            live: live.map(|(m, s)| LiveRef { machine: m.into(), is_self: s }),
        }
    }

    #[test]
    fn empty_room_or_own_share_needs_no_question() {
        assert_eq!(decide(Some(&room(None)), true, true), Takeover::Go);
        assert_eq!(decide(Some(&room(None)), true, false), Takeover::Go);
        assert_eq!(decide(Some(&room(Some(("COM7-LAP", true)))), true, true), Takeover::Go);
        assert_eq!(decide(Some(&room(Some(("COM7-LAP", true)))), true, false), Takeover::Go);
    }

    #[test]
    fn another_live_device_asks_a_person_and_makes_auto_start_wait() {
        assert_eq!(
            decide(Some(&room(Some(("COM-7-HEDY", false)))), true, true),
            Takeover::Ask { room: "Committee Room 7".into(), machine: "COM-7-HEDY".into() }
        );
        assert_eq!(decide(Some(&room(Some(("COM-7-HEDY", false)))), true, false), Takeover::Wait);
    }

    #[test]
    fn before_the_server_answers_auto_start_waits_and_a_click_goes() {
        assert_eq!(decide(None, false, false), Takeover::Wait);
        assert_eq!(decide(None, false, true), Takeover::Go);
    }
}
