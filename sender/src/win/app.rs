//! Tray app, the main UI. One Win32 message loop (tray + overlays) and worker threads for streaming, heartbeat and
//! updates. Two modes, set per machine in the admin:
//!  - presenter: Share (a screen, a region or a window) / Stop sharing, LIVE indicator with the viewer count, the
//!    machine's link and QR (copy, or show on screen, never in the stream);
//!  - always-on (auto): shares its configured display all the time (fixed installs such as an LED wall PC).

use super::displays::{self, AppWindow};
use super::overlay::{self, LivePill, PatternOverlay, QrOverlay};
use super::pipeline::{self, Shared, Status, Target};
use super::system;
use crate::api::{self, DeviceConfig, VERSION};
use crate::config::{self, Config};
use crate::screens::{self, Choice, Screen};
use crate::updater::{self, Staged};
use anyhow::{Result, anyhow};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use tray_icon::menu::{CheckMenuItem, Menu, MenuEvent, MenuId, MenuItem, PredefinedMenuItem, Submenu};
use tray_icon::{Icon, TrayIcon, TrayIconBuilder};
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
    Stream { target, stop, handle }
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

/// Last mode the server gave us, so an always-on machine starts sharing at boot before the first heartbeat.
fn cached_mode() -> String {
    std::fs::read_to_string(config::dir().join("mode"))
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| "presenter".into())
}

fn cache_mode(mode: &str) {
    let _ = std::fs::write(config::dir().join("mode"), mode);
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

/// Screen area being shared (for the overlays).
fn shared_area(cfg: &Config, target: &Target) -> Option<RECT> {
    match target {
        Target::Display { id, use_region, .. } => {
            let d = displays::find_id(id)?;
            Some(overlay::capture_rect(d.rect, if *use_region { cfg.region } else { None }))
        }
        Target::Window { hwnd, .. } => overlay::window_rect(*hwnd),
    }
}

fn try_enroll(cfg_path: &std::path::Path) -> Result<Option<Config>> {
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
    let launched = Instant::now();

    let cfg_path = config::path();
    if Config::ensure_template(&cfg_path)? {
        system::open(&cfg_path);
    }
    let mut cfg: Option<Config> = match try_enroll(&cfg_path) {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!("{e:#}");
            None
        }
    };
    if let (Some(c), Ok(exe)) = (&cfg, std::env::current_exe()) {
        let _ = system::set_autostart(&exe, c.autostart);
    }

    // --- menu ---------------------------------------------------------------------------------------------
    let menu = Menu::new();
    let status_item = MenuItem::new("Starting…", false, None);
    let link_item = MenuItem::new("", false, None);
    let share_sub = Submenu::new("Share a screen", true);
    let window_sub = Submenu::new("Share a window", true);
    let follow_item =
        CheckMenuItem::new("Follow slideshow", true, cfg.as_ref().is_none_or(|c| c.follow_slideshow), None);
    let stop_item = MenuItem::new("Stop sharing", false, None);
    let copy_item = MenuItem::new("Copy link", false, None);
    let disconnect_item = MenuItem::new("Disconnect all viewers", false, None);
    let disconnect_code_item = MenuItem::new("Disconnect all && new link", false, None);
    let qr_item = CheckMenuItem::new("Show QR code on screen", true, cfg.as_ref().is_none_or(|c| c.qr_overlay), None);
    let pattern_item = CheckMenuItem::new("Measurement pattern (latency test)", true, false, None);
    let pause_item = CheckMenuItem::new("Pause (always-on)", false, false, None);
    let config_item = MenuItem::new("Open config…", true, None);
    let reload_item = MenuItem::new("Reload config", true, None);
    let autostart_item = CheckMenuItem::new("Start with Windows", true, system::autostart_enabled(), None);
    let update_item = MenuItem::new(format!("Version {VERSION}: check for updates"), true, None);
    let log_item = MenuItem::new("Open log", true, None);
    let quit_item = MenuItem::new("Quit", true, None);
    menu.append_items(&[
        &status_item,
        &link_item,
        &PredefinedMenuItem::separator(),
        &share_sub,
        &window_sub,
        &follow_item,
        &stop_item,
        &PredefinedMenuItem::separator(),
        &copy_item,
        &disconnect_item,
        &disconnect_code_item,
        &qr_item,
        &pattern_item,
        &pause_item,
        &PredefinedMenuItem::separator(),
        &config_item,
        &reload_item,
        &autostart_item,
        &update_item,
        &log_item,
        &PredefinedMenuItem::separator(),
        &quit_item,
    ])?;
    let tray: TrayIcon = TrayIconBuilder::new()
        .with_menu(Box::new(menu))
        .with_tooltip("roomcast")
        .with_icon(icon([148, 163, 184]).ok_or_else(|| anyhow!("icon"))?)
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
            let item = MenuItem::new(d.screen().label(), true, None);
            let _ = share_sub.append(&item);
            share_items.push((item, Target::Display { id: d.id.clone(), name: d.friendly.clone(), use_region: false }));
        }
        let connected: Vec<Screen> = list.iter().map(|d| d.screen()).collect();
        if let Some(c) = cfg {
            if let (Some(r), Some(res)) = (c.region, screens::resolve(&Choice::Number(c.display), &connected)) {
                let item = MenuItem::new(
                    format!("Region of {} ({}×{}, from the config)", res.screen.name, r.width, r.height),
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
            let item = MenuItem::new(short, true, None);
            let _ = window_sub.append(&item);
            window_items.push((item, Target::Window { hwnd, title }));
        }
    };
    rebuild_targets(cfg.as_ref(), &mut share_items, &mut window_items);

    // --- workers --------------------------------------------------------------------------------------------
    let shared = Shared::new();
    let paused = Arc::new(AtomicBool::new(false));
    let remote = Arc::new(Mutex::new(Remote::default()));
    let staged: Arc<Mutex<Option<Staged>>> = Arc::new(Mutex::new(None));
    let check_now = Arc::new(AtomicBool::new(true));
    let cfg_shared: Arc<Mutex<Option<Config>>> = Arc::new(Mutex::new(cfg.clone()));
    let streaming = Arc::new(AtomicBool::new(false));
    // Screens for the heartbeat: every connected screen, the one shared, fallback / following state.
    let screen_report: Arc<Mutex<serde_json::Value>> = Arc::new(Mutex::new(serde_json::Value::Null));

    // Heartbeat every 5 s: reports health (status, what is shared, CPU, GPU encode load, encode time, layers), gets
    // the mode, link/QR, live state, viewer count and update policy. Clock sync every 10 min.
    {
        let (remote, cfg_shared, shared, paused, streaming, screen_report) = (
            remote.clone(),
            cfg_shared.clone(),
            shared.clone(),
            paused.clone(),
            streaming.clone(),
            screen_report.clone(),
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
                    let status = if paused.load(Ordering::Relaxed) {
                        "Paused".to_string()
                    } else if !on {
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

    let mut mode = cached_mode();
    let mut stream: Option<Stream> = None;
    // Presenter: what the user chose to share (None = not sharing).
    let mut share: Option<Target> = None;
    let mut qr: Option<QrOverlay> = None;
    let mut pattern: Option<PatternOverlay> = None;
    let mut pill: Option<LivePill> = None;
    let mut overlay_area: Option<RECT> = None;
    let mut applying: Option<JoinHandle<Result<bool>>> = None;
    let mut reported_healthy = false;
    // Since when nobody watches this machine (for applying updates on always-on machines).
    let mut unwatched_since: Option<Instant> = None;
    let mut last_label = String::new();
    let mut last_color = [0u8; 3];
    let mut ticks: u64 = 0;
    // Connected screens and the slideshow's screen, refreshed every 2 s (hot-plug, slideshow start/end).
    let mut screen_list: Vec<Screen> = displays::list().iter().map(|d| d.screen()).collect();
    let mut slideshow: Option<String> = None;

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
            if d.machine.mode != mode {
                mode = d.machine.mode.clone();
                cache_mode(&mode);
            }
        }
        let always_on = mode == "auto";

        // --- menu actions ---
        while let Ok(ev) = MenuEvent::receiver().try_recv() {
            let id: MenuId = ev.id;
            if id == *quit_item.id() {
                unsafe { PostQuitMessage(0) };
            } else if id == *config_item.id() {
                system::open(&cfg_path);
            } else if id == *log_item.id() {
                system::open(&config::dir().join("sender.log"));
            } else if id == *update_item.id() {
                check_now.store(true, Ordering::Relaxed);
            } else if id == *autostart_item.id() {
                if let Ok(exe) = std::env::current_exe() {
                    let _ = system::set_autostart(&exe, autostart_item.is_checked());
                }
            } else if id == *pause_item.id() {
                paused.store(pause_item.is_checked(), Ordering::Relaxed);
            } else if id == *stop_item.id() {
                share = None;
            } else if id == *copy_item.id() {
                if let Some(d) = &device {
                    match system::copy_text(&d.qr.link) {
                        Ok(()) => status_item.set_text(format!("Link copied: {}", d.qr.link)),
                        Err(e) => tracing::warn!("copy failed: {e:#}"),
                    }
                }
            } else if id == *disconnect_item.id() || id == *disconnect_code_item.id() {
                let new_code = id == *disconnect_code_item.id();
                if let Some(c) = cfg.clone() {
                    status_item.set_text(if new_code {
                        "Disconnecting viewers, new link…"
                    } else {
                        "Disconnecting viewers…"
                    });
                    server_action(c, "disconnect", serde_json::json!({ "newCode": new_code }));
                }
            } else if id == *reload_item.id() {
                match try_enroll(&cfg_path) {
                    Ok(Some(c)) => {
                        stop_stream(stream.take());
                        qr_item.set_checked(c.qr_overlay);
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
                // A presenter starting to share (not switching what it shares) starts a new session: the server
                // gives the channel a new pairing code and disconnects the previous audience.
                if share.is_none() && !always_on {
                    if let Some(c) = cfg.clone() {
                        server_action(c, "session", serde_json::json!({}));
                    }
                }
                share = Some(t.clone());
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
            slideshow = if !always_on && follow_item.is_checked() { displays::slideshow_screen() } else { None };
        }

        // --- what should stream ---
        // Screens are resolved by stable id: a chosen screen that is not connected falls back to the primary until
        // it is back; a presenter's screen follows a slideshow to another screen while it runs.
        let mut resolved: Option<screens::Resolved> = None;
        let wanted: Option<Target> = match (&cfg, always_on) {
            (None, _) => None,
            (Some(_), _) if applying.is_some() => None,
            (Some(c), true) => {
                if paused.load(Ordering::Relaxed) {
                    None
                } else {
                    let admin = device.as_ref().and_then(|d| d.screen.as_deref()).filter(|s| !s.is_empty());
                    resolved = screens::resolve(&screens::choice(admin, None, c.display), &screen_list);
                    resolved.as_ref().map(|r| Target::Display {
                        id: r.screen.id.clone(),
                        name: r.screen.name.clone(),
                        // The region is in the configured display's pixels: only there.
                        use_region: c.region.is_some() && admin.is_none() && !r.fallback,
                    })
                }
            }
            (Some(_), false) => match &share {
                Some(Target::Display { id, use_region, .. }) => {
                    let choice = Choice::Id(id.clone());
                    resolved = if *use_region {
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
                other => other.clone(),
            },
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
        if stream.as_ref().map(|s| &s.target) != wanted.as_ref() {
            stop_stream(stream.take());
            qr = None;
            pill = None;
            pattern = None;
            overlay_area = None;
            if let (Some(c), Some(t)) = (&cfg, wanted.clone()) {
                stream = Some(start_stream(c, t, &shared));
            }
        }
        streaming.store(stream.is_some(), Ordering::Relaxed);

        // --- menu state ---
        share_sub.set_enabled(!always_on && cfg.is_some());
        window_sub.set_enabled(!always_on && cfg.is_some());
        follow_item.set_enabled(!always_on);
        stop_item.set_enabled(!always_on && share.is_some());
        pause_item.set_enabled(always_on);
        copy_item.set_enabled(device.is_some());
        disconnect_item.set_enabled(device.is_some());
        disconnect_code_item.set_enabled(device.as_ref().is_some_and(|d| d.qr.code.is_some()));
        if stream.is_none() && ticks % 50 == 0 {
            rebuild_targets(cfg.as_ref(), &mut share_items, &mut window_items);
        }

        // --- overlays on the shared area (QR and LIVE pill never appear in the stream) ---
        if let (Some(c), Some(s)) = (&cfg, &stream) {
            let area = shared_area(c, &s.target);
            if area.map(|a| (a.left, a.top, a.right, a.bottom))
                != overlay_area.map(|a| (a.left, a.top, a.right, a.bottom))
            {
                qr = None;
                pill = None;
                pattern = None;
                overlay_area = area;
            }
            if let Some(area) = area {
                match (qr_item.is_checked() && device.as_ref().is_some_and(|d| d.overlay), &device) {
                    (true, Some(d)) => {
                        // The full link (the code is part of it): nobody needs a separate code.
                        let caption = d.qr.url.trim_start_matches("https://").trim_start_matches("http://").to_string();
                        match qr.as_mut() {
                            Some(o) => o.update(&d.qr.url, &caption),
                            None => qr = QrOverlay::show(area, c.qr_corner, c.qr_size_percent, &d.qr.url, &caption),
                        }
                    }
                    (false, _) => qr = None,
                    _ => {}
                }
                if !always_on {
                    let text = match (&device, shared.status.lock().map(|s| s.clone())) {
                        (Some(d), Ok(Status::Streaming)) => format!("● LIVE · {} watching", d.viewers),
                        _ => "● Connecting…".to_string(),
                    };
                    if pill.is_none() {
                        pill = LivePill::show(area);
                    }
                    if let Some(p) = pill.as_mut() {
                        p.set_text(&text);
                    }
                }
                if pattern_item.is_checked() && pattern.is_none() {
                    pattern = PatternOverlay::show(area);
                } else if !pattern_item.is_checked() {
                    pattern = None;
                }
                if ticks % 10 == 0 {
                    qr.as_ref().map(QrOverlay::raise);
                    pill.as_ref().map(LivePill::raise);
                    pattern.as_ref().map(PatternOverlay::raise);
                }
            }
        }

        // --- status in the menu, tooltip and icon ---
        let status = shared.status.lock().map(|s| s.clone()).unwrap_or(Status::Stopped);
        let viewers = device.as_ref().map(|d| d.viewers).unwrap_or(0);
        let label = match (&cfg, &stream, &status) {
            (None, _, _) => "Setup needed: open the config".to_string(),
            (_, None, _) if always_on => "Paused".to_string(),
            (_, None, _) => "Not sharing".to_string(),
            (_, Some(_), Status::Streaming) => format!("LIVE · {viewers} watching"),
            (_, Some(_), s) => s.label(),
        };
        let label = match &resolved {
            Some(r) if r.fallback => format!("{label} · chosen screen not connected, sharing {}", r.screen.name),
            Some(r) if r.following => format!("{label} · following the slideshow on {}", r.screen.name),
            _ => label,
        };
        if label != last_label {
            status_item.set_text(&label);
            let _ = tray.set_tooltip(Some(format!("roomcast {VERSION}: {label}")));
            last_label = label;
        }
        link_item.set_text(match (&device, &remote_error) {
            (Some(d), _) => match &d.publish_into {
                Some(t) => format!("{}  (also takes over /s/{})", d.qr.link, t.code),
                None => d.qr.link.clone(),
            },
            (None, Some(e)) => format!("Server: {}", e.chars().take(60).collect::<String>()),
            _ => String::new(),
        });
        let color = match (&cfg, &stream, &status) {
            (None, _, _) => [239, 68, 68],
            (_, None, _) => [148, 163, 184],
            (_, Some(_), Status::Streaming) => [239, 68, 68],
            (_, Some(_), Status::Retrying(_)) => [245, 158, 11],
            _ => [245, 158, 11],
        };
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

        // Apply a staged update only while nothing is on screen from this machine (not sharing, or not shown).
        // Always-on machines are always live: they also apply after N minutes without viewers or inside the nightly
        // window (the server sends both; the admin can override them per machine).
        if let Some(d) = &device {
            if d.viewers > 0 {
                unwatched_since = None;
            } else if unwatched_since.is_none() {
                unwatched_since = Some(Instant::now());
            }
        }
        let idle = stream.is_none() || device.as_ref().is_some_and(|d| !d.is_live);
        let window_ok = always_on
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
                stop_stream(stream.take());
                qr = None;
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
    drop((qr, pill, pattern, tray));
    Ok(())
}
