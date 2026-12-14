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
    /// Display that Start sharing (and auto-start) shares: 1, 2, ... as numbered in Windows; 0 = primary. The screen
    /// pinned in the admin (by stable id) takes precedence.
    #[serde(default)]
    pub display: u32,
    /// Ignored since 0.1.8: presenters always follow a running slideshow to its screen (kept so older configs load)
    #[serde(default = "yes")]
    pub follow_slideshow: bool,
    /// Part of that display to capture, in its pixels (Start sharing / "Part of …" in the tray)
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
    /// Ignored since 0.1.8 (the on-screen QR overlay was replaced by the QR window); kept so
    /// older configs load
    #[serde(default = "yes")]
    pub qr_overlay: bool,
    #[serde(default)]
    pub qr_corner: Corner,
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
    /// Room the tray shares to (code), when not the machine's own room; set by the tray, never in the file
    #[serde(skip)]
    pub share_room: Option<String>,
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

# Start sharing (and auto-start) shares this display (1, 2, ... as numbered in Windows settings; 0 = primary),
# optionally a part of it; a screen pinned on the machine's admin page wins. The tray can also share any screen or
# window. Without a pinned screen the share follows a PowerPoint slideshow to its screen while it runs.
display = 0
# region = { x = 0, y = 0, width = 1080, height = 1920 }

# Quality: top layer size (0 = captured size, long side at most 1920), frame rate, bitrate; simulcast adds a 720p
# layer (~40 % of the bitrate) for phones that cannot take the full picture. Two layers, nothing smaller: screen text
# stays readable. simulcast = false sends the full layer only.
width = 0
height = 0
fps = 30
bitrate_kbps = 6000
simulcast = true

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

    /// WHIP endpoint; with a room to share to other than the machine's own: `?room=<code>`.
    pub fn whip_url(&self) -> String {
        match &self.share_room {
            Some(r) => format!("{}/api/ingest/whip?room={r}", self.server()),
            None => format!("{}/api/ingest/whip", self.server()),
        }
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
            out.push(Layer { rid: "h", width: hw, height: hh, kbps: (self.bitrate_kbps * 20 / 100).max(600) });
        }
        out.push(full);
        out
    }
}

/// What the first-run setup window was given: an enrol link from the admin (server + enrolment key), or a server
/// address plus a machine token.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Setup {
    pub server_url: String,
    pub device_token: Option<String>,
    pub enroll_key: Option<String>,
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = |c: u8| (c as char).to_digit(16);
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Parses the setup window's fields. `link`: `https://host/enroll#k=<key>` (or `?k=`), or `https://host`.
/// `token`: a machine token (`rcd_...`), needed when the link has no key.
pub fn parse_setup(link: &str, token: &str) -> Result<Setup> {
    let link = link.trim();
    let token = token.trim();
    let Some((scheme, rest)) = link.split_once("://").filter(|(s, _)| *s == "https" || *s == "http") else {
        bail!("Paste the enrol link from the admin (it starts with https://)");
    };
    let cut = rest.find(['#', '?']).unwrap_or(rest.len());
    let (addr, tail) = rest.split_at(cut);
    let key = tail
        .trim_start_matches(['#', '?'])
        .split('&')
        .find_map(|kv| kv.strip_prefix("k="))
        .map(percent_decode)
        .filter(|k| !k.is_empty());
    let addr = addr.trim_end_matches('/');
    let addr = addr.strip_suffix("/enroll").unwrap_or(addr).trim_end_matches('/');
    if addr.is_empty() || addr.contains(char::is_whitespace) {
        bail!("That is not a server address");
    }
    let server_url = format!("{scheme}://{addr}");
    if key.is_some() {
        return Ok(Setup { server_url, device_token: None, enroll_key: key });
    }
    if token.starts_with("rcd_") && token.len() >= 20 {
        return Ok(Setup { server_url, device_token: Some(token.to_string()), enroll_key: None });
    }
    bail!("This link has no enrolment key: use the enrol link from the admin (Machines), or paste a machine token")
}

impl Setup {
    /// sender.toml for this setup: the template with the server and the token or enrolment key filled in.
    pub fn config_text(&self, name: Option<&str>) -> String {
        let q = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
        let mut t = TEMPLATE
            .replace("server_url = \"https://cast.example.org\"", &format!("server_url = \"{}\"", q(&self.server_url)));
        if let Some(tok) = &self.device_token {
            t = t.replace("device_token = \"rcd_paste_the_token_here\"", &format!("device_token = \"{}\"", q(tok)));
        }
        if let Some(k) = &self.enroll_key {
            t = t.replace("# enroll_key = \"\"", &format!("enroll_key = \"{}\"", q(k)));
        }
        if let Some(n) = name.map(str::trim).filter(|n| !n.is_empty()) {
            t = t.replace("# name = \"Room 3 laptop\"", &format!("name = \"{}\"", q(n)));
        }
        t
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn setup_from_an_enrol_link_or_a_token() {
        let s = parse_setup(" https://screen.example.org/enroll#k=abc%2Bdef0123456789 ", "").unwrap();
        assert_eq!(s.server_url, "https://screen.example.org");
        assert_eq!(s.enroll_key.as_deref(), Some("abc+def0123456789"));
        let cfg = Config::parse(&s.config_text(Some("Hall PC"))).unwrap();
        assert_eq!(cfg.server(), "https://screen.example.org");
        assert_eq!(cfg.enroll_key.as_deref(), Some("abc+def0123456789"));
        assert_eq!(cfg.name.as_deref(), Some("Hall PC"));

        let s = parse_setup("https://cast.example.org/sub/enroll?k=key1234567890abcd", "").unwrap();
        assert_eq!(s.server_url, "https://cast.example.org/sub");

        let s = parse_setup("https://cast.example.org/", "rcd_abcdefghijklmnopqrstuvwxyz0123").unwrap();
        assert_eq!(s.device_token.as_deref(), Some("rcd_abcdefghijklmnopqrstuvwxyz0123"));
        assert!(Config::parse(&s.config_text(None)).unwrap().has_token());

        assert!(parse_setup("https://cast.example.org", "").is_err());
        assert!(parse_setup("cast.example.org/enroll#k=x", "").is_err());
    }

    fn filled() -> String {
        TEMPLATE.replace("rcd_paste_the_token_here", "rcd_abcdefghijklmnopqrstuvwxyz0123")
    }

    #[test]
    fn template_needs_a_token_or_an_enroll_key() {
        assert!(Config::parse(TEMPLATE).is_err());
        assert!(Config::parse(&TEMPLATE.replace("# enroll_key = \"\"", "enroll_key = \"k\"")).is_ok());
        let cfg = Config::parse(&filled()).unwrap();
        assert_eq!(cfg.whip_url(), "https://cast.example.org/api/ingest/whip");
        let to = Config { share_room: Some("main-hall".into()), ..cfg.clone() };
        assert_eq!(to.whip_url(), "https://cast.example.org/api/ingest/whip?room=main-hall");
    }

    #[test]
    fn two_layers_for_a_portrait_wall() {
        let cfg = Config::parse(&filled()).unwrap();
        let l = cfg.layers(1080, 1920);
        assert_eq!(l.iter().map(|x| x.rid).collect::<Vec<_>>(), vec!["h", "f"]);
        assert_eq!((l[0].width, l[0].height, l[0].kbps), (720, 1280, 1200));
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
