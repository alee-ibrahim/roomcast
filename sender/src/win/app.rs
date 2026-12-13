//! Tray app: one Win32 message loop (tray + overlays) and worker threads for streaming, heartbeat and updates.

use super::overlay::{self, PatternOverlay, QrOverlay};
use super::pipeline::{self, Shared, Status};
use super::{displays, system};
use crate::api::{self, DeviceConfig, VERSION};
use crate::config::{self, Config};
use crate::updater::{self, Staged};
use anyhow::{Result, anyhow};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use tray_icon::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon, TrayIcon, TrayIconBuilder};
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
    stop: Arc<AtomicBool>,
    handle: JoinHandle<()>,
}

fn start_stream(cfg: &Config, shared: &Arc<Shared>) -> Stream {
    let stop = Arc::new(AtomicBool::new(false));
    let (c, s, st) = (cfg.clone(), shared.clone(), stop.clone());
    let handle = std::thread::Builder::new()
        .name("pipeline".into())
        .spawn(move || pipeline::run(c, s, st))
        .expect("spawn pipeline");
    Stream { stop, handle }
}

fn stop_stream(stream: Option<Stream>) {
    if let Some(s) = stream {
        s.stop.store(true, Ordering::Relaxed);
        let _ = s.handle.join();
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
                (10..=21).contains(&x) && (4..=23).contains(&y) && !((12..=19).contains(&x) && (6..=21).contains(&y));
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

fn status_color(status: &Status, live: bool) -> [u8; 3] {
    match status {
        Status::Streaming if live => [239, 68, 68],
        Status::Streaming => [16, 185, 129],
        Status::Connecting | Status::Starting => [245, 158, 11],
        Status::Retrying(_) => [239, 68, 68],
        Status::Stopped => [148, 163, 184],
    }
}

pub fn run(updated_from: Option<String>) -> Result<()> {
    system::low_priority_and_dpi();
    let _instance = if updated_from.is_some() {
        // The previous version is still running while it waits for our health report.
        None
    } else {
        Some(system::single_instance().ok_or_else(|| anyhow!("roomcast sender is already running"))?)
    };
    unsafe { MFStartup(MF_VERSION, MFSTARTUP_FULL)? };
    overlay::register_classes();
    let launched = Instant::now();

    let cfg_path = config::path();
    if Config::ensure_template(&cfg_path)? {
        system::open(&cfg_path);
    }
    let mut cfg: Option<Config> = match Config::load(&cfg_path) {
        Ok(c) => Some(c),
        Err(e) => {
            tracing::warn!("{e:#}");
            None
        }
    };
    if let Some(c) = &cfg {
        if let Ok(exe) = std::env::current_exe() {
            let _ = system::set_autostart(&exe, c.autostart);
        }
    }

    // --- menu ---------------------------------------------------------------------------------------------
    let menu = Menu::new();
    let status_item = MenuItem::new("Starting…", false, None);
    let room_item = MenuItem::new("", false, None);
    let qr_item =
        CheckMenuItem::new("Show QR code on the wall", true, cfg.as_ref().is_some_and(|c| c.qr_overlay), None);
    let pattern_item = CheckMenuItem::new("Measurement pattern (latency test)", true, false, None);
    let pause_item = CheckMenuItem::new("Pause streaming", true, false, None);
    let config_item = MenuItem::new("Open config…", true, None);
    let reload_item = MenuItem::new("Reload config", true, None);
    let autostart_item = CheckMenuItem::new("Start with Windows", true, system::autostart_enabled(), None);
    let update_item = MenuItem::new(format!("Version {VERSION}: check for updates"), true, None);
    let log_item = MenuItem::new("Open log", true, None);
    let quit_item = MenuItem::new("Quit", true, None);
    menu.append_items(&[
        &status_item,
        &room_item,
        &PredefinedMenuItem::separator(),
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
        .with_tooltip("roomcast sender")
        .with_icon(icon([148, 163, 184]).ok_or_else(|| anyhow!("icon"))?)
        .build()?;

    // --- workers --------------------------------------------------------------------------------------------
    let shared = Shared::new();
    let paused = Arc::new(AtomicBool::new(false));
    let remote = Arc::new(Mutex::new(Remote::default()));
    let staged: Arc<Mutex<Option<Staged>>> = Arc::new(Mutex::new(None));
    let check_now = Arc::new(AtomicBool::new(true));
    let cfg_shared: Arc<Mutex<Option<Config>>> = Arc::new(Mutex::new(cfg.clone()));

    // Heartbeat every 10 s: reports health (status, CPU, GPU encode load, encode time, layers), gets the room,
    // QR, live state and update policy. Clock sync every 10 min.
    {
        let (remote, cfg_shared, shared, paused) = (remote.clone(), cfg_shared.clone(), shared.clone(), paused.clone());
        std::thread::Builder::new().name("heartbeat".into()).spawn(move || {
            let agent = api::agent();
            let mut metrics = super::metrics::Metrics::new();
            let mut last_sync: Option<Instant> = None;
            let mut last_frames = 0u64;
            let mut last_at = Instant::now();
            loop {
                let cfg = cfg_shared.lock().ok().and_then(|g| g.clone());
                if let Some(cfg) = cfg {
                    let frames = shared.frames.load(Ordering::Relaxed);
                    let fps = (frames.saturating_sub(last_frames)) as f64 / last_at.elapsed().as_secs_f64().max(0.001);
                    last_frames = frames;
                    last_at = Instant::now();
                    let status = if paused.load(Ordering::Relaxed) {
                        "Paused".to_string()
                    } else {
                        shared.status.lock().map(|s| s.label()).unwrap_or_default()
                    };
                    let layers: Vec<serde_json::Value> = shared
                        .layers
                        .lock()
                        .map(|l| {
                            l.iter()
                                .map(|x| serde_json::json!({ "rid": x.rid, "width": x.width, "height": x.height, "kbps": x.kbps }))
                                .collect()
                        })
                        .unwrap_or_default();
                    let changed_ago = shared.last_change.lock().ok().and_then(|t| *t).map(|t| t.elapsed().as_millis() as u64);
                    let health = serde_json::json!({
                        "status": status,
                        "cpuPct": metrics.cpu_pct(),
                        "gpuEncodePct": metrics.gpu_encode_pct(),
                        "encodeMs": (shared.encode_us.load(Ordering::Relaxed) as f64 / 100.0).round() / 10.0,
                        "fps": (fps * 10.0).round() / 10.0,
                        "layers": layers,
                        "encoder": shared.encoder.lock().ok().and_then(|e| e.clone()),
                        "display": shared.display.lock().ok().and_then(|d| d.clone()),
                        "displayActive": shared.started_ok.load(Ordering::Relaxed),
                        "droppedFrames": shared.dropped.load(Ordering::Relaxed),
                        "contentChangedAgoMs": changed_ago,
                    });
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
                std::thread::sleep(Duration::from_secs(10));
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

    let mut stream = cfg.as_ref().map(|c| start_stream(c, &shared));
    let mut qr: Option<QrOverlay> = None;
    let mut pattern: Option<PatternOverlay> = None;
    let mut applying: Option<JoinHandle<Result<bool>>> = None;
    let mut reported_healthy = false;
    let mut last_label = String::new();
    let mut last_color = [0u8; 3];
    let mut ticks: u64 = 0;

    unsafe {
        SetTimer(None, 0, 200, None);
    }
    let mut msg = MSG::default();
    while unsafe { GetMessageW(&mut msg, None, 0, 0) }.as_bool() {
        if msg.message == WM_TIMER && msg.hwnd.is_invalid() {
            ticks += 1;

            // Menu actions.
            while let Ok(ev) = MenuEvent::receiver().try_recv() {
                let id = ev.id;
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
                    if pause_item.is_checked() {
                        stop_stream(stream.take());
                    } else if let Some(c) = &cfg {
                        stream = Some(start_stream(c, &shared));
                    }
                } else if id == *reload_item.id() {
                    match Config::load(&cfg_path) {
                        Ok(c) => {
                            stop_stream(stream.take());
                            qr = None;
                            pattern = None;
                            qr_item.set_checked(c.qr_overlay);
                            if !pause_item.is_checked() {
                                stream = Some(start_stream(&c, &shared));
                            }
                            if let Ok(mut g) = cfg_shared.lock() {
                                *g = Some(c.clone());
                            }
                            cfg = Some(c);
                        }
                        Err(e) => {
                            tracing::warn!("{e:#}");
                            status_item.set_text(format!("Config error: {e}"));
                        }
                    }
                }
            }

            let device = remote.lock().ok().and_then(|g| g.fresh().cloned());
            let remote_error = remote.lock().ok().and_then(|g| g.error.clone());
            let is_live = device.as_ref().is_some_and(|d| d.is_live);

            // Overlays on the captured display.
            if let Some(c) = &cfg {
                if let Some(display) = displays::find(c.display) {
                    let area = overlay::capture_rect(display.rect, c.region);
                    let want_qr = qr_item.is_checked() && device.as_ref().is_some_and(|d| d.overlay && d.room.open);
                    const CAPTION: &str = "Scan to watch on your phone";
                    match (want_qr, &device) {
                        (true, Some(d)) => match qr.as_mut() {
                            Some(o) => o.update(&d.qr.url, CAPTION),
                            None => qr = QrOverlay::show(area, c.qr_corner, c.qr_size_percent, &d.qr.url, CAPTION),
                        },
                        (false, _) => qr = None,
                        _ => {}
                    }
                    let want_pattern = pattern_item.is_checked();
                    if want_pattern && pattern.is_none() {
                        pattern = PatternOverlay::show(area);
                    } else if !want_pattern {
                        pattern = None;
                    }
                    if ticks % 10 == 0 {
                        if let Some(o) = &qr {
                            o.raise();
                        }
                        if let Some(p) = &pattern {
                            p.raise();
                        }
                    }
                }
            }

            // Status in the menu, tooltip and icon.
            let status = shared.status.lock().map(|s| s.clone()).unwrap_or(Status::Stopped);
            let label = match (&cfg, &status) {
                (None, _) => "Setup needed: open the config".to_string(),
                (_, Status::Streaming) if is_live => "LIVE: phones are watching this screen".to_string(),
                (_, s) => s.label(),
            };
            if label != last_label {
                status_item.set_text(&label);
                let _ = tray.set_tooltip(Some(format!("roomcast {VERSION}: {label}")));
                last_label = label;
            }
            let room_label = match (&device, &remote_error) {
                (Some(d), _) => format!("{} · {}", d.room.name, if d.source == "pc" { "media PC" } else { "laptop" }),
                (None, Some(e)) => format!("Server: {}", e.chars().take(60).collect::<String>()),
                _ => String::new(),
            };
            room_item.set_text(room_label);
            let color = if cfg.is_none() { [239, 68, 68] } else { status_color(&status, is_live) };
            if color != last_color {
                let _ = tray.set_icon(icon(color));
                last_color = color;
            }

            // Health report after an update: the old process is waiting for it.
            if updated_from.is_some()
                && !reported_healthy
                && (shared.started_ok.load(Ordering::Relaxed) || launched.elapsed() > Duration::from_secs(45))
            {
                updater::report_healthy();
                reported_healthy = true;
                tracing::info!("updated from {} to {VERSION}", updated_from.as_deref().unwrap_or("?"));
            }

            // Apply a staged update only when this sender is not what the room is watching.
            let can_apply = applying.is_none() && (pause_item.is_checked() || (device.is_some() && !is_live));
            if can_apply {
                let ready = staged.lock().ok().and_then(|g| g.clone());
                if let Some(s) = ready {
                    tracing::info!("applying update {} (not live)", s.version);
                    status_item.set_text(format!("Updating to {}…", s.version));
                    stop_stream(stream.take());
                    qr = None;
                    pattern = None;
                    applying = Some(std::thread::spawn(move || updater::apply(&s)));
                }
            }
            if applying.as_ref().is_some_and(|h| h.is_finished()) {
                let result = applying.take().map(|h| h.join());
                match result {
                    Some(Ok(Ok(true))) => {
                        unsafe { PostQuitMessage(0) };
                    }
                    other => {
                        tracing::error!("update not applied: {other:?}");
                        if let Ok(mut g) = staged.lock() {
                            *g = None;
                        }
                        if let Some(c) = &cfg {
                            if !pause_item.is_checked() {
                                stream = Some(start_stream(c, &shared));
                            }
                        }
                    }
                }
            }
            continue;
        }
        unsafe {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }

    stop_stream(stream.take());
    drop(qr);
    drop(pattern);
    drop(tray);
    Ok(())
}
