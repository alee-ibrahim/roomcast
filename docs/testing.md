# Testing latency and quality

## Targets (venue LAN, phones on Wi-Fi)

| Metric | Target | Expected |
|---|---|---|
| Glass-to-glass latency, p95 | **< 500 ms** | 150–300 ms |
| Time to first picture after scanning | < 2 s | ~1 s |
| Room with two machines: laptop starts/stops sharing, phones on the room's link follow | < 1 s, no black gap | |
| Phone on weak Wi-Fi / mobile data | drops to 720p (or fewer fps) instead of stalling; text stays readable | |
| Reconnect after a Wi-Fi drop | < 5 s | |
| Freezes over 10 minutes | 0 | |
| Sender CPU / GPU Video Encode load (2 layers) | < 5 % / < 5 % | shown per sender in the admin |
| Dropped frames in Resolume while sending | none | |

## Manual test with real hardware

1. Server running (local mode), machines added; the wall PC with "Start sharing automatically" on, the laptop in the
   same room.
2. The Windows sender draws nothing on the screen (no measurement strip since 0.1.15), so glass-to-glass needs a
   source that shows the timing strip itself: the CI publisher (below), or a camera cross-check (step 5).
3. On 2–3 phones (iPhone Safari, Android Chrome) on the venue Wi-Fi: scan the PC's QR, then add `?diag=1` to the
   address (or triple-tap the video). The diagnostics panel shows **glass-to-glass**, the simulcast **layer**,
   startup, fps, bitrate, RTT, jitter, jitter buffer, loss, freezes and reconnects. The admin machine page shows the same
   per viewer, plus averages and the layer mix, and the machine's CPU, GPU encode % and encode time.
4. Check, writing down the numbers:
   - latency p50/p95 for 5 minutes on the laptop source, then 5 minutes on the PC source;
   - room switch: on the laptop, Share / Stop sharing 5 times: phones on the room's link go to the laptop and back within a
     second, without black;
   - throttle one phone (move far away or use mobile data): its layer drops to 720p instead of freezing;
   - walk to the far end of the room (weakest Wi-Fi): latency and loss;
   - toggle a phone's Wi-Fi off/on: reconnect time;
   - Task Manager on both machines: CPU, GPU "Video Encode" engine, and Resolume's own fps counter.
5. Cross-check with a camera: film the wall and a phone together next to a millisecond stopwatch on the wall (or the
   measurement strip); compare frame by frame. This catches clock-sync errors in the built-in estimate.

## Automated test (CI)

`.github/workflows/latency.yml` runs on every push and can be started by hand (optionally with a subset of
scenarios). It starts the real stack with host networking on a GitHub runner and runs `apps/web/e2e/latency.spec.ts`:

- a headless Chromium **publisher** draws the barcode of `Date.now()` on a 1080×1920 canvas at 30 fps and publishes
  it with WHIP as 2-layer simulcast (720p + 1080p, H.264 if the browser has it, else VP8; `contentHint = "text"`,
  `maintain-resolution`), with a seeded device token;
- 3 **measuring viewers** open the real viewer page (`/s/hall-pc`) with `?diag=1` and decode the barcode → latency samples and
  startup times;
- **load viewers** from LiveKit's load tester (`lk perf load-test --subscribers N`) bring the room to 30 and 100;
- scenarios: baseline, 30 viewers, 100 viewers, `tc netem` 20±5 ms + 1 % loss, 50±20 ms + 3 % loss (applied to the
  loopback, so each figure includes the delay twice: publisher → relay and relay → viewer).

Then `apps/web/e2e/sharpness.spec.ts` publishes a static 1920×1080 slide with 14–28 px text (same layers and
bitrates as the sender) and opens the viewer on a phone-sized screen (390×844 at 3×). After 12 s it grabs the decoded
frame and compares the text area with the slide drawn in the same browser. It fails unless the phone gets the full
1080p layer and the text reaches the PSNR / SSIM gate (median of 5 grabs ≥ 36.5 dB, SSIM ≥ 0.99 by default; CI measures 39.5 or a stable ~37.1 dB; `SHARPNESS_MIN_PSNR`,
`SHARPNESS_MIN_SSIM`); the crops are in
the artifact (`sharpness-decoded.png`, `sharpness-reference.png`). A second test opens the viewer in full screen on a
384×854 CSS px phone at 1.875 DPR, upright (CSS-rotated) and in landscape, and fails unless both get the 1080p layer.

The report (`report.md`, `report.json`, stack logs) is the `latency-report` artifact and the job summary.

`.github/workflows/webkit.yml` runs the viewer in Playwright WebKit (the Safari engine; every iPhone browser is
WebKit): a Chromium page publishes over WHIP and `apps/web/e2e/webkit.spec.ts` fails unless the WebKit viewer
plays the picture. LiveKit advertises the runner's own address there (`NODE_IP`), as WebKit does not use loopback
ICE candidates.

The CI publisher uses the browser's software encoder, so CI measures relay + network + player behaviour; the
hardware-encode path is covered by the manual test above.
