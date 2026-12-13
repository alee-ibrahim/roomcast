//! `%APPDATA%\roomcast\sender.toml`: written as a commented template on first run.

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Laptop,
    Pc,
}

impl Source {
    pub fn as_str(self) -> &'static str {
        match self {
            Source::Laptop => "laptop",
            Source::Pc => "pc",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Region {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum Corner {
    TopLeft,
    TopRight,
    BottomLeft,
    #[default]
    BottomRight,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// Base URL of the roomcast app, e.g. https://cast.example.org
    pub server_url: String,
    /// Room address (slug), e.g. main-hall
    pub room: String,
    /// laptop or pc
    pub source: Source,
    /// Device token from the admin (Room -> Senders -> Add)
    pub device_token: String,
    /// Display number as Windows numbers them (1 = first), or 0 for the primary display
    #[serde(default)]
    pub display: u32,
    /// Part of that display to capture, in its pixels (default: the whole display)
    #[serde(default)]
    pub region: Option<Region>,
    /// Encoded size; 0 = the region's size, scaled so the long side is at most 1920
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default = "default_fps")]
    pub fps: u32,
    /// Bitrate of the full-size layer
    #[serde(default = "default_bitrate")]
    pub bitrate_kbps: u32,
    /// Also send 720p and 360p layers so each phone gets what its connection can take
    #[serde(default = "yes")]
    pub simulcast: bool,
    /// Show the QR code on the captured display (never part of the stream)
    #[serde(default = "yes")]
    pub qr_overlay: bool,
    #[serde(default)]
    pub qr_corner: Corner,
    /// QR size as a percentage of the display's shorter side
    #[serde(default = "default_qr_size")]
    pub qr_size_percent: u32,
    /// Start with Windows
    #[serde(default = "yes")]
    pub autostart: bool,
    /// DXGI GPU thread priority for our own device, -7..7; negative = yield to the show
    #[serde(default = "default_gpu_priority")]
    pub gpu_priority: i32,
    /// Automatic updates (the server decides the channel; this can switch them off entirely)
    #[serde(default = "yes")]
    pub auto_update: bool,
    /// Alternative update source (a mirror of the GitHub release assets), for venues without internet
    #[serde(default)]
    pub update_url: Option<String>,
}

fn default_fps() -> u32 {
    30
}
fn default_bitrate() -> u32 {
    3000
}
fn default_qr_size() -> u32 {
    22
}
fn default_gpu_priority() -> i32 {
    -3
}
fn yes() -> bool {
    true
}

pub const TEMPLATE: &str = r#"# roomcast sender configuration. Get the values from the admin: Rooms -> <room> -> Senders -> Add.
server_url = "https://cast.example.org"
room = "main-hall"
# laptop or pc
source = "laptop"
device_token = "rcd_paste_the_token_here"

# Display to capture: 1, 2, ... as numbered in Windows display settings; 0 = primary display.
display = 0
# Optional: only part of the display (pixels of that display), e.g. the 9:16 area of the LED wall.
# region = { x = 0, y = 0, width = 1080, height = 1920 }

# Encoded size (0 = from the region, long side at most 1920), frame rate and bitrate.
width = 0
height = 0
fps = 30
bitrate_kbps = 3000
# Adaptive quality: also send 720p and 360p layers (phones on weak Wi-Fi/mobile get a smaller one automatically).
simulcast = true

# QR overlay on the wall (never part of the stream). Corner: top-left, top-right, bottom-left, bottom-right.
qr_overlay = true
qr_corner = "bottom-right"
qr_size_percent = 22

autostart = true
gpu_priority = -3
auto_update = true
# update_url = "https://mirror.example.org/roomcast"
"#;

pub fn dir() -> PathBuf {
    let base = std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    base.join("roomcast")
}

pub fn path() -> PathBuf {
    dir().join("sender.toml")
}

impl Config {
    pub fn parse(text: &str) -> Result<Self> {
        let cfg: Config = toml::from_str(text).context("sender.toml is not valid")?;
        cfg.validate()?;
        Ok(cfg)
    }

    pub fn load(path: &Path) -> Result<Self> {
        let text = std::fs::read_to_string(path).with_context(|| format!("cannot read {}", path.display()))?;
        Self::parse(&text)
    }

    /// Writes the template when there is no config yet; returns true if it did.
    pub fn ensure_template(path: &Path) -> Result<bool> {
        if path.exists() {
            return Ok(false);
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(path, TEMPLATE)?;
        Ok(true)
    }

    pub fn validate(&self) -> Result<()> {
        if !(self.server_url.starts_with("https://") || self.server_url.starts_with("http://")) {
            bail!("server_url must start with https:// (or http:// on a trusted LAN)");
        }
        if self.device_token.contains("paste") || !self.device_token.starts_with("rcd_") {
            bail!("device_token is not set: create a sender in the admin and paste its token");
        }
        if self.room.is_empty() || !self.room.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        {
            bail!("room must be the room's address, e.g. main-hall");
        }
        if !(1..=60).contains(&self.fps) {
            bail!("fps must be 1..60");
        }
        if !(300..=20_000).contains(&self.bitrate_kbps) {
            bail!("bitrate_kbps must be 300..20000");
        }
        if let Some(r) = self.region {
            if r.width < 16 || r.height < 16 {
                bail!("region is too small");
            }
        }
        Ok(())
    }

    pub fn server(&self) -> &str {
        self.server_url.trim_end_matches('/')
    }

    pub fn whip_url(&self) -> String {
        format!("{}/api/ingest/{}/{}/whip", self.server(), self.room, self.source.as_str())
    }

    /// Output size for a capture area: config override, else the area scaled to a long side of at most 1920,
    /// rounded down to even numbers (NV12 / H.264 need even dimensions).
    pub fn output_size(&self, area_w: u32, area_h: u32) -> (u32, u32) {
        let even = |v: u32| (v.max(2)) & !1;
        if self.width > 0 && self.height > 0 {
            return (even(self.width), even(self.height));
        }
        let long = area_w.max(area_h).max(1);
        let scale = if long > 1920 { 1920.0 / long as f64 } else { 1.0 };
        (even((area_w as f64 * scale) as u32), even((area_h as f64 * scale) as u32))
    }
}

/// One simulcast layer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Layer {
    pub rid: &'static str,
    pub width: u32,
    pub height: u32,
    pub kbps: u32,
}

impl Config {
    /// Layers to encode, lowest first (LiveKit rids q/h/f). The top layer is `output_size`; lower layers have a
    /// short side of 720 and 360 pixels when the top layer is larger than that.
    pub fn layers(&self, area_w: u32, area_h: u32) -> Vec<Layer> {
        let (w, h) = self.output_size(area_w, area_h);
        let full = Layer { rid: "f", width: w, height: h, kbps: self.bitrate_kbps };
        if !self.simulcast {
            return vec![full];
        }
        let even = |v: f64| ((v as u32).max(2)) & !1;
        let short = w.min(h) as f64;
        let scaled = |target: f64| (even(w as f64 * target / short), even(h as f64 * target / short));
        let mut out = Vec::new();
        if short > 400.0 {
            let (qw, qh) = scaled(360.0);
            out.push(Layer { rid: "q", width: qw, height: qh, kbps: (self.bitrate_kbps * 13 / 100).max(250) });
        }
        if short > 800.0 {
            let (hw, hh) = scaled(720.0);
            out.push(Layer { rid: "h", width: hw, height: hh, kbps: (self.bitrate_kbps / 2).max(600) });
        }
        out.push(full);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn filled() -> String {
        TEMPLATE.replace("rcd_paste_the_token_here", "rcd_abcdefghijklmnopqrstuvwxyz0123")
    }

    #[test]
    fn template_needs_a_token() {
        assert!(Config::parse(TEMPLATE).is_err());
        let cfg = Config::parse(&filled()).unwrap();
        assert_eq!(cfg.source, Source::Laptop);
        assert_eq!(cfg.whip_url(), "https://cast.example.org/api/ingest/main-hall/laptop/whip");
        assert_eq!(cfg.qr_corner, Corner::BottomRight);
    }

    #[test]
    fn three_layers_for_a_portrait_wall() {
        let cfg = Config::parse(&filled()).unwrap();
        let l = cfg.layers(1080, 1920);
        assert_eq!(l.iter().map(|x| x.rid).collect::<Vec<_>>(), vec!["q", "h", "f"]);
        assert_eq!((l[0].width, l[0].height), (360, 640));
        assert_eq!((l[1].width, l[1].height), (720, 1280));
        assert_eq!((l[2].width, l[2].height), (1080, 1920));
        let mut single = cfg.clone();
        single.simulcast = false;
        assert_eq!(single.layers(1080, 1920).len(), 1);
    }

    #[test]
    fn output_size_is_even_and_capped() {
        let cfg = Config::parse(&filled()).unwrap();
        assert_eq!(cfg.output_size(1080, 1920), (1080, 1920));
        assert_eq!(cfg.output_size(2160, 3840), (1080, 1920));
        assert_eq!(cfg.output_size(1365, 767), (1364, 766));
    }
}
