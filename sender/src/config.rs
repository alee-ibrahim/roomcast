//! `%APPDATA%\roomcast\sender.toml`: written as a commented template on first run.

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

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
    /// Base URL of the roomcast server, e.g. https://cast.example.org
    pub server_url: String,
    /// Machine token from the admin (Machines -> Add machine). Leave empty when using `enroll_key`.
    #[serde(default)]
    pub device_token: String,
    /// The server's ENROLL_KEY: the tray app registers itself on first start and stores its token here.
    #[serde(default)]
    pub enroll_key: Option<String>,
    /// Name shown in the admin when enrolling (default: the computer name)
    #[serde(default)]
    pub name: Option<String>,
    /// Display for always-on mode: 1, 2, ... as numbered in Windows; 0 = primary. The screen picked in the admin
    /// (by stable id) takes precedence.
    #[serde(default)]
    pub display: u32,
    /// Presenters: when a PowerPoint slideshow starts on another screen, share that screen until it ends
    #[serde(default = "yes")]
    pub follow_slideshow: bool,
    /// Part of that display to capture, in its pixels (always-on mode / "Share region")
    #[serde(default)]
    pub region: Option<Region>,
    /// Encoded size of the top layer; 0 = the captured size, scaled so the long side is at most 1920
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default = "default_fps")]
    pub fps: u32,
    /// Mean bitrate of the full-size layer (peak-constrained VBR, peak 4/3 of this)
    #[serde(default = "default_bitrate")]
    pub bitrate_kbps: u32,
    /// Also send a 720p layer so a phone that cannot take the full picture gets that instead
    #[serde(default = "yes")]
    pub simulcast: bool,
    /// Show the QR code on the shared screen while sharing (never part of the stream)
    #[serde(default = "yes")]
    pub qr_overlay: bool,
    #[serde(default)]
    pub qr_corner: Corner,
    /// QR size as a percentage of the shared area's shorter side
    #[serde(default = "default_qr_size")]
    pub qr_size_percent: u32,
    /// Start with Windows
    #[serde(default = "yes")]
    pub autostart: bool,
    /// DXGI GPU thread priority for our own device, -7..7; negative = yield to everything else on the GPU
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
    6000
}
/// The default before 0.1.3. Every config written from the old template has it, so it is read as the new default
/// (3 Mbps is too little for 1080p text: keyframes blurred the slide); any other value is kept as set.
const OLD_DEFAULT_BITRATE: u32 = 3000;
fn default_qr_size() -> u32 {
    22
}
fn default_gpu_priority() -> i32 {
    -3
}
fn yes() -> bool {
    true
}

pub const TEMPLATE: &str = r#"# roomcast tray app configuration.
server_url = "https://cast.example.org"
# Either the token the admin shows when adding this machine ...
device_token = "rcd_paste_the_token_here"
# ... or the server's enrollment key: the app then registers itself and fills in device_token.
# enroll_key = ""
# name = "Room 3 laptop"

# Always-on machines share this display (1, 2, ... as numbered in Windows settings; 0 = primary), optionally a
# part of it; a screen picked on the machine's admin page wins. Presenters pick a screen or window from the tray.
display = 0
# Presenters: share the screen a PowerPoint slideshow runs on while it runs (tray: Follow slideshow).
follow_slideshow = true
# region = { x = 0, y = 0, width = 1080, height = 1920 }

# Quality: top layer size (0 = captured size, long side at most 1920), frame rate, bitrate; simulcast adds a 720p
# layer (~40 % of the bitrate) for phones that cannot take the full picture. Two layers, nothing smaller: screen text
# stays readable. simulcast = false sends the full layer only.
width = 0
height = 0
fps = 30
bitrate_kbps = 6000
simulcast = true

# QR code on the shared screen while sharing (never part of the stream).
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
        let mut cfg: Config = toml::from_str(text).context("sender.toml is not valid")?;
        if cfg.bitrate_kbps == OLD_DEFAULT_BITRATE {
            cfg.bitrate_kbps = default_bitrate();
        }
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

    /// Stores the token from enrollment in the config file (replacing the device_token line).
    pub fn store_token(path: &Path, token: &str) -> Result<()> {
        let text = std::fs::read_to_string(path)?;
        let mut found = false;
        let mut out: Vec<String> = text
            .lines()
            .map(|l| {
                if l.trim_start().starts_with("device_token") {
                    found = true;
                    format!("device_token = \"{token}\"")
                } else {
                    l.to_string()
                }
            })
            .collect();
        if !found {
            out.insert(1, format!("device_token = \"{token}\""));
        }
        std::fs::write(path, out.join("\n") + "\n")?;
        Ok(())
    }

    pub fn has_token(&self) -> bool {
        self.device_token.starts_with("rcd_") && !self.device_token.contains("paste")
    }

    pub fn validate(&self) -> Result<()> {
        if !(self.server_url.starts_with("https://") || self.server_url.starts_with("http://")) {
            bail!("server_url must start with https:// (or http:// on a trusted LAN)");
        }
        if !self.has_token() && self.enroll_key.as_deref().is_none_or(str::is_empty) {
            bail!("device_token is not set: add this machine in the admin and paste its token (or set enroll_key)");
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
        format!("{}/api/ingest/whip", self.server())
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
    /// Layers to encode, lowest first (LiveKit rids h/f): the full layer (`output_size`, up to 1080p) and, when it is
    /// larger than that, a 720p layer. No smaller layer: below 720p screen text is unreadable.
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
        if short > 800.0 {
            let (hw, hh) = scaled(720.0);
            out.push(Layer { rid: "h", width: hw, height: hh, kbps: (self.bitrate_kbps * 40 / 100).max(600) });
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
    fn template_needs_a_token_or_an_enroll_key() {
        assert!(Config::parse(TEMPLATE).is_err());
        assert!(Config::parse(&TEMPLATE.replace("# enroll_key = \"\"", "enroll_key = \"k\"")).is_ok());
        let cfg = Config::parse(&filled()).unwrap();
        assert_eq!(cfg.whip_url(), "https://cast.example.org/api/ingest/whip");
        assert_eq!(cfg.qr_corner, Corner::BottomRight);
    }

    #[test]
    fn two_layers_for_a_portrait_wall() {
        let cfg = Config::parse(&filled()).unwrap();
        let l = cfg.layers(1080, 1920);
        assert_eq!(l.iter().map(|x| x.rid).collect::<Vec<_>>(), vec!["h", "f"]);
        assert_eq!((l[0].width, l[0].height, l[0].kbps), (720, 1280, 2400));
        assert_eq!((l[1].width, l[1].height, l[1].kbps), (1080, 1920, 6000));
        // A 720p source (or smaller) is sent as one layer.
        assert_eq!(cfg.layers(1280, 720).len(), 1);
        let mut single = cfg.clone();
        single.simulcast = false;
        assert_eq!(single.layers(1080, 1920).len(), 1);
    }

    #[test]
    fn old_default_bitrate_is_upgraded() {
        let old = filled().replace("bitrate_kbps = 6000", "bitrate_kbps = 3000");
        assert_eq!(Config::parse(&old).unwrap().bitrate_kbps, 6000);
        let custom = filled().replace("bitrate_kbps = 6000", "bitrate_kbps = 4000");
        assert_eq!(Config::parse(&custom).unwrap().bitrate_kbps, 4000);
        let unset = filled().replace("bitrate_kbps = 6000\n", "");
        assert_eq!(Config::parse(&unset).unwrap().bitrate_kbps, 6000);
    }

    #[test]
    fn output_size_is_even_and_capped() {
        let cfg = Config::parse(&filled()).unwrap();
        assert_eq!(cfg.output_size(1080, 1920), (1080, 1920));
        assert_eq!(cfg.output_size(2160, 3840), (1080, 1920));
        assert_eq!(cfg.output_size(1365, 767), (1364, 766));
    }

    #[test]
    fn stores_an_enrolled_token() {
        let dir = std::env::temp_dir().join(format!("roomcast-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("sender.toml");
        std::fs::write(&p, TEMPLATE.replace("# enroll_key = \"\"", "enroll_key = \"k\"")).unwrap();
        Config::store_token(&p, "rcd_abcdefghijklmnopqrstuvwxyz0123").unwrap();
        assert!(Config::load(&p).unwrap().has_token());
        let _ = std::fs::remove_dir_all(dir);
    }
}
