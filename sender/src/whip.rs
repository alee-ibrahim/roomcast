//! WHIP publisher on str0m (sans-IO WebRTC): one UDP socket, one send-only H.264 track.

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
use str0m::change::{SdpAnswer, SdpPendingOffer};
use str0m::format::Codec;
use str0m::media::{Direction, MediaKind, MediaTime, Mid};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};

/// One encoded access unit (Annex B), timestamped on the 90 kHz RTP clock.
pub struct Frame {
    pub data: Vec<u8>,
    pub rtp_90k: u64,
}

/// Handle to a running WHIP session.
pub struct Publisher {
    tx: SyncSender<Frame>,
    /// Set when a viewer (through the relay) asks for a keyframe; the encoder clears it.
    pub keyframe_request: Arc<AtomicBool>,
    pub connected: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<Result<()>>>,
}

impl Publisher {
    /// Queues a frame; drops it when the network side is behind (never blocks the encoder).
    pub fn send(&self, frame: Frame) -> bool {
        match self.tx.try_send(frame) {
            Ok(()) => true,
            Err(TrySendError::Full(_)) => {
                self.keyframe_request.store(true, Ordering::Relaxed);
                true
            }
            Err(TrySendError::Disconnected(_)) => false,
        }
    }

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

/// Starts a WHIP session to `whip_url`; returns once the SDP exchange is done (ICE/DTLS continue in the thread).
pub fn publish(agent: &ureq::Agent, server_url: &str, whip_url: &str, token: &str) -> Result<Publisher> {
    CRYPTO.call_once(|| str0m::crypto::from_feature_flags().install_process_default());

    let ip = local_ip_towards(server_url)?;
    let socket = UdpSocket::bind(SocketAddr::new(ip, 0)).context("cannot open a UDP socket")?;
    let local = socket.local_addr()?;

    let mut rtc = Rtc::builder().clear_codecs().enable_h264(true).build(Instant::now());
    rtc.add_local_candidate(Candidate::host(local, "udp").map_err(|e| anyhow!("candidate: {e:?}"))?);

    let mut api = rtc.sdp_api();
    let mid = api.add_media(
        MediaKind::Video,
        Direction::SendOnly,
        Some("roomcast".to_string()),
        Some("screen".to_string()),
        None,
    );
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

    let (tx, rx) = sync_channel::<Frame>(8);
    let keyframe_request = Arc::new(AtomicBool::new(true));
    let connected = Arc::new(AtomicBool::new(false));
    let stop = Arc::new(AtomicBool::new(false));
    let resource =
        location.map(|l| if l.starts_with("http") { l } else { format!("{}{}", server_url.trim_end_matches('/'), l) });
    let (k, c, s, a) = (keyframe_request.clone(), connected.clone(), stop.clone(), agent.clone());
    let thread = std::thread::Builder::new().name("whip".into()).spawn(move || {
        let r = run(rtc, socket, mid, rx, &k, &c, &s);
        c.store(false, Ordering::Relaxed);
        if let Some(url) = resource {
            let _ = a.delete(&url).call();
        }
        r
    })?;
    Ok(Publisher { tx, keyframe_request, connected, stop, thread: Some(thread) })
}

fn run(
    mut rtc: Rtc,
    socket: UdpSocket,
    mid: Mid,
    rx: Receiver<Frame>,
    keyframe_request: &AtomicBool,
    connected: &AtomicBool,
    stop: &AtomicBool,
) -> Result<()> {
    let mut buf = vec![0u8; 2000];
    let local = socket.local_addr()?;
    let started = Instant::now();
    loop {
        if stop.load(Ordering::Relaxed) {
            rtc.disconnect();
            return Ok(());
        }
        if !connected.load(Ordering::Relaxed) && started.elapsed() > Duration::from_secs(15) {
            bail!("could not connect to the relay (UDP 8189 blocked?)");
        }

        // Hand queued frames to str0m (it packetises and paces them).
        while let Ok(frame) = rx.try_recv() {
            if !connected.load(Ordering::Relaxed) {
                continue;
            }
            if let Some(writer) = rtc.writer(mid) {
                let pt = writer.payload_params().find(|p| p.spec().codec == Codec::H264).map(|p| p.pt());
                if let Some(pt) = pt {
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
                        keyframe_request.store(true, Ordering::Relaxed);
                    }
                    Event::IceConnectionStateChange(IceConnectionState::Disconnected) => {
                        bail!("relay connection lost");
                    }
                    Event::KeyframeRequest(_) => keyframe_request.store(true, Ordering::Relaxed),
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
            Ok((n, source)) => Input::Receive(
                Instant::now(),
                Receive {
                    proto: Protocol::Udp,
                    source,
                    destination: local,
                    contents: buf[..n].try_into().map_err(|e| anyhow!("datagram: {e:?}"))?,
                },
            ),
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => Input::Timeout(Instant::now()),
            Err(e) if e.kind() == ErrorKind::ConnectionReset => Input::Timeout(Instant::now()),
            Err(e) => return Err(e.into()),
        };
        rtc.handle_input(input).map_err(|e| anyhow!("rtc input: {e:?}"))?;
    }
}
