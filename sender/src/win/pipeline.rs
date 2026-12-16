//! capture -> GPU convert (one blit per layer) -> hardware encode (one encoder per simulcast layer) -> WHIP,
//! with reconnects. Runs on its own thread; each layer encodes on its own thread.

use super::capture::Capture;
use super::desktop;
use super::displays;
use super::encoder::Encoder;
use super::gpu::{BlackProbe, Converter, Gpu, staging_texture};
use crate::config::{Config, Layer};
use crate::whip::{self, FrameSink};
use anyhow::{Context, Result, anyhow, bail};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::RECT;
use windows::Win32::Graphics::Direct3D11::{D3D11_TEXTURE2D_DESC, ID3D11Texture2D};
use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Status {
    Starting,
    Connecting,
    Streaming,
    Retrying(String),
    /// Screen locked, secure desktop, or the console belongs to another session: nothing is sent (no black stream).
    Locked,
    /// The shared window was closed: sharing ended for good (the tray turns it off; minimising does not end it).
    WindowClosed,
    Stopped,
}

impl Status {
    pub fn label(&self) -> String {
        match self {
            Status::Starting => "Starting".into(),
            Status::Connecting => "Connecting to the relay".into(),
            Status::Streaming => "Streaming".into(),
            Status::Retrying(e) => format!("Retrying: {e}"),
            Status::Locked => "Screen locked".into(),
            Status::WindowClosed => "Shared window closed".into(),
            Status::Stopped => "Paused".into(),
        }
    }
}

/// What the tray and the heartbeat read.
pub struct Shared {
    pub status: Mutex<Status>,
    /// Set once capture + encoders are up at least once (update health check).
    pub started_ok: AtomicBool,
    /// When the captured picture last changed (Windows only delivers frames on change).
    pub last_change: Mutex<Option<Instant>>,
    /// Average hardware encode time of the top layer, in microseconds.
    pub encode_us: AtomicU64,
    /// Frames encoded (top layer) and dropped since start.
    pub frames: AtomicU64,
    pub dropped: AtomicU64,
    pub encoder: Mutex<Option<String>>,
    pub layers: Mutex<Vec<Layer>>,
    pub display: Mutex<Option<String>>,
    /// The black-picture watchdog restarted capture once in the current black spell (not again until a picture).
    pub black_restarted: AtomicBool,
    /// The network side is behind the encoders (send backlog); shown in the tray tooltip.
    pub catching_up: AtomicBool,
}

impl Shared {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            status: Mutex::new(Status::Starting),
            started_ok: AtomicBool::new(false),
            last_change: Mutex::new(None),
            encode_us: AtomicU64::new(0),
            frames: AtomicU64::new(0),
            dropped: AtomicU64::new(0),
            encoder: Mutex::new(None),
            layers: Mutex::new(Vec::new()),
            display: Mutex::new(None),
            black_restarted: AtomicBool::new(false),
            catching_up: AtomicBool::new(false),
        })
    }
    fn set(&self, s: Status) {
        if let Ok(mut g) = self.status.lock() {
            *g = s;
        }
    }
}

/// What to capture.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    /// A screen by stable id (see `screens`), `name` for labels; with `region` from the config if `use_region`
    Display { id: String, name: String, use_region: bool },
    /// A top-level window (HWND as isize)
    Window { hwnd: isize, title: String },
}

impl Target {
    pub fn label(&self) -> String {
        match self {
            Target::Display { name, use_region: false, .. } => name.clone(),
            Target::Display { name, use_region: true, .. } => format!("Region of {name}"),
            Target::Window { title, .. } => format!("Window: {}", title.chars().take(40).collect::<String>()),
        }
    }
}

/// Runs until `stop` is set, reconnecting with backoff.
pub fn run(cfg: Config, target: Target, shared: Arc<Shared>, stop: Arc<AtomicBool>) {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    super::system::media_thread();
    let agent = crate::api::agent();
    let mut backoff = Duration::from_secs(1);
    while !stop.load(Ordering::Relaxed) {
        // A closed window does not come back: end here (the tray stops sharing, the relay drops the stream and viewers
        // get "waiting for the screen") instead of retrying a dead window with the last frame frozen on every phone.
        if window_closed(&target, window_exists) {
            tracing::info!("shared window closed; sharing stopped");
            shared.set(Status::WindowClosed);
            return;
        }
        if !desktop::screen_available() {
            // Locked: send nothing (viewers see "screen locked", not a black picture) and start a fresh capture
            // once the screen is back (a capture session from before the lock can stay black).
            shared.set(Status::Locked);
            tracing::info!("screen locked; waiting");
            while !desktop::screen_available() && !stop.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(500));
            }
            tracing::info!("screen unlocked; restarting capture");
            backoff = Duration::from_secs(1);
            continue;
        }
        shared.set(Status::Starting);
        let started = Instant::now();
        match session(&cfg, &target, &agent, &shared, &stop) {
            Err(e) if e.is::<Restart>() => {
                // Capture recovery (screen locked, display gone, GPU reset, black picture): start again now.
                tracing::info!("restarting capture: {e}");
                continue;
            }
            Err(e) => {
                tracing::warn!("stream stopped: {e:#}");
                shared.set(Status::Retrying(format!("{e}")));
            }
            Ok(()) => {}
        }
        if stop.load(Ordering::Relaxed) {
            break;
        }
        if started.elapsed() > Duration::from_secs(30) {
            backoff = Duration::from_secs(1);
        }
        let until = Instant::now() + backoff;
        while Instant::now() < until && !stop.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(100));
        }
        backoff = (backoff * 2).min(Duration::from_secs(15));
    }
    shared.set(Status::Stopped);
}

/// The target is a window and that window no longer exists (closed or its app exited). A minimised window still exists.
fn window_closed(target: &Target, exists: impl Fn(isize) -> bool) -> bool {
    matches!(target, Target::Window { hwnd, .. } if !exists(*hwnd))
}

fn window_exists(hwnd: isize) -> bool {
    unsafe { windows::Win32::UI::WindowsAndMessaging::IsWindow(Some(windows::Win32::Foundation::HWND(hwnd as _))) }
        .as_bool()
}

/// Ends a session to start a fresh capture right away (no backoff): see `run`.
#[derive(Debug)]
struct Restart(&'static str);

impl std::fmt::Display for Restart {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for Restart {}

struct FrameSignal {
    counter: Mutex<u64>,
    cv: Condvar,
    resized: AtomicBool,
}

struct LayerJob {
    index: usize,
    layer: Layer,
    gpu: Arc<Gpu>,
    capture_size: (u32, u32),
    crop: RECT,
    fps: u32,
    signal: Arc<FrameSignal>,
    sink: FrameSink,
    stop: Arc<AtomicBool>,
    shared: Arc<Shared>,
    top: bool,
}

fn session(cfg: &Config, target: &Target, agent: &ureq::Agent, shared: &Arc<Shared>, stop: &AtomicBool) -> Result<()> {
    let gpu = Arc::new(Gpu::new(cfg.gpu_priority)?);
    if let Ok(mut d) = shared.display.lock() {
        *d = Some(target.label());
    }
    let region = match target {
        Target::Display { use_region: true, .. } => cfg.region,
        _ => None,
    };

    let signal = Arc::new(FrameSignal { counter: Mutex::new(0), cv: Condvar::new(), resized: AtomicBool::new(false) });
    let staging_slot: Arc<RwLock<Option<ID3D11Texture2D>>> = Arc::new(RwLock::new(None));

    let capture = {
        let (signal, slot, context, shared) =
            (signal.clone(), staging_slot.clone(), gpu.context.clone(), shared.clone());
        let on_frame = move |tex: &ID3D11Texture2D| {
            let Ok(guard) = slot.write() else { return };
            let Some(staging) = guard.as_ref() else { return };
            let mut d = D3D11_TEXTURE2D_DESC::default();
            let mut s = D3D11_TEXTURE2D_DESC::default();
            unsafe {
                tex.GetDesc(&mut d);
                staging.GetDesc(&mut s);
            }
            if d.Width != s.Width || d.Height != s.Height {
                signal.resized.store(true, Ordering::Relaxed);
                signal.cv.notify_all();
                return;
            }
            unsafe { context.CopyResource(staging, tex) };
            drop(guard);
            if let Ok(mut t) = shared.last_change.lock() {
                *t = Some(Instant::now());
            }
            if let Ok(mut n) = signal.counter.lock() {
                *n += 1;
            }
            signal.cv.notify_all();
        };
        match target {
            Target::Display { id, name, .. } => {
                let mon = displays::find_id(id).ok_or_else(|| anyhow!("{name} is not connected"))?;
                Capture::start(&gpu, mon.handle, cfg.fps, on_frame).context("screen capture")?
            }
            Target::Window { hwnd, .. } => {
                Capture::start_window(&gpu, windows::Win32::Foundation::HWND(*hwnd as _), cfg.fps, on_frame)
                    .context("window capture (was it closed?)")?
            }
        }
    };

    let staging = staging_texture(&gpu, capture.width, capture.height)?;
    *staging_slot.write().map_err(|_| anyhow!("lock"))? = Some(staging.clone());
    let probe = BlackProbe::new(&gpu, capture.width, capture.height).ok();

    let crop = match region {
        Some(r) => RECT {
            left: r.x.clamp(0, capture.width as i32 - 2),
            top: r.y.clamp(0, capture.height as i32 - 2),
            right: (r.x + r.width as i32).clamp(2, capture.width as i32),
            bottom: (r.y + r.height as i32).clamp(2, capture.height as i32),
        },
        None => RECT { left: 0, top: 0, right: capture.width as i32, bottom: capture.height as i32 },
    };
    let layers = cfg.layers((crop.right - crop.left) as u32, (crop.bottom - crop.top) as u32);
    if let Ok(mut l) = shared.layers.lock() {
        *l = layers.clone();
    }
    tracing::info!(
        "capturing {} ({}x{}), area {:?}, layers {:?}",
        target.label(),
        capture.width,
        capture.height,
        crop,
        layers
    );

    shared.set(Status::Connecting);
    let rids: Vec<&str> = layers.iter().map(|l| l.rid).collect();
    let total_kbps: u32 = layers.iter().map(|l| l.kbps).sum();
    let publisher = whip::publish(agent, cfg.server(), &cfg.whip_url(), &cfg.device_token, &rids, total_kbps)?;

    drop(staging);
    // The layer threads blit from the staging texture under the read lock; the capture thread writes under the
    // write lock, so a frame is never overwritten mid-blit.
    let layer_stop = Arc::new(AtomicBool::new(false));
    let mut threads = Vec::new();
    for (index, layer) in layers.iter().copied().enumerate() {
        let job = LayerJob {
            index,
            layer,
            gpu: gpu.clone(),
            capture_size: (capture.width, capture.height),
            crop,
            fps: cfg.fps,
            signal: signal.clone(),
            sink: publisher.sink.clone(),
            stop: layer_stop.clone(),
            shared: shared.clone(),
            top: index == layers.len() - 1,
        };
        let slot = staging_slot.clone();
        threads.push(std::thread::Builder::new().name(format!("encode-{}", layer.rid)).spawn(move || {
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            }
            super::system::media_thread();
            run_layer(job, slot)
        })?);
    }

    let mut was_connected = false;
    let mut ended: Option<anyhow::Error> = None;
    let mut last_check = Instant::now();
    let mut black_since: Option<Instant> = None;
    loop {
        std::thread::sleep(Duration::from_millis(100));
        if last_check.elapsed() >= Duration::from_secs(1) {
            last_check = Instant::now();
            if let Some(reason) = needs_restart(&gpu, &capture, &staging_slot, probe.as_ref(), &mut black_since, shared)
            {
                ended = Some(Restart(reason).into());
                break;
            }
        }
        shared.catching_up.store(publisher.catching_up.load(Ordering::Relaxed), Ordering::Relaxed);
        let connected = publisher.connected.load(Ordering::Relaxed);
        if connected != was_connected {
            shared.set(if connected { Status::Streaming } else { Status::Connecting });
            was_connected = connected;
        }
        if stop.load(Ordering::Relaxed) || publisher.is_finished() {
            break;
        }
        if signal.resized.load(Ordering::Relaxed) {
            ended = Some(anyhow!("display resolution changed"));
            break;
        }
        if threads.iter().any(|t| t.is_finished()) {
            break;
        }
    }
    layer_stop.store(true, Ordering::Relaxed);
    signal.cv.notify_all();
    for t in threads {
        match t.join() {
            Ok(Err(e)) if ended.is_none() => ended = Some(e),
            Err(_) if ended.is_none() => ended = Some(anyhow!("encoder thread panicked")),
            _ => {}
        }
    }
    drop(capture);
    let net = publisher.stop();
    if stop.load(Ordering::Relaxed) {
        return Ok(());
    }
    if let Some(e) = ended {
        return Err(e);
    }
    net?;
    bail!("relay session ended")
}

/// Once a second: does the capture need a fresh start? Screen locked (or console taken), display/window gone,
/// GPU device lost (driver update/reset), or a black picture for 5 s while the screen is ours (a capture that
/// did not recover by itself; restarted once per black spell, so a genuinely black slide is left alone).
fn needs_restart(
    gpu: &Gpu,
    capture: &Capture,
    slot: &RwLock<Option<ID3D11Texture2D>>,
    probe: Option<&BlackProbe>,
    black_since: &mut Option<Instant>,
    shared: &Shared,
) -> Option<&'static str> {
    if !desktop::screen_available() {
        return Some("screen locked");
    }
    if capture.closed.load(Ordering::Relaxed) {
        return Some("display or window closed");
    }
    if unsafe { gpu.device.GetDeviceRemovedReason() }.is_err() {
        return Some("GPU device lost");
    }
    let black = probe.and_then(|p| {
        let guard = slot.read().ok()?;
        p.is_black(gpu, guard.as_ref()?).ok()
    });
    match black {
        Some(true) => {
            let since = *black_since.get_or_insert_with(Instant::now);
            if since.elapsed() >= Duration::from_secs(5) && !shared.black_restarted.swap(true, Ordering::Relaxed) {
                return Some("black picture for 5 s");
            }
        }
        Some(false) => {
            *black_since = None;
            shared.black_restarted.store(false, Ordering::Relaxed);
        }
        None => {}
    }
    None
}

/// One simulcast layer: blit the staging texture to this layer's size, encode, hand frames to the network.
fn run_layer(job: LayerJob, slot: Arc<RwLock<Option<ID3D11Texture2D>>>) -> Result<()> {
    let staging = slot.read().map_err(|_| anyhow!("lock"))?.clone().ok_or_else(|| anyhow!("no staging texture"))?;
    let (cw, ch) = job.capture_size;
    let mut converter = Converter::new(&job.gpu, &staging, cw, ch, job.crop, job.layer.width, job.layer.height, 6)?;
    let mut encoder = Encoder::new(&job.gpu, job.layer.width, job.layer.height, job.fps, job.layer.kbps * 1000)?;
    if job.top {
        job.shared.started_ok.store(true, Ordering::Relaxed);
        if let Ok(mut e) = job.shared.encoder.lock() {
            *e = Some(encoder.name.clone());
        }
    }

    let start = Instant::now();
    let frame_interval = Duration::from_secs_f64(1.0 / f64::from(job.fps.max(1)));
    // Static screens produce no new frames; repeat the last one at 5 fps so the encoder keeps producing (and can
    // answer keyframe requests) and new viewers get a picture.
    let repeat_after = Duration::from_millis(200);
    // After a change (new slide), repeat at the full frame rate for a moment: each repeat lets the encoder refine
    // the text it could not afford in the first frame, so a new slide is sharp within ~1 s instead of ~5 s.
    let refine_for = Duration::from_secs(1);
    // Keyframes: on request (PLI/FIR from the SFU, e.g. when a viewer joins or moves to this layer), at most every
    // 250 ms, and every 20 s regardless as a safety net. Not more often: each keyframe of a text slide restarts its
    // quality from what one frame's bits allow (with a 2 s interval the text visibly blurred every 2 s).
    let keyframe_safety = Duration::from_secs(20);
    let mut last_idr = Instant::now();
    let mut last_input = Instant::now() - repeat_after;
    let mut last_change = Instant::now();
    let mut last_seen = 0u64;
    let in_flight: Mutex<VecDeque<(i64, Instant)>> = Mutex::new(VecDeque::new());

    loop {
        let since_idr = last_idr.elapsed();
        let requested = since_idr >= Duration::from_millis(250)
            && job.sink.keyframe_request.get(job.index).is_some_and(|k| k.swap(false, Ordering::Relaxed));
        if requested || since_idr >= keyframe_safety {
            encoder.force_keyframe();
            last_idr = Instant::now();
        }
        let mut next_input = || -> Option<(ID3D11Texture2D, i64)> {
            loop {
                if job.stop.load(Ordering::Relaxed) {
                    return None;
                }
                let since = last_input.elapsed();
                if since < frame_interval {
                    std::thread::sleep(frame_interval - since);
                }
                let repeat = if last_change.elapsed() < refine_for { frame_interval } else { repeat_after };
                let n = {
                    let guard = job.signal.counter.lock().ok()?;
                    let wait = repeat.min(Duration::from_millis(50));
                    let (guard, _) = job.signal.cv.wait_timeout_while(guard, wait, |n| *n == last_seen).ok()?;
                    *guard
                };
                if n != last_seen || last_input.elapsed() >= repeat {
                    if n != last_seen {
                        last_change = Instant::now();
                    }
                    last_seen = n;
                    last_input = Instant::now();
                    // Read lock: the capture thread does not overwrite the staging texture during the blit.
                    let tex = {
                        let _read = slot.read().ok()?;
                        converter.convert().ok()?
                    };
                    let hns = (start.elapsed().as_nanos() / 100) as i64;
                    if let Ok(mut q) = in_flight.lock() {
                        q.push_back((hns, Instant::now()));
                        if q.len() > 32 {
                            q.pop_front();
                        }
                    }
                    return Some((tex, hns));
                }
            }
        };
        let mut output = |e: super::encoder::Encoded| {
            if job.top {
                if let Ok(mut q) = in_flight.lock() {
                    if let Some(pos) = q.iter().position(|(t, _)| *t == e.time) {
                        let us = q[pos].1.elapsed().as_micros() as u64;
                        let avg = job.shared.encode_us.load(Ordering::Relaxed);
                        job.shared.encode_us.store(if avg == 0 { us } else { (avg * 9 + us) / 10 }, Ordering::Relaxed);
                        q.drain(..=pos);
                    }
                }
                job.shared.frames.fetch_add(1, Ordering::Relaxed);
            }
            let rtp = (e.time.max(0) as u64) * 9 / 1000;
            if !job.sink.send(whip::Frame { layer: job.index, data: e.data, rtp_90k: rtp }) {
                job.shared.dropped.fetch_add(1, Ordering::Relaxed);
            }
        };
        match encoder.step(&mut next_input, &mut output)? {
            true => {}
            false => return Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, SW_MINIMIZE, ShowWindow, WINDOW_EX_STYLE, WS_OVERLAPPEDWINDOW,
    };
    use windows::core::w;

    #[test]
    fn only_a_gone_window_ends_sharing() {
        let win = Target::Window { hwnd: 42, title: "Slides".into() };
        assert!(window_closed(&win, |_| false));
        assert!(!window_closed(&win, |_| true));
        let screen = Target::Display { id: "a".into(), name: "Screen 1".into(), use_region: false };
        assert!(!window_closed(&screen, |_| false));
    }

    #[test]
    fn real_window_minimised_then_closed() {
        let hwnd = unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("STATIC"),
                w!("roomcast test"),
                WS_OVERLAPPEDWINDOW,
                0,
                0,
                200,
                100,
                None,
                None,
                None,
                None,
            )
        }
        .expect("create window");
        let target = Target::Window { hwnd: hwnd.0 as isize, title: "roomcast test".into() };
        assert!(!window_closed(&target, window_exists));
        let _ = unsafe { ShowWindow(hwnd, SW_MINIMIZE) };
        assert!(!window_closed(&target, window_exists), "minimised is not closed");
        unsafe { DestroyWindow(hwnd) }.expect("destroy window");
        assert!(window_closed(&target, window_exists), "closed window ends sharing");
    }
}
