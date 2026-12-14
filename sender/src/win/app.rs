//! Tray app, the main UI. One Win32 message loop (tray, LIVE pill, QR window) and worker threads for streaming,
//! heartbeat and updates. Every machine works the same: Start sharing (the pinned screen, or the config's display) or
//! pick a screen / window, Stop sharing, LIVE indicator with the viewer count. Without a screen pinned in the admin the
//! shared screen follows a PowerPoint slideshow while it runs. "Start sharing automatically when Windows starts" (per
//! machine, tray and admin) is for PCs that always show their screen, such as an LED wall PC.
//!
//! Also: "Show QR code" (a normal window), "Copy viewer link", new link / disconnect everyone,
//! Windows notifications for key events. Left-click on the icon opens the QR window (or the setup on first run).

use super::card::CardInfo;
use super::displays::{self, AppWindow};
use super::overlay::{self, LivePill, PatternOverlay};
use super::pipeline::{self, Shared, Status, Target};
use super::qrwindow::{self, QrWindow};
use super::{notify, setup, system};
use crate::api::{self, DeviceConfig, VERSION};
use crate::config::{self, Config};
use crate::screens::{self, Choice, Screen};
use crate::updater::{self, Staged};
use anyhow::{Result, anyhow};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use tray_icon::menu::{
    CheckMenuItem, Icon as MenuIcon, IconMenuItem, Menu, MenuEvent, MenuId, MenuItem, PredefinedMenuItem, Submenu,
};
use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use windows::Win32::Foundation::RECT;
use windows::Win32::Media::MediaFoundation::{MF_VERSION, MFSTARTUP_FULL, MFStartup};
use windows::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, GetMessageW, MSG, PostQuitMessage, SetTimer, TranslateMessage, WM_TIMER,
};

#[derive(Default)]
struct Remote {
    device: Option<DeviceConfig>,
    at: Option<Instant>,
    error: Option<String>,
}

impl Remote {
    fn fresh(&self) -> Option<&DeviceConfig> {
        self.device.as_ref().filter(|_| self.at.is_some_and(|t| t.elapsed() < Duration::from_secs(60)))
    }
}

struct Stream {
    target: Target,
    /// room it shares to (None = the machine's own)
    room: Option<String>,
    stop: Arc<AtomicBool>,
    handle: JoinHandle<()>,
}

fn start_stream(cfg: &Config, target: Target, shared: &Arc<Shared>) -> Stream {
    let stop = Arc::new(AtomicBool::new(false));
    let (c, t, s, st) = (cfg.clone(), target.clone(), shared.clone(), stop.clone());
    let handle = std::thread::Builder::new()
        .name("pipeline".into())
        .spawn(move || pipeline::run(c, t, s, st))
        .expect("spawn pipeline");
    Stream { target, room: cfg.share_room.clone(), stop, handle }
}

fn stop_stream(stream: Option<Stream>) {
    if let Some(s) = stream {
        s.stop.store(true, Ordering::Relaxed);
        let _ = s.handle.join();
    }
}

/// Runs a tray action on the server in the background (the tray never waits on the network); the next heartbeat
/// brings the new code / viewer count.
fn server_action(cfg: Config, action: &'static str, body: serde_json::Value) {
    let _ = std::thread::Builder::new().name(format!("action-{action}")).spawn(move || {
        if let Err(e) = api::device_action(&api::agent(), &cfg, action, &body) {
            tracing::warn!("{action} failed: {e:#}");
        }
    });
}

/// What to share.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Share {
    /// The screen pinned in the admin, else the config's `display` (Start sharing, auto-start)
    Default,
    /// A screen or window picked in the tray
    Pick(Target),
}

/// Last auto-start setting the server gave us, so the PC starts sharing at boot before the first heartbeat. Machines
/// that were always-on before 0.1.9 cached mode "auto".
fn cached_auto_start() -> bool {
    std::fs::read_to_string(config::dir().join("auto-start"))
        .or_else(|_| std::fs::read_to_string(config::dir().join("mode")))
        .is_ok_and(|s| matches!(s.trim(), "1" | "auto"))
}

fn cache_auto_start(on: bool) {
    let _ = std::fs::write(config::dir().join("auto-start"), if on { "1" } else { "0" });
}

/// Sharing survives an update restart: what was shared is written before applying and read once by the new version.
fn save_resume(share: &Option<Share>) {
    let text = match share {
        Some(Share::Default) => "default".to_string(),
        Some(Share::Pick(Target::Display { id, name, use_region })) => format!("display\n{id}\n{name}\n{use_region}"),
        _ => return,
    };
    let _ = std::fs::write(config::dir().join("resume-share"), text);
}

fn take_resume() -> Option<Share> {
    let path = config::dir().join("resume-share");
    let text = std::fs::read_to_string(&path).ok()?;
    let _ = std::fs::remove_file(&path);
    let mut lines = text.lines();
    match lines.next()? {
        "default" => Some(Share::Default),
        "display" => {
            let (id, name) = (lines.next()?.to_string(), lines.next()?.to_string());
            Some(Share::Pick(Target::Display { id, name, use_region: lines.next() == Some("true") }))
        }
        _ => None,
    }
}

/// Tray icon: dark tile, white screen outline, status dot.
fn icon(dot: [u8; 3]) -> Option<Icon> {
    const N: usize = 32;
    let mut px = vec![0u8; N * N * 4];
    let mut put = |x: usize, y: usize, c: [u8; 4]| {
        let o = (y * N + x) * 4;
        px[o..o + 4].copy_from_slice(&c);
    };
    for y in 0..N {
        for x in 0..N {
            let corner = (x < 3 || x > N - 4) && (y < 3 || y > N - 4);
            if !corner {
                put(x, y, [23, 23, 23, 255]);
            }
            let outline =
                (6..=25).contains(&x) && (7..=20).contains(&y) && !((8..=23).contains(&x) && (9..=18).contains(&y));
            if outline {
                put(x, y, [255, 255, 255, 255]);
            }
            let (dx, dy) = (x as i32 - 24, y as i32 - 24);
            if dx * dx + dy * dy <= 30 {
                put(x, y, [dot[0], dot[1], dot[2], 255]);
            }
        }
    }
    Icon::from_rgba(px, N as u32, N as u32).ok()
}

/// Small menu icons (16 px), drawn in code.
#[derive(Clone, Copy)]
enum Glyph {
    Dot([u8; 3]),
    Stop,
    Qr,
    Copy,
}

fn glyph(g: Glyph) -> Option<MenuIcon> {
    const N: usize = 16;
    let mut px = vec![0u8; N * N * 4];
    let grey = [100, 116, 139, 255];
    let mut put = |x: usize, y: usize, c: [u8; 4]| {
        if x < N && y < N {
            let o = (y * N + x) * 4;
            px[o..o + 4].copy_from_slice(&c);
        }
    };
    match g {
        Glyph::Dot(c) => {
            for y in 0..N {
                for x in 0..N {
                    let (dx, dy) = (x as i32 * 2 - 15, y as i32 * 2 - 15);
                    if dx * dx + dy * dy <= 100 {
                        put(x, y, [c[0], c[1], c[2], 255]);
                    }
                }
            }
        }
        Glyph::Stop => {
            for y in 3..13 {
                for x in 3..13 {
                    put(x, y, [220, 38, 38, 255]);
                }
            }
        }
        Glyph::Qr => {
            // Three finder squares and a few modules.
            for (ox, oy) in [(1, 1), (10, 1), (1, 10)] {
                for y in 0..5 {
                    for x in 0..5 {
                        if x == 0 || y == 0 || x == 4 || y == 4 || (x == 2 && y == 2) {
                            put(ox + x, oy + y, grey);
                        }
                    }
                }
            }
            for (x, y) in [(10, 10), (12, 10), (14, 12), (10, 13), (12, 14), (14, 14), (8, 8), (7, 3), (3, 7)] {
                put(x, y, grey);
                put(x + 1, y, grey);
            }
        }
        Glyph::Copy => {
            for i in 0..10 {
                for (x, y) in [(5 + i, 1), (5 + i, 10), (5, 1 + i), (14, 1 + i)] {
                    put(x, y, grey);
                }
                for (x, y) in [(1 + i, 5), (1 + i, 14), (1, 5 + i), (10, 5 + i)] {
                    put(x, y, grey);
                }
            }
        }
    }
    MenuIcon::from_rgba(px, N as u32, N as u32).ok()
}

/// Screen area being shared (for the LIVE pill and the measurement pattern).
fn shared_area(cfg: &Config, target: &Target) -> Option<RECT> {
    match target {
        Target::Display { id, use_region, .. } => {
            let d = displays::find_id(id)?;
            Some(overlay::capture_rect(d.rect, if *use_region { cfg.region } else { None }))
        }
        Target::Window { hwnd, .. } => overlay::window_rect(*hwnd),
    }
}

fn try_enroll(cfg_path: &Path) -> Result<Option<Config>> {
    let cfg = Config::load(cfg_path)?;
    if cfg.has_token() {
        return Ok(Some(cfg));
    }
    let key = cfg.enroll_key.clone().unwrap_or_default();
    let name = cfg.name.clone().or_else(|| std::env::var("COMPUTERNAME").ok()).unwrap_or_else(|| "Windows PC".into());
    let (token, code) = api::enroll(&api::agent(), cfg.server(), &key, &name)?;
    Config::store_token(cfg_path, &token)?;
    tracing::info!("enrolled as /s/{code}");
    Ok(Some(Config::load(cfg_path)?))
}

/// The setup window until the PC is enrolled (or the user cancels). The previous config is kept as sender.toml.bak.
fn run_setup(cfg_path: &Path, first_error: Option<String>) -> Option<Config> {
    let mut error = first_error;
    let mut link = String::new();
    loop {
        let (s, name) = setup::run(error.as_deref(), &link)?;
        link = s.server_url.clone();
        if cfg_path.exists() {
            let _ = std::fs::copy(cfg_path, cfg_path.with_extension("toml.bak"));
        }
        if let Some(parent) = cfg_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Err(e) = std::fs::write(cfg_path, s.config_text(Some(&name))) {
            error = Some(format!("Cannot save the settings: {e}"));
            continue;
        }
        match try_enroll(cfg_path) {
            Ok(Some(c)) => {
                notify::toast("roomcast is set up", &format!("This PC is connected to {}", c.server()));
                return Some(c);
            }
            Ok(None) => return None,
            Err(e) => {
                tracing::warn!("setup: {e:#}");
                error = Some(format!("Could not connect: {}", e.root_cause()));
            }
        }
    }
}

/// The card (QR window) for what the server says this machine's link is now.
fn card_info(d: &DeviceConfig) -> CardInfo {
    let name = d
        .share_room
        .as_ref()
        .or(d.room.as_ref())
        .map(|r| r.name.as_str())
        .or(d.publish_into.as_ref().map(|t| t.name.as_str()))
        .unwrap_or(&d.machine.name);
    CardInfo::new(name, &d.qr.url, d.qr.base.as_deref(), d.qr.code.as_deref())
}

/// Brings the QR window to the front, or opens it.
fn show_qr(window: &mut Option<QrWindow>, info: Option<&CardInfo>) {
    match window.as_ref() {
        Some(w) if w.is_open() => w.focus(),
        _ => *window = info.and_then(QrWindow::open),
    }
}

/// Menu label for a screen: "DELL U2723QE (main)".
fn screen_label(s: &Screen) -> String {
    format!("{}{}", s.name, if s.primary { " (main)" } else { "" })
}

pub fn run(updated_from: Option<String>) -> Result<()> {
    system::low_priority_and_dpi();
    let _instance = if updated_from.is_some() {
        // The previous version is still running while it waits for our health report.
        None
    } else {
        Some(system::single_instance().ok_or_else(|| anyhow!("roomcast is already running"))?)
    };
    unsafe { MFStartup(MF_VERSION, MFSTARTUP_FULL)? };
    overlay::register_classes();
    qrwindow::register_class();
    notify::init();
    let launched = Instant::now();

    // First run (no config, or no token / enrolment key yet): the setup window instead of a config file to edit.
    let cfg_path = config::path();
    let mut cfg: Option<Config> = match try_enroll(&cfg_path) {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!("{e:#}");
            let configured = Config::load(&cfg_path).is_ok();
            run_setup(&cfg_path, configured.then(|| format!("Could not connect: {}", e.root_cause())))
        }
    };
    if let (Some(c), Ok(exe)) = (&cfg, std::env::current_exe()) {
        let _ = system::set_autostart(&exe, c.autostart);
    }
    if let Some(from) = &updated_from {
        notify::toast(&format!("roomcast updated to {VERSION}"), &format!("Updated from {from}."));
    }

    // --- menu ---------------------------------------------------------------------------------------------
    let grey = [148, 163, 184];
    let status_item = IconMenuItem::new("Starting…", false, glyph(Glyph::Dot(grey)), None);
    let pin_item = MenuItem::new("", false, None);
    let share_sub = Submenu::new("Share screen", true);
    let window_sub = Submenu::new("Share a window", true);
    let start_item = MenuItem::new("Start sharing", false, None);
    let stop_item = IconMenuItem::new("Stop sharing", false, glyph(Glyph::Stop), None);
    let mut auto_start = cached_auto_start();
    let auto_start_item =
        CheckMenuItem::new("Start sharing automatically when Windows starts", false, auto_start, None);
    // "Share to" ▸ every room; the machine's own room is the default (a visiting laptop can share anywhere).
    let share_to_sub = Submenu::new("Share to", false);
    let qr_item = IconMenuItem::new("Show QR code…", true, glyph(Glyph::Qr), None);
    let copy_item = IconMenuItem::new("Copy viewer link", false, glyph(Glyph::Copy), None);
    let new_link_item = MenuItem::new("New link (disconnects everyone)", false, None);
    let disconnect_item = MenuItem::new("Disconnect everyone (same link)", false, None);
    let more_sub = Submenu::new("More", true);
    let pattern_item = CheckMenuItem::new("Measurement pattern (latency test)", true, false, None);
    let autostart_item = CheckMenuItem::new("Start with Windows", true, system::autostart_enabled(), None);
    let setup_item = MenuItem::new("Set up again (enrol link)…", true, None);
    let config_item = MenuItem::new("Open config file", true, None);
    let reload_item = MenuItem::new("Reload config", true, None);
    let log_item = MenuItem::new("Open log", true, None);
    let update_item = MenuItem::new(format!("Version {VERSION}: check for updates"), true, None);
    let quit_item = MenuItem::new("Quit", true, None);
    more_sub.append_items(&[
        &pattern_item,
        &autostart_item,
        &PredefinedMenuItem::separator(),
        &setup_item,
        &config_item,
        &reload_item,
        &log_item,
        &PredefinedMenuItem::separator(),
        &update_item,
    ])?;
    let menu = Menu::new();
    // Grouped sections: status, sharing, link, viewers, more.
    menu.append_items(&[
        &status_item,
        &pin_item,
        &PredefinedMenuItem::separator(),
        &start_item,
        &share_sub,
        &window_sub,
        &stop_item,
        &share_to_sub,
        &auto_start_item,
        &PredefinedMenuItem::separator(),
        &qr_item,
        &copy_item,
        &PredefinedMenuItem::separator(),
        &new_link_item,
        &disconnect_item,
        &PredefinedMenuItem::separator(),
        &more_sub,
        &quit_item,
    ])?;
    let tray: TrayIcon = TrayIconBuilder::new()
        .with_menu(Box::new(menu.clone()))
        .with_menu_on_left_click(false)
        .with_tooltip("roomcast")
        .with_icon(icon(grey).ok_or_else(|| anyhow!("icon"))?)
        .build()?;

    // Share targets in the submenus (rebuilt every 10 s while not sharing).
    let mut share_items: Vec<(MenuItem, Target)> = Vec::new();
    let mut window_items: Vec<(MenuItem, Target)> = Vec::new();
    let rebuild_targets = |cfg: Option<&Config>,
                           share_items: &mut Vec<(MenuItem, Target)>,
                           window_items: &mut Vec<(MenuItem, Target)>| {
        for (item, _) in share_items.drain(..) {
            let _ = share_sub.remove(&item);
        }
        for (item, _) in window_items.drain(..) {
            let _ = window_sub.remove(&item);
        }
        let list = displays::list();
        for d in &list {
            let item = MenuItem::new(screen_label(&d.screen()), true, None);
            let _ = share_sub.append(&item);
            share_items.push((item, Target::Display { id: d.id.clone(), name: d.friendly.clone(), use_region: false }));
        }
        let connected: Vec<Screen> = list.iter().map(|d| d.screen()).collect();
        if let Some(c) = cfg {
            if let (Some(r), Some(res)) = (c.region, screens::resolve(&Choice::Number(c.display), &connected)) {
                let item = MenuItem::new(
                    format!("Part of {} ({}×{}, from the config)", res.screen.name, r.width, r.height),
                    true,
                    None,
                );
                let _ = share_sub.append(&item);
                share_items.push((
                    item,
                    Target::Display { id: res.screen.id.clone(), name: res.screen.name.clone(), use_region: true },
                ));
            }
        }
        for AppWindow { hwnd, title } in displays::windows(15) {
            let short: String = title.chars().take(50).collect();
            let item = MenuItem::new(short.replace('&', "&&"), true, None);
            let _ = window_sub.append(&item);
            window_items.push((item, Target::Window { hwnd, title }));
        }
    };
    rebuild_targets(cfg.as_ref(), &mut share_items, &mut window_items);

    // --- workers --------------------------------------------------------------------------------------------
    let shared = Shared::new();
    let remote = Arc::new(Mutex::new(Remote::default()));
    let staged: Arc<Mutex<Option<Staged>>> = Arc::new(Mutex::new(None));
    let check_now = Arc::new(AtomicBool::new(true));
    let cfg_shared: Arc<Mutex<Option<Config>>> = Arc::new(Mutex::new(cfg.clone()));
    let streaming = Arc::new(AtomicBool::new(false));
    // Screens for the heartbeat: every connected screen, the one shared, fallback / following state.
    let screen_report: Arc<Mutex<serde_json::Value>> = Arc::new(Mutex::new(serde_json::Value::Null));

    // Heartbeat every 5 s: reports health (status, what is shared, CPU, GPU encode load, encode time, layers), gets
    // auto-start, rooms, link/QR, live state, viewer count and update policy. Clock sync every 10 min.
    // Room the tray shares to ("Share to"), reported so the server sends that room's QR; None = the own room.
    let share_to_shared: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    {
        let (remote, cfg_shared, shared, streaming, screen_report, share_to_shared) = (
            remote.clone(),
            cfg_shared.clone(),
            shared.clone(),
            streaming.clone(),
            screen_report.clone(),
            share_to_shared.clone(),
        );
        std::thread::Builder::new().name("heartbeat".into()).spawn(move || {
            let agent = api::agent();
            let mut metrics = super::metrics::Metrics::new();
            let mut last_sync: Option<Instant> = None;
            let mut last_frames = 0u64;
            let mut last_at = Instant::now();
            loop {
                let cfg = cfg_shared.lock().ok().and_then(|g| g.clone());
                if let Some(cfg) = cfg.filter(Config::has_token) {
                    let frames = shared.frames.load(Ordering::Relaxed);
                    let fps = (frames.saturating_sub(last_frames)) as f64 / last_at.elapsed().as_secs_f64().max(0.001);
                    last_frames = frames;
                    last_at = Instant::now();
                    let on = streaming.load(Ordering::Relaxed);
                    let status = if !on {
                        "Idle".to_string()
                    } else {
                        match shared.status.lock().map(|s| s.clone()) {
                            Ok(Status::Streaming) => "Sharing".to_string(),
                            Ok(s) => s.label(),
                            Err(_) => String::new(),
                        }
                    };
                    let layers: Vec<serde_json::Value> = if on {
                        shared
                            .layers
                            .lock()
                            .map(|l| {
                                l.iter()
                                    .map(|x| serde_json::json!({ "rid": x.rid, "width": x.width, "height": x.height, "kbps": x.kbps }))
                                    .collect()
                            })
                            .unwrap_or_default()
                    } else {
                        Vec::new()
                    };
                    let report = screen_report.lock().map(|r| r.clone()).unwrap_or_default();
                    let mut health = serde_json::json!({
                        "status": status,
                        "sharing": if on { shared.display.lock().ok().and_then(|d| d.clone()) } else { None },
                        "cpuPct": metrics.cpu_pct(),
                        "gpuEncodePct": metrics.gpu_encode_pct(),
                        "encodeMs": (shared.encode_us.load(Ordering::Relaxed) as f64 / 100.0).round() / 10.0,
                        "fps": (fps * 10.0).round() / 10.0,
                        "layers": layers,
                        "encoder": shared.encoder.lock().ok().and_then(|e| e.clone()),
                        "display": shared.display.lock().ok().and_then(|d| d.clone()),
                        "droppedFrames": shared.dropped.load(Ordering::Relaxed),
                        "shareRoom": share_to_shared.lock().ok().and_then(|g| g.clone()),
                    });
                    if let (Some(h), serde_json::Value::Object(r)) = (health.as_object_mut(), report) {
                        h.extend(r);
                    }
                    let r = api::device_config(&agent, &cfg, &health);
                    if let Ok(mut g) = remote.lock() {
                        match r {
                            Ok(d) => {
                                g.device = Some(d);
                                g.at = Some(Instant::now());
                                g.error = None;
                            }
                            Err(e) => g.error = Some(format!("{e:#}")),
                        }
                    }
                    if last_sync.is_none_or(|t| t.elapsed() > Duration::from_secs(600)) {
                        if let Some(o) = api::clock_offset(&agent, &cfg) {
                            overlay::CLOCK_OFFSET_MS.store(o, Ordering::Relaxed);
                            last_sync = Some(Instant::now());
                        }
                    }
                }
                std::thread::sleep(Duration::from_secs(5));
            }
        })?;
    }

    // Updates: check 60 s after start and every 6 h (or on demand); download + verify in the background.
    {
        let (remote, staged, check_now, cfg_shared) =
            (remote.clone(), staged.clone(), check_now.clone(), cfg_shared.clone());
        std::thread::Builder::new().name("updater".into()).spawn(move || {
            let agent = api::agent();
            std::thread::sleep(Duration::from_secs(60));
            let mut last: Option<Instant> = None;
            loop {
                let due = last.is_none_or(|t| t.elapsed() > Duration::from_secs(6 * 3600));
                if due || check_now.swap(false, Ordering::Relaxed) {
                    last = Some(Instant::now());
                    let cfg = cfg_shared.lock().ok().and_then(|g| g.clone());
                    let policy = remote.lock().ok().and_then(|g| g.device.as_ref().and_then(|d| d.update.clone()));
                    if let (Some(cfg), Some(policy)) = (cfg, policy) {
                        if cfg.auto_update && staged.lock().map(|g| g.is_none()).unwrap_or(false) {
                            match updater::check(&agent, &policy, cfg.update_url.as_deref()) {
                                Ok(Some(m)) => match updater::download(&agent, &m) {
                                    Ok(s) => {
                                        if let Ok(mut g) = staged.lock() {
                                            *g = Some(s);
                                        }
                                    }
                                    Err(e) => tracing::warn!("update download failed: {e:#}"),
                                },
                                Ok(None) => tracing::info!("no update"),
                                Err(e) => tracing::warn!("update check failed: {e:#}"),
                            }
                        }
                    }
                }
                std::thread::sleep(Duration::from_secs(5));
            }
        })?;
    }

    let mut stream: Option<Stream> = None;
    // What to share (None = not sharing). After an update restart: what was shared before; at Windows start: the
    // default screen when auto-start is on (cached, then confirmed by the first heartbeat).
    let mut share: Option<Share> = if updated_from.is_some() { take_resume() } else { None };
    let mut auto_decided = updated_from.is_some();
    if !auto_decided && auto_start && cfg.is_some() {
        share = Some(Share::Default);
        auto_decided = true;
    }
    // Room to share to (code); None = the machine's own room. The submenu lists the rooms the server sends.
    let mut share_to: Option<String> = None;
    let mut share_to_items: Vec<(CheckMenuItem, Option<String>)> = Vec::new();
    let mut listed_rooms: Vec<(String, String)> = Vec::new();
    // "Start sharing automatically" clicked in the tray: honoured until the server's setting catches up.
    let mut auto_start_pending: Option<(bool, Instant)> = None;
    let mut pattern: Option<PatternOverlay> = None;
    let mut pill: Option<LivePill> = None;
    let mut overlay_area: Option<RECT> = None;
    let mut qr_window: Option<QrWindow> = None;
    let mut applying: Option<JoinHandle<Result<bool>>> = None;
    let mut reported_healthy = false;
    // Since when nobody watches this machine (for applying updates while sharing).
    let mut unwatched_since: Option<Instant> = None;
    let mut last_label = String::new();
    let mut last_color = [0u8; 3];
    let mut ticks: u64 = 0;
    // Connected screens and the slideshow's screen, refreshed every 2 s (hot-plug, slideshow start/end).
    let mut screen_list: Vec<Screen> = displays::list().iter().map(|d| d.screen()).collect();
    let mut slideshow: Option<String> = None;
    // Notifications: live in this stream session, relay lost since, viewers last seen.
    let mut was_live = false;
    let mut lost_since: Option<Instant> = None;
    let mut lost_notified = false;
    let mut last_viewers = 0u64;

    unsafe {
        SetTimer(None, 0, 200, None);
    }
    let mut msg = MSG::default();
    while unsafe { GetMessageW(&mut msg, None, 0, 0) }.as_bool() {
        if !(msg.message == WM_TIMER && msg.hwnd.is_invalid()) {
            unsafe {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            continue;
        }
        ticks += 1;
        let device = remote.lock().ok().and_then(|g| g.fresh().cloned());
        let remote_error = remote.lock().ok().and_then(|g| g.error.clone());
        if let Some(d) = &device {
            if auto_start_pending.is_some_and(|(v, t)| t.elapsed() > Duration::from_secs(20) || d.auto_start() == v) {
                auto_start_pending = None;
            }
            let on = auto_start_pending.map(|(v, _)| v).unwrap_or(d.auto_start());
            if on != auto_start {
                auto_start = on;
                cache_auto_start(on);
            }
            // First heartbeat after start: auto-start if the cache did not know yet.
            if !auto_decided {
                auto_decided = true;
                if auto_start && share.is_none() {
                    share = Some(Share::Default);
                }
            }
        }
        let info = device.as_ref().map(card_info);

        // --- left click on the icon: the QR window (or the setup on first run) ---
        while let Ok(ev) = TrayIconEvent::receiver().try_recv() {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                if cfg.is_none() {
                    if let Some(c) = run_setup(&cfg_path, None) {
                        if let Ok(mut g) = cfg_shared.lock() {
                            *g = Some(c.clone());
                        }
                        cfg = Some(c);
                    }
                } else {
                    show_qr(&mut qr_window, info.as_ref());
                }
            }
        }

        // --- menu actions ---
        while let Ok(ev) = MenuEvent::receiver().try_recv() {
            let id: MenuId = ev.id;
            if id == *quit_item.id() {
                unsafe { PostQuitMessage(0) };
            } else if id == *config_item.id() {
                let _ = Config::ensure_template(&cfg_path);
                system::open(&cfg_path);
            } else if id == *log_item.id() {
                system::open(&config::dir().join("sender.log"));
            } else if id == *update_item.id() {
                check_now.store(true, Ordering::Relaxed);
            } else if id == *autostart_item.id() {
                if let Ok(exe) = std::env::current_exe() {
                    let _ = system::set_autostart(&exe, autostart_item.is_checked());
                }
            } else if id == *start_item.id() {
                share = Some(Share::Default);
            } else if id == *auto_start_item.id() {
                let want = !auto_start;
                auto_start = want;
                cache_auto_start(want);
                auto_start_pending = Some((want, Instant::now()));
                if let Some(c) = cfg.clone() {
                    server_action(c, "settings", serde_json::json!({ "autoStart": want }));
                }
            } else if let Some((_, code)) = share_to_items.iter().find(|(item, _)| *item.id() == id) {
                share_to = code.clone();
                if let Ok(mut g) = share_to_shared.lock() {
                    *g = share_to.clone();
                }
            } else if id == *stop_item.id() {
                share = None;
            } else if id == *qr_item.id() {
                show_qr(&mut qr_window, info.as_ref());
            } else if id == *copy_item.id() {
                if let Some(d) = &device {
                    match system::copy_text(&d.qr.link) {
                        Ok(()) => notify::toast("Viewer link copied", &d.qr.link),
                        Err(e) => tracing::warn!("copy failed: {e:#}"),
                    }
                }
            } else if id == *disconnect_item.id() || id == *new_link_item.id() {
                let new_code = id == *new_link_item.id();
                if let Some(c) = cfg.clone() {
                    status_item.set_text(if new_code { "Making a new link…" } else { "Disconnecting everyone…" });
                    server_action(c, "disconnect", serde_json::json!({ "newCode": new_code }));
                }
            } else if id == *setup_item.id() {
                if let Some(c) = run_setup(&cfg_path, None) {
                    stop_stream(stream.take());
                    if let Ok(mut g) = cfg_shared.lock() {
                        *g = Some(c.clone());
                    }
                    if let Ok(mut g) = remote.lock() {
                        *g = Remote::default();
                    }
                    cfg = Some(c);
                }
            } else if id == *reload_item.id() {
                match try_enroll(&cfg_path) {
                    Ok(Some(c)) => {
                        stop_stream(stream.take());
                        if let Ok(mut g) = cfg_shared.lock() {
                            *g = Some(c.clone());
                        }
                        cfg = Some(c);
                        rebuild_targets(cfg.as_ref(), &mut share_items, &mut window_items);
                    }
                    Ok(None) => {}
                    Err(e) => {
                        tracing::warn!("{e:#}");
                        status_item.set_text(format!("Config: {e}"));
                    }
                }
            } else if let Some((_, t)) =
                share_items.iter().chain(window_items.iter()).find(|(item, _)| *item.id() == id)
            {
                share = Some(Share::Pick(t.clone()));
            }
        }

        // --- screens: hot-plug and slideshow ---
        if ticks % 10 == 0 {
            let now: Vec<Screen> = displays::list().iter().map(|d| d.screen()).collect();
            if now != screen_list {
                tracing::info!("screens changed: {:?}", now.iter().map(Screen::label).collect::<Vec<_>>());
                screen_list = now;
                rebuild_targets(cfg.as_ref(), &mut share_items, &mut window_items);
            }
            // A running slideshow takes the share to its screen and back after (unless a screen is pinned).
            slideshow = displays::slideshow_screen();
        }

        // --- the shared window was closed: sharing ends (not retried, not frozen on the phones) ---
        if stream.as_ref().is_some_and(|s| matches!(s.target, Target::Window { .. }) && s.handle.is_finished())
            && shared.status.lock().is_ok_and(|s| *s == Status::WindowClosed)
        {
            share = None;
            stop_stream(stream.take());
            pill = None;
            pattern = None;
            overlay_area = None;
            was_live = false;
            notify::toast("Shared window closed — sharing stopped", "Nobody sees this screen any more.");
        }

        // --- what should stream ---
        // Screens are resolved by stable id: a chosen screen that is not connected falls back to the primary until
        // it is back. Without a screen pinned in the admin the share follows a slideshow to another screen while it
        // runs; a pinned screen wins.
        let mut resolved: Option<screens::Resolved> = None;
        let pinned = device.as_ref().and_then(|d| d.screen.as_deref()).filter(|s| !s.is_empty());
        let wanted: Option<Target> = match (&cfg, &share) {
            (None, _) | (_, None) => None,
            (Some(_), _) if applying.is_some() => None,
            (Some(c), Some(Share::Default)) => {
                let choice = screens::choice(pinned, None, c.display);
                let region = c.region.is_some() && pinned.is_none();
                resolved = if pinned.is_some() || region {
                    screens::resolve(&choice, &screen_list)
                } else {
                    screens::resolve_following(&choice, &screen_list, slideshow.as_deref())
                };
                resolved.as_ref().map(|r| Target::Display {
                    id: r.screen.id.clone(),
                    name: r.screen.name.clone(),
                    // The region is in the configured display's pixels: only there.
                    use_region: region && !r.fallback && !r.following,
                })
            }
            (Some(_), Some(Share::Pick(Target::Display { id, use_region, .. }))) => {
                let choice = Choice::Id(id.clone());
                resolved = if *use_region || pinned.is_some() {
                    screens::resolve(&choice, &screen_list)
                } else {
                    screens::resolve_following(&choice, &screen_list, slideshow.as_deref())
                };
                resolved.as_ref().map(|r| Target::Display {
                    id: r.screen.id.clone(),
                    name: r.screen.name.clone(),
                    use_region: *use_region && !r.fallback && !r.following,
                })
            }
            (Some(_), Some(Share::Pick(other))) => Some(other.clone()),
        };
        if ticks % 10 == 0 {
            if let Ok(mut g) = screen_report.lock() {
                *g = serde_json::json!({
                    "screens": screen_list,
                    "screen": resolved.as_ref().map(|r| r.screen.id.clone()),
                    "screenFallback": resolved.as_ref().is_some_and(|r| r.fallback),
                    "following": resolved.as_ref().is_some_and(|r| r.following),
                });
            }
        }
        // "Share to": rebuild the list when the rooms change; the own room first.
        if let Some(d) = &device {
            let own = d.room.as_ref().map(|r| r.code.clone());
            let rooms: Vec<(String, String)> = d.rooms.iter().map(|r| (r.code.clone(), r.name.clone())).collect();
            if rooms != listed_rooms {
                for (item, _) in share_to_items.drain(..) {
                    let _ = share_to_sub.remove(&item);
                }
                for (code, name) in &rooms {
                    let mine = own.as_deref() == Some(code.as_str());
                    let label = if mine { format!("{name} (this PC's room)") } else { name.clone() };
                    let item = CheckMenuItem::new(label.replace('&', "&&"), true, false, None);
                    let key = if mine { None } else { Some(code.clone()) };
                    if mine {
                        let _ = share_to_sub.prepend(&item);
                        share_to_items.insert(0, (item, key));
                    } else {
                        let _ = share_to_sub.append(&item);
                        share_to_items.push((item, key));
                    }
                }
                listed_rooms = rooms;
                // A room that is gone: back to the own room.
                if share_to.as_ref().is_some_and(|c| !listed_rooms.iter().any(|(x, _)| x == c)) {
                    share_to = None;
                    if let Ok(mut g) = share_to_shared.lock() {
                        *g = None;
                    }
                }
            }
            share_to_sub.set_enabled(!share_to_items.is_empty());
        }
        for (item, code) in &share_to_items {
            item.set_checked(*code == share_to);
        }

        if stream.as_ref().map(|s| (&s.target, &s.room)) != wanted.as_ref().map(|t| (t, &share_to)) {
            let had = stream.is_some();
            stop_stream(stream.take());
            pill = None;
            pattern = None;
            overlay_area = None;
            if let (Some(c), Some(t)) = (&cfg, wanted.clone()) {
                stream = Some(start_stream(&Config { share_room: share_to.clone(), ..c.clone() }, t, &shared));
            } else if had && was_live && share.is_none() {
                notify::toast("Sharing stopped", "Nobody sees this screen any more.");
            }
            if stream.is_none() {
                was_live = false;
            }
            lost_since = None;
            lost_notified = false;
        }
        streaming.store(stream.is_some(), Ordering::Relaxed);
        let status = shared.status.lock().map(|s| s.clone()).unwrap_or(Status::Stopped);
        let viewers = device.as_ref().map(|d| d.viewers).unwrap_or(0);

        // --- notifications ---
        if stream.is_some() {
            match &status {
                Status::Streaming => {
                    if !was_live {
                        was_live = true;
                        let body = match &info {
                            Some(i) => match &i.pin {
                                Some(p) => format!("{} · PIN {p}", i.short),
                                None => i.short.clone(),
                            },
                            None => String::new(),
                        };
                        notify::toast("You're live", &body);
                    }
                    if lost_notified {
                        notify::toast("Back live", "The connection to the relay is back.");
                    }
                    lost_since = None;
                    lost_notified = false;
                }
                Status::Retrying(_) | Status::Connecting if was_live => {
                    let since = *lost_since.get_or_insert_with(Instant::now);
                    if !lost_notified && since.elapsed() > Duration::from_secs(10) {
                        lost_notified = true;
                        notify::toast("Relay connection lost", "Viewers see a frozen picture; reconnecting…");
                    }
                }
                _ => {}
            }
            if matches!(status, Status::Streaming) {
                if let Some(m) = notify::milestone(last_viewers, viewers) {
                    notify::toast(
                        &if m == 1 { "Someone is watching".to_string() } else { format!("{m} people are watching") },
                        "",
                    );
                }
            }
        }
        if device.is_some() {
            last_viewers = viewers;
        }

        // --- menu state ---
        start_item.set_enabled(cfg.is_some() && share.is_none());
        share_sub.set_enabled(cfg.is_some());
        window_sub.set_enabled(cfg.is_some());
        stop_item.set_enabled(share.is_some());
        auto_start_item.set_enabled(device.is_some());
        auto_start_item.set_checked(auto_start);
        copy_item.set_enabled(device.is_some());
        qr_item.set_enabled(info.is_some());
        disconnect_item.set_enabled(device.is_some());
        new_link_item.set_enabled(device.as_ref().is_some_and(|d| d.qr.code.is_some()));
        if stream.is_none() && ticks % 50 == 0 {
            rebuild_targets(cfg.as_ref(), &mut share_items, &mut window_items);
        }

        // --- the QR window follows the link / PIN ---
        if qr_window.as_ref().is_some_and(|w| !w.is_open()) {
            qr_window = None;
        }
        if let (Some(w), Some(i)) = (&qr_window, &info) {
            w.update(i);
        }
        // --- LIVE pill and measurement pattern on the shared area (the pill never appears in the stream) ---
        if let (Some(c), Some(s)) = (&cfg, &stream) {
            let area = shared_area(c, &s.target);
            if area.map(|a| (a.left, a.top, a.right, a.bottom))
                != overlay_area.map(|a| (a.left, a.top, a.right, a.bottom))
            {
                pill = None;
                pattern = None;
                overlay_area = area;
            }
            if let Some(area) = area {
                let text = match (&device, &status) {
                    (Some(d), Status::Streaming) => format!("● LIVE · {} watching", d.viewers),
                    _ => "● Connecting…".to_string(),
                };
                if pill.is_none() {
                    pill = LivePill::show(area);
                }
                if let Some(p) = pill.as_mut() {
                    p.set_text(&text);
                }
                if pattern_item.is_checked() && pattern.is_none() {
                    pattern = PatternOverlay::show(area);
                } else if !pattern_item.is_checked() {
                    pattern = None;
                }
                if ticks % 10 == 0 {
                    pill.as_ref().map(LivePill::raise);
                    pattern.as_ref().map(PatternOverlay::raise);
                }
            }
        }

        // --- status line, PIN line, tooltip and icon ---
        let (label, color) = match (&cfg, &stream, &status) {
            (None, _, _) => ("Not set up yet".to_string(), [239, 68, 68]),
            (_, None, _) => ("Not sharing".to_string(), grey),
            (_, Some(_), Status::Streaming) => {
                match device.as_ref().and_then(|d| d.share_room.as_ref().or(d.room.as_ref())) {
                    Some(r) => (format!("LIVE in {} · {viewers} watching", r.name), [239, 68, 68]),
                    None => (format!("LIVE · {viewers} watching"), [239, 68, 68]),
                }
            }
            (_, Some(_), Status::Locked) => ("Screen locked".to_string(), [245, 158, 11]),
            (_, Some(_), Status::Retrying(_)) => ("Reconnecting to the relay…".to_string(), [245, 158, 11]),
            (_, Some(_), _) => ("Connecting…".to_string(), [245, 158, 11]),
        };
        let label = match &resolved {
            Some(r) if r.fallback => format!("{label} · chosen screen not connected, sharing {}", r.screen.name),
            Some(r) if r.following => format!("{label} · following the slideshow on {}", r.screen.name),
            _ => label,
        };
        let pin_line = match (&cfg, &info, &remote_error) {
            (None, _, _) => "Click the icon to set up this PC".to_string(),
            (_, Some(i), _) => match (&i.pin, &device.as_ref().and_then(|d| d.publish_into.as_ref())) {
                (Some(p), None) => format!("PIN {p} · {}", i.short),
                (Some(p), Some(t)) => format!("PIN {p} · {} ({})", i.short, t.name),
                (None, _) => i.short.clone(),
            },
            (_, None, Some(e)) => format!("Server: {}", e.chars().take(60).collect::<String>()),
            _ => String::new(),
        };
        pin_item.set_text(pin_line.replace('&', "&&"));
        if label != last_label || color != last_color {
            status_item.set_text(&label);
            status_item.set_icon(glyph(Glyph::Dot(color)));
            let tip: String = format!("roomcast · {label}\n{pin_line}").chars().take(120).collect();
            let _ = tray.set_tooltip(Some(tip));
            last_label = label;
        }
        if color != last_color {
            let _ = tray.set_icon(icon(color));
            last_color = color;
        }

        // Health report after an update: the old process is waiting for it.
        if updated_from.is_some()
            && !reported_healthy
            && (shared.started_ok.load(Ordering::Relaxed)
                || device.is_some()
                || launched.elapsed() > Duration::from_secs(45))
        {
            updater::report_healthy();
            reported_healthy = true;
            tracing::info!("updated from {} to {VERSION}", updated_from.as_deref().unwrap_or("?"));
        }

        // Apply a staged update while nothing is on screen from this machine (not sharing, or not shown), or while
        // sharing after N minutes without viewers or inside the nightly window (the server sends both; the admin can
        // override them per machine). Sharing resumes after the restart.
        if let Some(d) = &device {
            if d.viewers > 0 {
                unwatched_since = None;
            } else if unwatched_since.is_none() {
                unwatched_since = Some(Instant::now());
            }
        }
        let idle = stream.is_none() || device.as_ref().is_some_and(|d| !d.is_live);
        let window_ok = stream.is_some()
            && device.as_ref().and_then(|d| d.update.as_ref()).is_some_and(|p| {
                updater::may_apply_while_live(p, unwatched_since.map(|t| t.elapsed()), system::local_minute_of_day())
            });
        if applying.is_none() && (idle || window_ok) && (device.is_some() || stream.is_none()) {
            let ready = staged.lock().ok().and_then(|g| g.clone());
            if let Some(s) = ready {
                tracing::info!(
                    "applying update {} ({})",
                    s.version,
                    if idle { "not live" } else { "unwatched or update window" }
                );
                status_item.set_text(format!("Updating to {}…", s.version));
                save_resume(&share);
                stop_stream(stream.take());
                pill = None;
                pattern = None;
                applying = Some(std::thread::spawn(move || updater::apply(&s)));
            }
        }
        if applying.as_ref().is_some_and(|h| h.is_finished()) {
            match applying.take().map(|h| h.join()) {
                Some(Ok(Ok(true))) => unsafe { PostQuitMessage(0) },
                other => {
                    tracing::error!("update not applied: {other:?}");
                    if let Ok(mut g) = staged.lock() {
                        *g = None;
                    }
                }
            }
        }
    }

    stop_stream(stream.take());
    drop((pill, pattern, qr_window, tray));
    Ok(())
}
