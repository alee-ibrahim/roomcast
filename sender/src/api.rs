//! Calls to the roomcast app: device heartbeat/config and clock sync.

use crate::config::Config;
use anyhow::{Context, Result};
use serde::Deserialize;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

pub fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(15)))
        .user_agent(format!("roomcast-sender/{VERSION}"))
        .build()
        .into()
}

#[derive(Debug, Clone, Deserialize)]
pub struct MachineInfo {
    pub name: String,
    pub code: String,
    /// "presenter" (Share/Stop in the tray) or "auto" (always sharing)
    pub mode: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ChannelRef {
    pub code: String,
    pub name: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct QrInfo {
    /// What the QR encodes: the full link, `/s/<channel>/<code>` in pairing mode (opening it pairs the phone)
    pub url: String,
    /// The permanent link to tell people
    pub link: String,
    /// The link without the PIN (`/s/<channel>`), to type the PIN into (when the server sends it)
    #[serde(default)]
    pub base: Option<String>,
    /// Pairing code people enter on the link (None when the server has access control off)
    #[serde(default)]
    pub code: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct UpdatePolicy {
    pub channel: String,
    pub hold: bool,
    pub pin: Option<String>,
    /// Always-on machines: apply a staged update after this many minutes without viewers (None = never by viewers)
    #[serde(default, rename = "idleMinutes")]
    pub idle_minutes: Option<u32>,
    /// ...or inside this nightly window, local time, "HH:MM-HH:MM" (None = no window)
    #[serde(default)]
    pub window: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DeviceConfig {
    pub machine: MachineInfo,
    /// Takeover: this machine is also shown in that channel while it is live
    #[serde(rename = "publishInto")]
    pub publish_into: Option<ChannelRef>,
    /// Unused since 0.1.8 (the QR overlay was removed)
    #[serde(default)]
    pub overlay: bool,
    /// On screen in its own or its takeover channel
    #[serde(rename = "isLive")]
    pub is_live: bool,
    pub viewers: u64,
    pub qr: QrInfo,
    pub now: i64,
    pub update: Option<UpdatePolicy>,
    /// Screen picked in the admin (stable id, see `screens`); None = the config's `display`
    #[serde(default)]
    pub screen: Option<String>,
}

impl DeviceConfig {
    pub fn always_on(&self) -> bool {
        self.machine.mode == "auto"
    }
}

/// Registers this machine with the server's enrollment key; returns (token, channel code).
pub fn enroll(agent: &ureq::Agent, server: &str, key: &str, name: &str) -> Result<(String, String)> {
    #[derive(Deserialize)]
    struct R {
        token: String,
        code: String,
    }
    let url = format!("{}/api/enroll", server.trim_end_matches('/'));
    let mut res = agent
        .post(&url)
        .send_json(serde_json::json!({ "key": key, "name": name }))
        .with_context(|| format!("POST {url}"))?;
    let r: R = res.body_mut().read_json().context("enrollment")?;
    Ok((r.token, r.code))
}

/// Heartbeat: reports our version and health, returns the room, QR, live state and update policy.
pub fn device_config(agent: &ureq::Agent, cfg: &Config, health: &serde_json::Value) -> Result<DeviceConfig> {
    let url = format!("{}/api/device/config", cfg.server());
    let mut res = agent
        .post(&url)
        .header("authorization", &format!("Bearer {}", cfg.device_token))
        .header("x-roomcast-sender-version", VERSION)
        .send_json(health)
        .with_context(|| format!("POST {url}"))?;
    res.body_mut().read_json::<DeviceConfig>().context("device config")
}

/// Tray actions on the server: "session" (a presenter starts a new share session: new code, previous audience
/// disconnected) and "disconnect" (all viewers, optionally with a new code).
pub fn device_action(agent: &ureq::Agent, cfg: &Config, action: &str, body: &serde_json::Value) -> Result<()> {
    let url = format!("{}/api/device/{action}", cfg.server());
    agent
        .post(&url)
        .header("authorization", &format!("Bearer {}", cfg.device_token))
        .header("x-roomcast-sender-version", VERSION)
        .send_json(body)
        .with_context(|| format!("POST {url}"))?;
    Ok(())
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// NTP-style offset to the server clock (ms to add to the local clock); keeps the lowest-RTT of 5 samples.
pub fn clock_offset(agent: &ureq::Agent, cfg: &Config) -> Option<i64> {
    #[derive(Deserialize)]
    struct T {
        now: i64,
    }
    let url = format!("{}/api/time", cfg.server());
    let mut best: Option<(u128, i64)> = None;
    for _ in 0..5 {
        let t0 = now_ms();
        let start = Instant::now();
        let Ok(mut res) = agent.get(&url).call() else { continue };
        let rtt = start.elapsed().as_millis();
        let Ok(t) = res.body_mut().read_json::<T>() else { continue };
        let offset = t.now - (t0 + (rtt as i64) / 2);
        if best.is_none_or(|(r, _)| rtt < r) {
            best = Some((rtt, offset));
        }
    }
    best.map(|(_, o)| o)
}
