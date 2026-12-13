//! capture -> GPU convert -> hardware encode -> WHIP, with reconnects. Runs on its own thread.

use super::capture::Capture;
use super::displays;
use super::encoder::Encoder;
use super::gpu::{Converter, Gpu};
use crate::config::Config;
use crate::whip;
use anyhow::{Context, Result, anyhow, bail};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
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
    Stopped,
}

impl Status {
    pub fn label(&self) -> String {
        match self {
            Status::Starting => "Starting".into(),
            Status::Connecting => "Connecting to the relay".into(),
            Status::Streaming => "Streaming".into(),
            Status::Retrying(e) => format!("Retrying: {e}"),
            Status::Stopped => "Paused".into(),
        }
    }
}

pub struct Shared {
    pub status: Mutex<Status>,
    /// Set once capture + encoder are up at least once (update health check).
    pub started_ok: AtomicBool,
}

impl Shared {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { status: Mutex::new(Status::Starting), started_ok: AtomicBool::new(false) })
    }
    fn set(&self, s: Status) {
        if let Ok(mut g) = self.status.lock() {
            *g = s;
        }
    }
}

/// Runs until `stop` is set, reconnecting with backoff.
pub fn run(cfg: Config, shared: Arc<Shared>, stop: Arc<AtomicBool>) {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    let agent = crate::api::agent();
    let mut backoff = Duration::from_secs(1);
    while !stop.load(Ordering::Relaxed) {
        shared.set(Status::Starting);
        let started = Instant::now();
        match session(&cfg, &agent, &shared, &stop) {
            Ok(()) => {}
            Err(e) => {
                tracing::warn!("stream stopped: {e:#}");
                shared.set(Status::Retrying(format!("{e}")));
            }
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

struct FrameSignal {
    counter: Mutex<u64>,
    cv: Condvar,
    resized: AtomicBool,
}

fn session(cfg: &Config, agent: &ureq::Agent, shared: &Shared, stop: &AtomicBool) -> Result<()> {
    let display = displays::find(cfg.display).ok_or_else(|| anyhow!("display {} not found", cfg.display))?;
    let gpu = Gpu::new(cfg.gpu_priority)?;

    let signal = Arc::new(FrameSignal { counter: Mutex::new(0), cv: Condvar::new(), resized: AtomicBool::new(false) });
    let converter: Arc<Mutex<Option<Converter>>> = Arc::new(Mutex::new(None));

    let capture = {
        let (signal, converter, context) = (signal.clone(), converter.clone(), gpu.context.clone());
        Capture::start(&gpu, display.handle, cfg.fps, move |tex| {
            let Ok(guard) = converter.lock() else { return };
            let Some(conv) = guard.as_ref() else { return };
            let mut d = D3D11_TEXTURE2D_DESC::default();
            let mut s = D3D11_TEXTURE2D_DESC::default();
            unsafe {
                tex.GetDesc(&mut d);
                conv.staging.GetDesc(&mut s);
            }
            if d.Width != s.Width || d.Height != s.Height {
                signal.resized.store(true, Ordering::Relaxed);
                signal.cv.notify_all();
                return;
            }
            unsafe { context.CopyResource(&conv.staging, tex) };
            drop(guard);
            if let Ok(mut n) = signal.counter.lock() {
                *n += 1;
            }
            signal.cv.notify_all();
        })
        .context("screen capture")?
    };

    let crop = match cfg.region {
        Some(r) => RECT {
            left: r.x.clamp(0, capture.width as i32 - 2),
            top: r.y.clamp(0, capture.height as i32 - 2),
            right: (r.x + r.width as i32).clamp(2, capture.width as i32),
            bottom: (r.y + r.height as i32).clamp(2, capture.height as i32),
        },
        None => RECT { left: 0, top: 0, right: capture.width as i32, bottom: capture.height as i32 },
    };
    let (out_w, out_h) = cfg.output_size((crop.right - crop.left) as u32, (crop.bottom - crop.top) as u32);
    *converter.lock().map_err(|_| anyhow!("lock"))? =
        Some(Converter::new(&gpu, capture.width, capture.height, crop, out_w, out_h, 6)?);
    let mut encoder = Encoder::new(&gpu, out_w, out_h, cfg.fps, cfg.bitrate_kbps * 1000)?;
    shared.started_ok.store(true, Ordering::Relaxed);
    tracing::info!(
        "capturing {} ({}x{}), area {:?}, encoding {out_w}x{out_h} with {}",
        display.name,
        capture.width,
        capture.height,
        crop,
        encoder.name
    );

    shared.set(Status::Connecting);
    let publisher = whip::publish(agent, cfg.server(), &cfg.whip_url(), &cfg.device_token)?;

    let start = Instant::now();
    let frame_interval = Duration::from_secs_f64(1.0 / f64::from(cfg.fps));
    // Static screens produce no new frames; repeat the last one this often so late joiners still get pictures.
    let repeat_after = Duration::from_millis(250);
    let mut last_input = Instant::now() - repeat_after;
    let mut last_seen = 0u64;
    let mut ended: Option<anyhow::Error> = None;
    let mut was_connected = false;

    loop {
        if publisher.keyframe_request.swap(false, Ordering::Relaxed) {
            encoder.force_keyframe();
        }
        let connected = publisher.connected.load(Ordering::Relaxed);
        if connected != was_connected {
            shared.set(if connected { Status::Streaming } else { Status::Connecting });
            was_connected = connected;
        }

        let mut next_input = || -> Option<(ID3D11Texture2D, i64)> {
            loop {
                if stop.load(Ordering::Relaxed) || publisher.is_finished() {
                    return None;
                }
                if signal.resized.load(Ordering::Relaxed) {
                    ended = Some(anyhow!("display resolution changed"));
                    return None;
                }
                // Never faster than the configured frame rate.
                let since = last_input.elapsed();
                if since < frame_interval {
                    std::thread::sleep(frame_interval - since);
                }
                let n = {
                    let guard = signal.counter.lock().ok()?;
                    let (guard, _) =
                        signal.cv.wait_timeout_while(guard, Duration::from_millis(50), |n| *n == last_seen).ok()?;
                    *guard
                };
                let fresh = n != last_seen;
                if fresh || last_input.elapsed() >= repeat_after {
                    last_seen = n;
                    last_input = Instant::now();
                    let tex = converter.lock().ok()?.as_mut()?.convert().ok()?;
                    let hns = (start.elapsed().as_nanos() / 100) as i64;
                    return Some((tex, hns));
                }
            }
        };
        let mut output = |e: super::encoder::Encoded| {
            let rtp = (e.time.max(0) as u64) * 9 / 1000;
            publisher.send(whip::Frame { data: e.data, rtp_90k: rtp });
        };
        match encoder.step(&mut next_input, &mut output) {
            Ok(true) => {}
            Ok(false) => break,
            Err(e) => {
                ended = Some(e);
                break;
            }
        }
    }

    drop(capture);
    let net = publisher.stop();
    if let Some(e) = ended {
        return Err(e);
    }
    if stop.load(Ordering::Relaxed) {
        return Ok(());
    }
    net?;
    bail!("relay session ended")
}
