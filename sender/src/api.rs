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
pub struct RoomInfo {
    pub name: String,
    pub slug: String,
    pub open: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct QrInfo {
    pub url: String,
    pub rotating: bool,
    #[serde(rename = "expiresIn")]
    pub expires_in: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpdatePolicy {
    pub channel: String,
    pub hold: bool,
    pub pin: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DeviceConfig {
    pub room: RoomInfo,
    pub source: String,
    pub overlay: bool,
    #[serde(rename = "isLive")]
    pub is_live: bool,
    pub qr: QrInfo,
    pub now: i64,
    pub update: Option<UpdatePolicy>,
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
