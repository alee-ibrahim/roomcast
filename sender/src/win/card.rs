//! The QR card: QR code, machine name, the short link and the PIN in large text, painted with GDI into the
//! "Show QR code" window (any size, also full screen).

use windows::Win32::Foundation::{COLORREF, RECT};
use windows::Win32::Graphics::Gdi::*;
use windows::core::{PCWSTR, w};

/// What the card shows.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CardInfo {
    /// Machine (channel) name
    pub name: String,
    /// What the QR encodes: the full link with the PIN in it
    pub url: String,
    /// The short link people type (no scheme, no PIN), e.g. "screen.example.org/s/lounge"
    pub short: String,
    /// PIN to enter on the short link (None when the server has access control off)
    pub pin: Option<String>,
    /// When the PIN changes (it rolls every minute), Unix ms; drawn as a countdown ring next to the PIN
    pub changes_at_ms: Option<i64>,
}

impl CardInfo {
    /// From the server's QR info: `base` is the link without the PIN when the server sends it.
    pub fn new(name: &str, url: &str, base: Option<&str>, pin: Option<&str>) -> Self {
        let strip = |s: &str| s.trim_start_matches("https://").trim_start_matches("http://").to_string();
        let short = match (base, pin) {
            (Some(b), _) => strip(b),
            // Older servers: the link is <base>/<pin>.
            (None, Some(p)) => strip(url.strip_suffix(&format!("/{p}")).unwrap_or(url)),
            (None, None) => strip(url),
        };
        Self { name: name.to_string(), url: url.to_string(), short, pin: pin.map(str::to_string), changes_at_ms: None }
    }

    /// With the time the rolling PIN changes (server time + seconds left), for the countdown ring.
    pub fn with_changes_at(mut self, changes_at_ms: Option<i64>) -> Self {
        self.changes_at_ms = changes_at_ms;
        self
    }

    /// Seconds until the PIN changes (0..=60), if it rolls.
    pub fn seconds_left(&self, now_ms: i64) -> Option<i64> {
        self.changes_at_ms.map(|t| ((t - now_ms + 999) / 1000).clamp(0, 60))
    }
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Countdown ring: the arc that is left of the minute, clockwise from the top, with the seconds in the middle.
fn ring(hdc: HDC, cx: i32, cy: i32, r: i32, seconds: i64) {
    unsafe {
        let thick = (r / 5).max(2);
        let old_brush = SelectObject(hdc, GetStockObject(NULL_BRUSH));
        let track = CreatePen(PS_SOLID, thick, rgb(PIN_BG));
        let old_pen = SelectObject(hdc, track.into());
        let _ = Ellipse(hdc, cx - r, cy - r, cx + r, cy + r);
        let frac = seconds as f64 / 60.0;
        let arc = CreatePen(PS_SOLID, thick, rgb(MUTED));
        SelectObject(hdc, arc.into());
        if frac >= 0.999 {
            let _ = Ellipse(hdc, cx - r, cy - r, cx + r, cy + r);
        } else if frac > 0.0 {
            SetArcDirection(hdc, AD_CLOCKWISE);
            let a = frac * std::f64::consts::TAU;
            let (ex, ey) = (cx + (f64::from(r) * a.sin()) as i32, cy - (f64::from(r) * a.cos()) as i32);
            let _ = Arc(hdc, cx - r, cy - r, cx + r, cy + r, cx, cy - r, ex, ey);
        }
        SelectObject(hdc, old_pen);
        SelectObject(hdc, old_brush);
        let _ = DeleteObject(track.into());
        let _ = DeleteObject(arc.into());
    }
    let h = r * 9 / 10;
    text(hdc, &seconds.to_string(), cx - r, cy - h / 2, r * 2, h, FW_SEMIBOLD.0 as i32, w!("Segoe UI"), MUTED, true);
}

const BG: u32 = 0x0f172a; // slate-900
const FG: u32 = 0xffffff;
const MUTED: u32 = 0x94a3b8; // slate-400
const PIN_BG: u32 = 0x1e293b; // slate-800

/// RGB (0xRRGGBB) -> COLORREF (0x00BBGGRR).
fn rgb(c: u32) -> COLORREF {
    COLORREF(((c & 0xff) << 16) | (c & 0xff00) | ((c >> 16) & 0xff))
}

fn font(height: i32, weight: i32, face: PCWSTR) -> HFONT {
    unsafe {
        CreateFontW(
            height,
            0,
            0,
            0,
            weight,
            0,
            0,
            0,
            DEFAULT_CHARSET,
            OUT_DEFAULT_PRECIS,
            CLIP_DEFAULT_PRECIS,
            ANTIALIASED_QUALITY,
            (DEFAULT_PITCH.0 | FF_SWISS.0) as u32,
            face,
        )
    }
}

/// Draws one line of text, shrinking the font until it fits `max_w`. Returns the height used.
#[allow(clippy::too_many_arguments)]
fn text(
    hdc: HDC,
    s: &str,
    x: i32,
    y: i32,
    max_w: i32,
    height: i32,
    weight: i32,
    face: PCWSTR,
    color: u32,
    center: bool,
) -> i32 {
    if s.is_empty() || max_w <= 0 {
        return 0;
    }
    let wide: Vec<u16> = s.encode_utf16().collect();
    unsafe {
        let mut h = height;
        let mut f = font(h, weight, face);
        let mut old = SelectObject(hdc, f.into());
        let mut ext = windows::Win32::Foundation::SIZE::default();
        if GetTextExtentPoint32W(hdc, &wide, &mut ext).as_bool() && ext.cx > max_w {
            SelectObject(hdc, old);
            let _ = DeleteObject(f.into());
            h = ((i64::from(h) * i64::from(max_w)) / i64::from(ext.cx).max(1)).max(8) as i32;
            f = font(h, weight, face);
            old = SelectObject(hdc, f.into());
        }
        SetBkMode(hdc, TRANSPARENT);
        SetTextColor(hdc, rgb(color));
        let mut buf = wide.clone();
        let mut r = RECT { left: x, top: y, right: x + max_w, bottom: y + h * 2 };
        let align = if center { DT_CENTER } else { DT_LEFT };
        DrawTextW(hdc, &mut buf, &mut r, align | DT_TOP | DT_SINGLELINE | DT_NOPREFIX);
        SelectObject(hdc, old);
        let _ = DeleteObject(f.into());
        h
    }
}

fn fill(hdc: HDC, r: RECT, color: u32) {
    unsafe {
        let b = CreateSolidBrush(rgb(color));
        FillRect(hdc, &r, b);
        let _ = DeleteObject(b.into());
    }
}

fn round_rect(hdc: HDC, r: RECT, radius: i32, color: u32) {
    unsafe {
        let b = CreateSolidBrush(rgb(color));
        let old_b = SelectObject(hdc, b.into());
        let old_p = SelectObject(hdc, GetStockObject(NULL_PEN));
        let _ = RoundRect(hdc, r.left, r.top, r.right + 1, r.bottom + 1, radius, radius);
        SelectObject(hdc, old_b);
        SelectObject(hdc, old_p);
        let _ = DeleteObject(b.into());
    }
}

/// QR modules (dark = true) and the side length in modules.
fn qr_modules(url: &str) -> Option<(Vec<bool>, usize)> {
    let code = qrcode::QrCode::with_error_correction_level(url.as_bytes(), qrcode::EcLevel::M).ok()?;
    let width = code.width();
    Some((code.to_colors().into_iter().map(|c| c == qrcode::Color::Dark).collect(), width))
}

/// White rounded tile with the QR inside (4-module quiet zone), `size` px square at (x, y).
fn draw_qr(hdc: HDC, url: &str, x: i32, y: i32, size: i32) {
    let Some((modules, width)) = qr_modules(url) else { return };
    round_rect(hdc, RECT { left: x, top: y, right: x + size, bottom: y + size }, size / 14, 0xffffff);
    let cells = (width + 8) as i32;
    let cell = (size / cells).max(1);
    let offset_x = x + (size - cell * width as i32) / 2;
    let offset_y = y + (size - cell * width as i32) / 2;
    unsafe {
        let black = CreateSolidBrush(rgb(0x000000));
        for my in 0..width {
            for mx in 0..width {
                if modules[my * width + mx] {
                    let r = RECT {
                        left: offset_x + mx as i32 * cell,
                        top: offset_y + my as i32 * cell,
                        right: offset_x + (mx as i32 + 1) * cell,
                        bottom: offset_y + (my as i32 + 1) * cell,
                    };
                    FillRect(hdc, &r, black);
                }
            }
        }
        let _ = DeleteObject(black.into());
    }
}

/// Paints the card into `w`×`h` px of `hdc`. Landscape: QR left, text right. Portrait: QR above the text.
pub fn paint(hdc: HDC, w: i32, h: i32, info: &CardInfo) {
    fill(hdc, RECT { left: 0, top: 0, right: w, bottom: h }, BG);
    if w < 40 || h < 40 {
        return;
    }
    let landscape = w * 10 >= h * 12;
    let unit = w.min(h); // scale for everything
    let ui = w!("Segoe UI");
    let ui_semibold = FW_SEMIBOLD.0 as i32;
    let mono = w!("Consolas");
    let pin_text: String =
        info.pin.as_deref().map(|p| p.chars().map(String::from).collect::<Vec<_>>().join(" ")).unwrap_or_default();

    // Text block heights (relative to `unit`)
    let kicker_h = unit * 32 / 1000;
    let name_h = unit * 72 / 1000;
    let line_h = unit * 34 / 1000;
    let link_h = unit * 44 / 1000;
    let pin_h = unit * 120 / 1000;

    let draw_text = |x: i32, y0: i32, tw: i32, center: bool| {
        let mut y = y0;
        y += text(hdc, "WATCH THIS SCREEN ON YOUR PHONE", x, y, tw, kicker_h, ui_semibold, ui, MUTED, center);
        y += kicker_h / 2;
        y += text(hdc, &info.name, x, y, tw, name_h, FW_BOLD.0 as i32, ui, FG, center);
        y += name_h * 6 / 10;
        y += text(
            hdc,
            "Scan the QR code with your camera, or open",
            x,
            y,
            tw,
            line_h,
            FW_NORMAL.0 as i32,
            ui,
            MUTED,
            center,
        );
        y += line_h / 3;
        y += text(hdc, &info.short, x, y, tw, link_h, ui_semibold, mono, FG, center);
        if info.pin.is_some() {
            y += link_h * 7 / 10;
            y += text(hdc, "and enter the PIN", x, y, tw, line_h, FW_NORMAL.0 as i32, ui, MUTED, center);
            y += line_h / 2;
            let pad = pin_h / 4;
            let left = info.seconds_left(now_ms());
            // Room for the countdown ring right of the PIN box when the PIN rolls.
            let ring_r = (pin_h + pad * 2) * 4 / 10;
            let ring_w = if left.is_some() { ring_r * 2 + pad * 2 } else { 0 };
            let pw = (tw - ring_w).min(pin_h * 4);
            let px = if center { x + (tw - pw - ring_w) / 2 } else { x };
            round_rect(hdc, RECT { left: px, top: y, right: px + pw, bottom: y + pin_h + pad * 2 }, pin_h / 3, PIN_BG);
            text(hdc, &pin_text, px + pad, y + pad, pw - pad * 2, pin_h, FW_BOLD.0 as i32, mono, FG, true);
            if let Some(s) = left {
                ring(hdc, px + pw + pad + ring_r, y + pad + pin_h / 2, ring_r, s);
            }
            y += pin_h + pad * 2;
            if let Some(s) = left {
                y += line_h / 2;
                let note = if s > 0 {
                    format!("Expires in {s} s · a new PIN every minute")
                } else {
                    "New PIN…".to_string()
                };
                y += text(hdc, &note, x, y, tw, line_h, FW_NORMAL.0 as i32, ui, MUTED, center);
            }
        }
        y - y0
    };

    if landscape {
        let margin = unit / 10;
        let qr = (h - margin * 2).min(w * 42 / 100);
        let gap = unit / 12;
        let tw = (w - margin * 2 - qr - gap).min(unit * 13 / 10);
        let total = qr + gap + tw;
        let x0 = (w - total) / 2;
        draw_qr(hdc, &info.url, x0, (h - qr) / 2, qr);
        // Measure the text block by drawing it off-screen first is not possible with GDI; estimate its height.
        let est = kicker_h * 3 / 2
            + name_h * 16 / 10
            + line_h * 4 / 3
            + link_h
            + if info.pin.is_some() { link_h * 7 / 10 + line_h * 3 / 2 + pin_h * 3 / 2 } else { 0 }
            + if info.changes_at_ms.is_some() { line_h * 3 / 2 } else { 0 };
        draw_text(x0 + qr + gap, (h - est) / 2, tw, false);
    } else {
        let margin = unit / 12;
        let qr = (w - margin * 2).min(h * 45 / 100);
        let est = kicker_h * 3 / 2
            + name_h * 16 / 10
            + line_h * 4 / 3
            + link_h
            + if info.pin.is_some() { link_h * 7 / 10 + line_h * 3 / 2 + pin_h * 3 / 2 } else { 0 }
            + if info.changes_at_ms.is_some() { line_h * 3 / 2 } else { 0 };
        let gap = unit / 14;
        let y0 = ((h - qr - gap - est) / 2).max(margin / 2);
        draw_qr(hdc, &info.url, (w - qr) / 2, y0, qr);
        draw_text(margin, y0 + qr + gap, w - margin * 2, true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::{Context, Result, anyhow};
    use std::path::Path;

    /// Renders the card to top-down BGRA pixels.
    fn render(w: i32, h: i32, info: &CardInfo) -> Result<Vec<u8>> {
        unsafe {
            let screen = GetDC(None);
            let dc = CreateCompatibleDC(Some(screen));
            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w,
                    biHeight: -h,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
            let bmp = CreateDIBSection(Some(dc), &bmi, DIB_RGB_COLORS, &mut bits, None, 0);
            ReleaseDC(None, screen);
            let bmp = match bmp {
                Ok(b) if !bits.is_null() => b,
                _ => {
                    let _ = DeleteDC(dc);
                    return Err(anyhow!("cannot create a {w}x{h} bitmap"));
                }
            };
            let old = SelectObject(dc, bmp.into());
            paint(dc, w, h, info);
            let _ = GdiFlush();
            let len = (w as usize) * (h as usize) * 4;
            let px = std::slice::from_raw_parts(bits as *const u8, len).to_vec();
            SelectObject(dc, old);
            let _ = DeleteObject(bmp.into());
            let _ = DeleteDC(dc);
            Ok(px)
        }
    }

    /// Writes top-down BGRA pixels as an RGB PNG.
    fn write_png(path: &Path, w: u32, h: u32, bgra: &[u8]) -> Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let file = std::fs::File::create(path).with_context(|| format!("cannot write {}", path.display()))?;
        let mut enc = png::Encoder::new(std::io::BufWriter::new(file), w, h);
        enc.set_color(png::ColorType::Rgb);
        enc.set_depth(png::BitDepth::Eight);
        enc.set_compression(png::Compression::Fast);
        let mut writer = enc.write_header()?;
        let rgb: Vec<u8> = bgra.chunks_exact(4).flat_map(|p| [p[2], p[1], p[0]]).collect();
        writer.write_image_data(&rgb)?;
        writer.finish()?;
        Ok(())
    }

    fn sample() -> CardInfo {
        CardInfo::new(
            "Main Hall LED wall",
            "https://screen.example.org/s/main-hall/7KPH",
            Some("https://screen.example.org/s/main-hall"),
            Some("7KPH"),
        )
        // Rolling PIN: 42 s left on the countdown ring.
        .with_changes_at(Some(now_ms() + 41_500))
    }

    #[test]
    fn seconds_left_on_the_rolling_pin() {
        let i = CardInfo::new("x", "https://a.example/s/hall/7KPH", None, Some("7KPH")).with_changes_at(Some(60_000));
        assert_eq!(i.seconds_left(0), Some(60));
        assert_eq!(i.seconds_left(18_500), Some(42));
        assert_eq!(i.seconds_left(59_999), Some(1));
        assert_eq!(i.seconds_left(61_000), Some(0));
        assert_eq!(CardInfo::new("x", "u", None, Some("7KPH")).seconds_left(0), None);
    }

    #[test]
    fn short_link_without_scheme_or_pin() {
        assert_eq!(sample().short, "screen.example.org/s/main-hall");
        let old = CardInfo::new("x", "https://a.example/s/hall/7KPH", None, Some("7KPH"));
        assert_eq!(old.short, "a.example/s/hall");
        let open = CardInfo::new("x", "https://a.example/s/hall", None, None);
        assert_eq!(open.short, "a.example/s/hall");
    }

    /// Renders the window at several sizes (full screen on common screens too) into target/cards/*.png (CI uploads
    /// them for review).
    #[test]
    fn renders_cards() {
        let out = Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join("cards");
        let long_name = CardInfo { name: "Conference Room B (east wing) presentation laptop".into(), ..sample() };
        let open = CardInfo::new("Lobby", "https://screen.example.org/s/lobby", None, None);
        for (file, w, h, info) in [
            ("fullscreen-1920x1080.png", 1920, 1080, sample()),
            ("fullscreen-3840x2160.png", 3840, 2160, sample()),
            ("fullscreen-1366x768.png", 1366, 768, sample()),
            ("fullscreen-1080x1920-portrait.png", 1080, 1920, sample()),
            ("fullscreen-2560x1080-ultrawide.png", 2560, 1080, long_name),
            ("fullscreen-1920x1080-no-pin.png", 1920, 1080, open),
            ("window-960x600.png", 960, 600, sample()),
            ("window-480x640.png", 480, 640, sample()),
        ] {
            let px = render(w, h, &info).unwrap();
            assert_eq!(px.len(), (w * h * 4) as usize);
            // Something was drawn besides the background (the QR tile is white).
            assert!(px.chunks_exact(4).any(|p| p[0] == 0xff && p[1] == 0xff && p[2] == 0xff));
            write_png(&out.join(file), w as u32, h as u32, &px).unwrap();
        }
    }
}
