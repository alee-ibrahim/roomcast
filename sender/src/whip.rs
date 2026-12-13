//! WHIP publisher on str0m (sans-IO WebRTC): one UDP socket, one send-only H.264 track with simulcast layers
//! (rids h/f: 720p and full; LiveKit maps two layers to low/high).

use crate::api::VERSION;
use anyhow::{Context, Result, anyhow, bail};
use std::io::ErrorKind;
use std::net::{IpAddr, SocketAddr, ToSocketAddrs, UdpSocket};
use std::sync::Arc;
use std::sync::Once;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, SyncSender, TrySendError, sync_channel};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use str0m::bwe::Bitrate;
use str0m::change::{SdpAnswer, SdpPendingOffer};
use str0m::format::Codec;
use str0m::media::{Direction, MediaKind, MediaTime, Mid, Rid, Simulcast, SimulcastLayer};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};

/// One encoded access unit (Annex B) of one layer, timestamped on the 90 kHz RTP clock.
pub struct Frame {
    pub layer: usize,
    pub data: Vec<u8>,
    pub rtp_90k: u64,
}

/// Cloneable handle the encoder threads use to hand frames to the network thread.
#[derive(Clone)]
pub struct FrameSink {
    tx: SyncSender<Frame>,
    /// Per layer: set when a viewer (through the SFU) asks for a keyframe; the layer's encoder clears it.
    pub keyframe_request: Arc<Vec<AtomicBool>>,
}

impl FrameSink {
    /// Queues a frame; drops it when the network side is behind (never blocks an encoder).
    pub fn send(&self, frame: Frame) -> bool {
        let layer = frame.layer;
        match self.tx.try_send(frame) {
            Ok(()) => true,
            Err(TrySendError::Full(_)) => {
                if let Some(k) = self.keyframe_request.get(layer) {
                    k.store(true, Ordering::Relaxed);
                }
                true
            }
            Err(TrySendError::Disconnected(_)) => false,
        }
    }
}

/// Handle to a running WHIP session.
pub struct Publisher {
    pub sink: FrameSink,
    pub connected: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<Result<()>>>,
}

impl Publisher {
    pub fn is_finished(&self) -> bool {
        self.thread.as_ref().is_none_or(|t| t.is_finished())
    }

    /// Stops the session and returns how it ended.
    pub fn stop(mut self) -> Result<()> {
        self.stop.store(true, Ordering::Relaxed);
        match self.thread.take() {
            Some(t) => t.join().map_err(|_| anyhow!("publisher thread panicked"))?,
            None => Ok(()),
        }
    }
}

impl Drop for Publisher {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

static CRYPTO: Once = Once::new();

/// How long a connected relay may stay completely silent before the session is torn down and re-established.
const RELAY_SILENCE: Duration = Duration::from_secs(10);

/// The local address the OS would use to reach `host` (used for our ICE host candidate).
fn local_ip_towards(server_url: &str) -> Result<IpAddr> {
    let rest = server_url.split("://").nth(1).unwrap_or(server_url);
    let authority = rest.split('/').next().unwrap_or(rest);
    let default_port = if server_url.starts_with("https") { 443 } else { 80 };
    let target = if authority.contains(':') && !authority.ends_with(']') {
        authority.to_string()
    } else {
        format!("{authority}:{default_port}")
    };
    let addr = target
        .to_socket_addrs()
        .context("cannot resolve the server")?
        .find(SocketAddr::is_ipv4)
        .ok_or_else(|| anyhow!("server has no IPv4 address"))?;
    let probe = UdpSocket::bind("0.0.0.0:0")?;
    probe.connect(addr)?;
    Ok(probe.local_addr()?.ip())
}

/// Starts a WHIP session; `rids` are the simulcast layers, lowest first (e.g. ["h", "f"]), or one entry for
/// no simulcast. Returns once the SDP exchange is done (ICE/DTLS continue in the thread).
pub fn publish(
    agent: &ureq::Agent,
    server_url: &str,
    whip_url: &str,
    token: &str,
    rids: &[&str],
    total_kbps: u32,
) -> Result<Publisher> {
    CRYPTO.call_once(|| str0m::crypto::from_feature_flags().install_process_default());

    let ip = local_ip_towards(server_url)?;
    let socket = UdpSocket::bind(SocketAddr::new(ip, 0)).context("cannot open a UDP socket")?;
    let local = socket.local_addr()?;

    // Bandwidth estimation also turns on str0m's pacer: a keyframe is ~100+ packets, and sent as one burst it
    // overflows buffers on the way (lossy upstream -> frozen pictures for viewers). Start the estimate above the
    // sum of the layers so pacing smooths bursts without holding the stream back.
    let mut rtc = Rtc::builder()
        .clear_codecs()
        .enable_h264(true)
        .enable_bwe(Some(Bitrate::kbps(u64::from(total_kbps.max(1000)) * 3 / 2)))
        .set_send_buffer_video(4000)
        .build(Instant::now());
    rtc.add_local_candidate(Candidate::host(local, "udp").map_err(|e| anyhow!("candidate: {e:?}"))?);

    let simulcast = (rids.len() > 1).then(|| {
        let mut s = Simulcast::new();
        for r in rids {
            s.add_send_layer(SimulcastLayer::new(r));
        }
        s
    });
    let mut api = rtc.sdp_api();
    let mid =
        api.add_media(MediaKind::Video, Direction::SendOnly, Some("roomcast".into()), Some("screen".into()), simulcast);
    let (offer, pending): (_, SdpPendingOffer) = api.apply().ok_or_else(|| anyhow!("no SDP offer"))?;

    let mut res = agent
        .post(whip_url)
        .header("content-type", "application/sdp")
        .header("authorization", &format!("Bearer {token}"))
        .header("x-roomcast-sender-version", VERSION)
        .send(offer.to_sdp_string())
        .context("WHIP request failed")?;
    let location = res.headers().get("location").and_then(|v| v.to_str().ok()).map(str::to_string);
    let answer_sdp = res.body_mut().read_to_string().context("WHIP answer")?;
    let answer = SdpAnswer::from_sdp_string(&answer_sdp).map_err(|e| anyhow!("bad SDP answer: {e:?}"))?;
    rtc.sdp_api().accept_answer(pending, answer).map_err(|e| anyhow!("SDP answer rejected: {e:?}"))?;

    let (tx, rx) = sync_channel::<Frame>(8 * rids.len().max(1));
    let keyframe_request: Arc<Vec<AtomicBool>> = Arc::new(rids.iter().map(|_| AtomicBool::new(true)).collect());
    let connected = Arc::new(AtomicBool::new(false));
    let stop = Arc::new(AtomicBool::new(false));
    let resource =
        location.map(|l| if l.starts_with("http") { l } else { format!("{}{}", server_url.trim_end_matches('/'), l) });
    let rid_list: Vec<Rid> = rids.iter().map(|r| Rid::from(*r)).collect();
    let use_rid = rids.len() > 1;
    let (k, c, s, a, t) = (keyframe_request.clone(), connected.clone(), stop.clone(), agent.clone(), token.to_string());
    let thread = std::thread::Builder::new().name("whip".into()).spawn(move || {
        let r = run(rtc, socket, mid, rx, &rid_list, use_rid, &k, &c, &s);
        c.store(false, Ordering::Relaxed);
        if let Some(url) = resource {
            let _ = a.delete(&url).header("authorization", &format!("Bearer {t}")).call();
        }
        r
    })?;
    Ok(Publisher { sink: FrameSink { tx, keyframe_request }, connected, stop, thread: Some(thread) })
}

#[allow(clippy::too_many_arguments)]
fn run(
    mut rtc: Rtc,
    socket: UdpSocket,
    mid: Mid,
    rx: Receiver<Frame>,
    rids: &[Rid],
    use_rid: bool,
    keyframe_request: &[AtomicBool],
    connected: &AtomicBool,
    stop: &AtomicBool,
) -> Result<()> {
    let mut buf = vec![0u8; 2000];
    let local = socket.local_addr()?;
    let started = Instant::now();
    let mut last_rx = Instant::now();
    let request_all = || keyframe_request.iter().for_each(|k| k.store(true, Ordering::Relaxed));
    loop {
        if stop.load(Ordering::Relaxed) {
            rtc.disconnect();
            return Ok(());
        }
        if !connected.load(Ordering::Relaxed) && started.elapsed() > Duration::from_secs(15) {
            bail!("could not connect to the relay (UDP 7882 / TCP 7881 blocked?)");
        }
        // Watchdog: a connected relay answers STUN consent checks and sends RTCP every second or so. If nothing at
        // all arrives for RELAY_SILENCE (relay restarted, network gone), str0m may never report a disconnect; tear
        // down so the pipeline reconnects with backoff and the tray shows "Retrying".
        if connected.load(Ordering::Relaxed) && last_rx.elapsed() > RELAY_SILENCE {
            bail!("relay not responding (nothing received for {} s)", RELAY_SILENCE.as_secs());
        }

        // Hand queued frames to str0m (it packetises and paces them).
        while let Ok(frame) = rx.try_recv() {
            if !connected.load(Ordering::Relaxed) {
                continue;
            }
            if let Some(writer) = rtc.writer(mid) {
                let pt = writer.payload_params().find(|p| p.spec().codec == Codec::H264).map(|p| p.pt());
                if let Some(pt) = pt {
                    let writer = match (use_rid, rids.get(frame.layer)) {
                        (true, Some(rid)) => writer.rid(*rid),
                        _ => writer,
                    };
                    writer
                        .write(pt, Instant::now(), MediaTime::from_90khz(frame.rtp_90k), frame.data)
                        .map_err(|e| anyhow!("write: {e:?}"))?;
                }
            }
        }

        let timeout = match rtc.poll_output().map_err(|e| anyhow!("rtc: {e:?}"))? {
            Output::Timeout(t) => t,
            Output::Transmit(t) => {
                if let Err(e) = socket.send_to(&t.contents, t.destination) {
                    tracing::debug!("send_to: {e}");
                }
                continue;
            }
            Output::Event(e) => {
                match e {
                    Event::Connected => {
                        tracing::info!("relay connected");
                        connected.store(true, Ordering::Relaxed);
                        request_all();
                    }
                    Event::IceConnectionStateChange(IceConnectionState::Disconnected) => {
                        bail!("relay connection lost");
                    }
                    Event::KeyframeRequest(req) => match req.rid.and_then(|r| rids.iter().position(|x| *x == r)) {
                        Some(i) => keyframe_request[i].store(true, Ordering::Relaxed),
                        None => request_all(),
                    },
                    _ => {}
                }
                continue;
            }
        };

        // Wake at least every 5 ms to pick up new frames.
        let wait = timeout
            .saturating_duration_since(Instant::now())
            .min(Duration::from_millis(5))
            .max(Duration::from_millis(1));
        socket.set_read_timeout(Some(wait))?;
        let input = match socket.recv_from(&mut buf) {
            Ok((n, source)) => {
                last_rx = Instant::now();
                Input::Receive(
                    Instant::now(),
                    Receive {
                        proto: Protocol::Udp,
                        source,
                        destination: local,
                        contents: buf[..n].try_into().map_err(|e| anyhow!("datagram: {e:?}"))?,
                    },
                )
            }
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::ConnectionReset) => {
                Input::Timeout(Instant::now())
            }
            Err(e) => return Err(e.into()),
        };
        rtc.handle_input(input).map_err(|e| anyhow!("rtc input: {e:?}"))?;
    }
}
