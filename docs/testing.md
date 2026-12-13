# Testing latency and quality

## Targets (venue LAN, phones on Wi-Fi)

| Metric | Target | Expected |
|---|---|---|
| Glass-to-glass latency, p95 | **< 500 ms** | 150–300 ms |
| Time to first picture after scanning | < 2 s | ~1 s |
| Laptop ↔ PC source switch on phones | < 1 s, no black gap | |
| Phone on weak Wi-Fi / mobile data | drops to a lower layer instead of stalling | |
| Reconnect after a Wi-Fi drop | < 5 s | |
| Freezes over 10 minutes | 0 | |
| Sender CPU / GPU Video Encode load (3 layers) | < 5 % / < 5 % | shown per sender in the admin |
| Dropped frames in Resolume while sending | none | |

## Manual test with real hardware

1. Server running (local mode), room created, both senders configured and **Streaming** in the tray.
2. On the sender machine: tray → **Measurement pattern**. A thin black/white strip appears at the bottom-left of the
   captured area; it encodes the server-synced clock every frame.
3. On 2–3 phones (iPhone Safari, Android Chrome) on the venue Wi-Fi: scan the room QR, then add `?diag=1` to the
   address (or triple-tap the video). The diagnostics panel shows **glass-to-glass**, the simulcast **layer**,
   startup, fps, bitrate, RTT, jitter, jitter buffer, loss, freezes and reconnects. The admin room page shows the same
   per viewer, plus averages and the layer mix; the Senders page shows each sender's CPU, GPU encode %, encode time.
4. Check, writing down the numbers:
   - latency p50/p95 for 5 minutes on the laptop source, then 5 minutes on the PC source;
   - automatic source: unplug the laptop's HDMI from the VX2000 Pro and plug it back: phones go to the PC and back
     to the laptop within a few seconds, without black; then the manual override in the admin 5 times;
   - throttle one phone (move far away or use mobile data): its layer drops to Medium/Low instead of freezing;
   - walk to the far end of the room (weakest Wi-Fi): latency and loss;
   - toggle a phone's Wi-Fi off/on: reconnect time;
   - Task Manager on both machines: CPU, GPU "Video Encode" engine, and Resolume's own fps counter.
5. Cross-check with a camera: film the wall and a phone together next to a millisecond stopwatch on the wall (or the
   measurement strip); compare frame by frame. This catches clock-sync errors in the built-in estimate.
6. Turn the measurement pattern off before the event.

## Automated test (CI)

`.github/workflows/latency.yml` runs on every push and can be started by hand (optionally with a subset of
scenarios). It starts the real stack with host networking on a GitHub runner and runs `apps/web/e2e/latency.spec.ts`:

- a headless Chromium **publisher** draws the barcode of `Date.now()` on a 1080×1920 canvas at 30 fps and publishes
  it with WHIP as 3-layer simulcast (H.264 if the browser has it, else VP8), with a seeded device token;
- 3 **measuring viewers** open the real viewer page with `?diag=1` and decode the barcode → latency samples and
  startup times;
- **load viewers** from LiveKit's load tester (`lk perf load-test --subscribers N`) bring the room to 30 and 100;
- scenarios: baseline, 30 viewers, 100 viewers, `tc netem` 20±5 ms + 1 % loss, 50±20 ms + 3 % loss (applied to the
  loopback, so each figure includes the delay twice: publisher → relay and relay → viewer).

The report (`report.md`, `report.json`, stack logs) is the `latency-report` artifact and the job summary.

The CI publisher uses the browser's software encoder, so CI measures relay + network + player behaviour; the
hardware-encode path is covered by the manual test above.
