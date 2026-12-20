import { freshPin } from "./demo-pin";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { type Browser, expect, type Page, test } from "@playwright/test";

/**
 * Text sharpness at the phone: a static 1920x1080 slide with small text is published like the Windows sender does
 * (simulcast h/f, screen-content settings) -> app (WHIP) -> LiveKit -> the real viewer page on a phone-sized
 * screen (390x844 CSS px at 3x). The decoded frame is compared with the same slide drawn in the viewer's browser:
 * PSNR and SSIM of the luma on the text area. Fails when the phone does not get the full layer or the text is
 * blurred. Runs after latency.spec.ts on the same stack (same channel and token).
 */

const CHANNEL = process.env.CHANNEL ?? "hall-pc";
const TOKEN = process.env.SEED_DEVICE_TOKEN ?? "";
// (pairing code: freshPin(CHANNEL), computed right before each link is opened; it rolls every minute)
const OUT = process.env.RESULTS_DIR ?? "latency-results";
// CI measured 39.5 dB on 2026-12-14, and since then also a stable ~37.07 dB on some runs (2026-12-16 and -20,
// SSIM 0.994, text sharp): the browser-encoded test stream settles at one of two levels. The gate is the median of
// SAMPLES grabs (one odd frame does not decide) against 36.5 dB, with SSIM >= 0.99 and the full 1920-wide layer
// still required.
const MIN_PSNR = Number(process.env.SHARPNESS_MIN_PSNR ?? 36.5);
const SAMPLES = Number(process.env.SHARPNESS_SAMPLES ?? 5);
const MIN_SSIM = Number(process.env.SHARPNESS_MIN_SSIM ?? 0.99); // CI measured 0.9956
const SETTLE_S = Number(process.env.SHARPNESS_SETTLE_SECONDS ?? 12);

/** A PowerPoint-like slide: title bar, body text from 28 px down to 14 px, a table. Runs in the page. */
function drawSlide(ctx: CanvasRenderingContext2D) {
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, 1920, 1080);
  ctx.fillStyle = "#1f3864";
  ctx.fillRect(0, 0, 1920, 120);
  ctx.fillStyle = "#fff";
  ctx.font = "bold 48px sans-serif";
  ctx.textBaseline = "top";
  ctx.fillText("Quarterly review: budget, procurement and projects", 60, 34);
  let y = 160;
  const colors = ["#141414", "#141414", "#282828", "#c00000", "#0046a0"];
  [28, 22, 18, 16, 14].forEach((size, k) => {
    ctx.font = `${size}px sans-serif`;
    ctx.fillStyle = colors[k]!;
    for (let i = 1; i <= 2; i++) {
      ctx.fillText(`${size}px The quick brown fox jumps over the lazy dog 0123456789 - Item ${i}: renew licences, audit backups`, 60, y);
      y += Math.round(size * 1.5);
    }
    y += 10;
  });
  ctx.font = "18px sans-serif";
  ctx.fillStyle = "#000";
  ctx.strokeStyle = "#a0a0a0";
  for (let r = 0; r < 8; r++) {
    const ty = y + 20 + r * 34;
    const cells = r === 0 ? ["Project", "Budget", "Spent", "Status", "Owner"] : [`Network upgrade ${r}`, `${(r * 123456).toLocaleString("en")}`, `${r * 7}%`, ["On track", "Delayed", "Done"][r % 3]!, `Officer ${r}`];
    cells.forEach((t, c) => ctx.fillText(t, 68 + [0, 360, 620, 880, 1140][c]!, ty + 8));
    ctx.beginPath();
    ctx.moveTo(60, ty + 0.5);
    ctx.lineTo(1460, ty + 0.5);
    ctx.stroke();
  }
}

/** Text area of the slide (1920x1080 coordinates) that is compared. */
const REGION = { x: 40, y: 150, w: 1440, h: 650 };

async function startPublisher(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto("/");
  await page.evaluate(`window.__drawSlide = ${drawSlide.toString()}`);
  await page.evaluate(
    async ({ token }) => {
      const canvas = document.createElement("canvas");
      canvas.width = 1920;
      canvas.height = 1080;
      canvas.style.cssText = "position:fixed;left:0;top:0;width:480px;height:270px";
      document.body.appendChild(canvas);
      const ctx = canvas.getContext("2d")!;
      const draw = (window as unknown as { __drawSlide: (c: CanvasRenderingContext2D) => void }).__drawSlide;
      // Static slide, redrawn every frame so the capture keeps producing frames (the sender repeats static screens).
      setInterval(() => draw(ctx), 1000 / 30);
      draw(ctx);
      const video = canvas.captureStream(30).getVideoTracks()[0]!;
      video.contentHint = "text";
      const pc = new RTCPeerConnection();
      // Same layers and mean bitrates as the Windows sender (sender/src/config.rs).
      const tr = pc.addTransceiver(video, {
        direction: "sendonly",
        sendEncodings: [
          { rid: "h", scaleResolutionDownBy: 1.5, maxBitrate: 2_400_000, maxFramerate: 30 },
          { rid: "f", maxBitrate: 6_000_000, maxFramerate: 30 },
        ],
      });
      try {
        const params = tr.sender.getParameters() as RTCRtpSendParameters & { degradationPreference?: string };
        params.degradationPreference = "maintain-resolution";
        await tr.sender.setParameters(params);
      } catch {
        // older engines
      }
      const caps = RTCRtpSender.getCapabilities("video")?.codecs ?? [];
      const h264 = caps.filter((c) => c.mimeType === "video/H264" && /packetization-mode=1/.test(c.sdpFmtpLine ?? ""));
      if (h264.length) tr.setCodecPreferences(h264);
      await pc.setLocalDescription(await pc.createOffer());
      await new Promise<void>((r) => {
        if (pc.iceGatheringState === "complete") return r();
        const t = setTimeout(r, 2000);
        pc.addEventListener("icegatheringstatechange", () => pc.iceGatheringState === "complete" && (clearTimeout(t), r()));
      });
      const res = await fetch("/api/ingest/whip", {
        method: "POST",
        headers: { "content-type": "application/sdp", authorization: `Bearer ${token}` },
        body: pc.localDescription!.sdp,
      });
      if (!res.ok) throw new Error(`WHIP failed: ${res.status} ${await res.text()}`);
      await pc.setRemoteDescription({ type: "answer", sdp: await res.text() });
      (window as unknown as { __pub: RTCPeerConnection }).__pub = pc;
    },
    { token: TOKEN },
  );
  return page;
}

interface Measured {
  width: number;
  height: number;
  psnr: number;
  ssim: number;
  layer: string | null;
  kbps: number | null;
  decoded: string;
  reference: string;
}

/** Grabs the playing frame and compares its text area with the slide drawn locally. Runs in the viewer page. */
async function measure(page: Page, region: typeof REGION): Promise<Measured | null> {
  return page.evaluate((region) => {
    const v = [...document.querySelectorAll("video")].find((e) => e.videoWidth > 0 && !e.paused);
    if (!v) return null;
    const w = v.videoWidth;
    const h = v.videoHeight;
    const got = document.createElement("canvas");
    got.width = w;
    got.height = h;
    const g = got.getContext("2d", { willReadFrequently: true })!;
    g.drawImage(v, 0, 0, w, h);
    const ref = document.createElement("canvas");
    ref.width = 1920;
    ref.height = 1080;
    const draw = (window as unknown as { __drawSlide: (c: CanvasRenderingContext2D) => void }).__drawSlide;
    draw(ref.getContext("2d")!);
    // Compare at the decoded size (a 720p layer is compared with the slide scaled to 720p, and fails on PSNR).
    const refAt = document.createElement("canvas");
    refAt.width = w;
    refAt.height = h;
    const r = refAt.getContext("2d", { willReadFrequently: true })!;
    r.drawImage(ref, 0, 0, w, h);
    const sx = w / 1920;
    const sy = h / 1080;
    const x = Math.round(region.x * sx);
    const y = Math.round(region.y * sy);
    const rw = Math.round(region.w * sx);
    const rh = Math.round(region.h * sy);
    const a = g.getImageData(x, y, rw, rh).data;
    const b = r.getImageData(x, y, rw, rh).data;
    const la = new Float64Array(rw * rh);
    const lb = new Float64Array(rw * rh);
    for (let i = 0; i < rw * rh; i++) {
      la[i] = 0.2126 * a[i * 4]! + 0.7152 * a[i * 4 + 1]! + 0.0722 * a[i * 4 + 2]!;
      lb[i] = 0.2126 * b[i * 4]! + 0.7152 * b[i * 4 + 1]! + 0.0722 * b[i * 4 + 2]!;
    }
    let se = 0;
    for (let i = 0; i < la.length; i++) se += (la[i]! - lb[i]!) ** 2;
    const mse = se / la.length;
    const psnr = mse === 0 ? 99 : 10 * Math.log10((255 * 255) / mse);
    // SSIM over 8x8 blocks (luma), averaged.
    const C1 = (0.01 * 255) ** 2;
    const C2 = (0.03 * 255) ** 2;
    let ssimSum = 0;
    let blocks = 0;
    for (let by = 0; by + 8 <= rh; by += 8) {
      for (let bx = 0; bx + 8 <= rw; bx += 8) {
        let ma = 0;
        let mb = 0;
        for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) {
          ma += la[(by + j) * rw + bx + i]!;
          mb += lb[(by + j) * rw + bx + i]!;
        }
        ma /= 64;
        mb /= 64;
        let va = 0;
        let vb = 0;
        let cov = 0;
        for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) {
          const da = la[(by + j) * rw + bx + i]! - ma;
          const db = lb[(by + j) * rw + bx + i]! - mb;
          va += da * da;
          vb += db * db;
          cov += da * db;
        }
        va /= 63;
        vb /= 63;
        cov /= 63;
        ssimSum += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
        blocks++;
      }
    }
    const crop = (c: HTMLCanvasElement) => {
      const o = document.createElement("canvas");
      o.width = Math.round(900 * sx);
      o.height = Math.round(360 * sy);
      o.getContext("2d")!.drawImage(c, Math.round(40 * sx), Math.round(150 * sy), o.width, o.height, 0, 0, o.width, o.height);
      return o.toDataURL("image/png");
    };
    const stats = (window as unknown as { __roomcast?: { stats?: { layer?: string | null; kbps?: number | null } } }).__roomcast?.stats;
    return {
      width: w,
      height: h,
      psnr: Math.round(psnr * 100) / 100,
      ssim: Math.round((ssimSum / Math.max(1, blocks)) * 10000) / 10000,
      layer: stats?.layer ?? null,
      kbps: stats?.kbps ?? null,
      decoded: crop(got),
      reference: crop(refAt),
    };
  }, region);
}

test("text sharpness at the phone", async ({ browser }) => {
  test.skip(!TOKEN, "SEED_DEVICE_TOKEN is not set");
  mkdirSync(OUT, { recursive: true });
  const pub = await startPublisher(browser);
  const warmup = await waitPublisherFull(pub);
  console.log(`publisher 1080p steady after ${warmup} ms`);

  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  const viewer = await ctx.newPage();
  await viewer.goto(`/s/${CHANNEL}/${await freshPin(CHANNEL)}?diag=1`);
  await viewer.evaluate(`window.__drawSlide = ${drawSlide.toString()}`);
  await viewer.waitForFunction(() => [...document.querySelectorAll("video")].some((e) => e.videoWidth > 0 && !e.paused), null, { timeout: 30_000 });
  await new Promise((r) => setTimeout(r, SETTLE_S * 1000));
  // Several grabs 1 s apart; the median decides (and every value goes into the report).
  const grabs: Measured[] = [];
  for (let i = 0; i < SAMPLES; i++) {
    if (i) await new Promise((r) => setTimeout(r, 1000));
    const g = await measure(viewer, REGION);
    if (g) grabs.push(g);
  }
  const byPsnr = [...grabs].sort((a, b) => a.psnr - b.psnr);
  const m = byPsnr.length ? byPsnr[Math.floor(byPsnr.length / 2)]! : null;
  const ssimMedian = grabs.length ? grabs.map((g) => g.ssim).sort((a, b) => a - b)[Math.floor(grabs.length / 2)]! : 0;
  await ctx.close();
  await pub.context().close();

  expect(m, "the viewer never played the stream").not.toBeNull();
  const res = m!;
  for (const [name, url] of [["sharpness-decoded.png", res.decoded], ["sharpness-reference.png", res.reference]] as const) {
    writeFileSync(`${OUT}/${name}`, Buffer.from(url.split(",")[1]!, "base64"));
  }
  const samples = grabs.map((g) => ({ psnr: g.psnr, ssim: g.ssim, width: g.width }));
  const summary = { width: res.width, height: res.height, layer: res.layer, kbps: res.kbps, psnr: res.psnr, ssim: ssimMedian, samples, minPsnr: MIN_PSNR, minSsim: MIN_SSIM, settleSeconds: SETTLE_S };
  console.log(`sharpness: ${JSON.stringify(summary)}`);
  writeFileSync(`${OUT}/sharpness.json`, JSON.stringify(summary, null, 2));
  const md = [
    ``,
    `## Text sharpness at the phone`,
    ``,
    `Static 1920x1080 slide with 14–28 px text, phone viewer 390x844 @3x, ${SETTLE_S} s after the first frame; luma of the text area vs the slide drawn in the same browser (crops: sharpness-decoded.png / sharpness-reference.png).`,
    ``,
    `| decoded | layer | bitrate | PSNR | SSIM | gate |`,
    `|---|---|---|---|---|---|`,
    `| ${res.width}x${res.height} | ${res.layer ?? "–"} | ${res.kbps ?? "–"} kbps | ${res.psnr} dB (median of ${grabs.length}) | ${ssimMedian} | 1920 wide, ≥ ${MIN_PSNR} dB, ≥ ${MIN_SSIM} |`,
    ``,
    `Samples (PSNR dB / SSIM): ${samples.map((s) => `${s.psnr} / ${s.ssim}`).join(", ")}`,
  ].join("\n");
  if (existsSync(`${OUT}/report.md`)) appendFileSync(`${OUT}/report.md`, `\n${md}\n`);
  else writeFileSync(`${OUT}/report.md`, `# roomcast report\n${md}\n`);

  expect(res.width, "the phone did not get the full (1080p) layer").toBe(1920);
  expect(res.psnr, "text PSNR at the phone (median)").toBeGreaterThanOrEqual(MIN_PSNR);
  expect(ssimMedian, "text SSIM at the phone (median)").toBeGreaterThanOrEqual(MIN_SSIM);
});

/** What the test publisher sends per second: rid:width:fps:limitation for each layer (f paused shows as f:0). */
async function publisherLayers(pub: Page): Promise<string> {
  return pub.evaluate(async () => {
    const pc = (window as unknown as { __pub?: RTCPeerConnection }).__pub;
    if (!pc) return "?";
    const out: string[] = [];
    (await pc.getStats()).forEach((s: Record<string, unknown>) => {
      if (s.type === "outbound-rtp" && s.kind === "video") {
        const lim = String(s.qualityLimitationReason ?? "none");
        out.push(`${String(s.rid ?? "?")}:${String(s.frameWidth ?? 0)}:${Math.round(Number(s.framesPerSecond ?? 0))}:${lim[0]}`);
      }
    });
    return out.sort().join(",");
  });
}

/**
 * The CI publisher is a fresh headless Chrome: its own bandwidth estimate ramps up and it sends the 1080p layer
 * only after a few seconds. A viewer that joins before that starts on 720p and the SFU moves it up only later (seen
 * as 9-12 s on 720p for whichever viewer came first). The Windows sender sends both layers from the first frame
 * (on the LAN test server every fresh viewer's first frame was 1080p), so wait until this publisher's 1080p layer
 * has been sending for 3 s in a row before any viewer joins. Returns the wait in ms (at most 30 s).
 */
async function waitPublisherFull(pub: Page): Promise<number> {
  const t0 = Date.now();
  let steady = 0;
  while (steady < 3 && Date.now() - t0 < 30_000) {
    await new Promise((r) => setTimeout(r, 1000));
    const f = (await publisherLayers(pub)).split(",").find((l) => l.startsWith("f:"));
    const [, width, fps] = f?.split(":") ?? [];
    steady = Number(width) >= 1920 && Number(fps) > 0 ? steady + 1 : 0;
  }
  return Date.now() - t0;
}

/**
 * Full screen keeps the full layer. Phone with a 1.875 DPR (Samsung "HD+" display setting, 384x854 CSS px): in
 * landscape full screen the picture box is 720 device px tall, and size-based layer selection used to drop it to
 * 720p. Checked in the rotated full screen (phone held upright, CSS rotation) and in a real landscape viewport.
 */
test("full screen keeps the full layer", async ({ browser }) => {
  test.skip(!TOKEN, "SEED_DEVICE_TOKEN is not set");
  const pub = await startPublisher(browser);
  const warmup = await waitPublisherFull(pub);
  console.log(`publisher 1080p steady after ${warmup} ms`);
  const results: Record<string, unknown>[] = [];
  try {
    for (const [name, viewport] of [
      ["rotated", { width: 384, height: 854 }],
      ["landscape", { width: 854, height: 384 }],
    ] as const) {
      const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1.875, isMobile: true, hasTouch: true });
      const viewer = await ctx.newPage();
      await viewer.goto(`/s/${CHANNEL}?c=${await freshPin(CHANNEL)}&diag=1`);
      await viewer.waitForFunction(() => [...document.querySelectorAll("video")].some((e) => e.videoWidth > 0 && !e.paused), null, { timeout: 30_000 });
      const sample = () =>
        viewer.evaluate(() => {
          const v = [...document.querySelectorAll("video")].find((e) => e.videoWidth > 0 && !e.paused);
          const rc = (window as unknown as { __roomcast?: { stats?: { layer?: string | null }; reconnects?: number } }).__roomcast;
          const stage = v?.closest<HTMLElement>("[class*='touch-none']");
          return {
            width: v?.videoWidth ?? 0,
            height: v?.videoHeight ?? 0,
            layer: rc?.stats?.layer ?? null,
            reconnects: rc?.reconnects ?? 0,
            rotated: (stage?.style.transform ?? "").includes("rotate"),
            box: v ? `${v.clientWidth}x${v.clientHeight}` : null,
          };
        });
      // A new subscriber starts on whatever layer the SFU's bandwidth estimate allows and moves up; wait for the
      // full layer in the normal view first (time logged), so the check below is about full screen only.
      const t0 = Date.now();
      let before = await sample();
      while (before.width !== 1920 && Date.now() - t0 < 30_000) {
        await new Promise((r) => setTimeout(r, 500));
        before = await sample();
      }
      const toFullMs = Date.now() - t0;
      await viewer.mouse.click(5, 200); // show the controls
      await viewer.locator('[aria-label="Full screen"]').click();
      // Full screen must not drop it: sample every second while it settles.
      const timeline: string[] = [];
      const publisher: string[] = [];
      let got = await sample();
      let dropped = false;
      for (let i = 0; i < SETTLE_S; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        got = await sample();
        timeline.push(got.layer ?? "-");
        publisher.push(await publisherLayers(pub));
        if (got.width !== 1920) dropped = true;
      }
      const events = await viewer.evaluate(
        () => (window as unknown as { __roomcast?: { events?: string[] } }).__roomcast?.events ?? [],
      );
      Object.assign(got, {
        toFullMs,
        before: `${before.width}x${before.height}`,
        timeline: timeline.join(""),
        dropped,
        publisher: publisher.join(" "),
        events: events.join(" | "),
      });
      console.log(`full screen ${name}: ${JSON.stringify(got)}`);
      results.push({ name, ...got });
      await ctx.close();
    }
  } finally {
    await pub.context().close();
  }
  const md = [
    `\n## Full screen layer (384x854 CSS px at 1.875 DPR)\n`,
    `| mode | 1080p after joining | decoded in full screen | layer each second | CSS rotation | box (CSS px) |`,
    `|---|---|---|---|---|---|`,
    ...results.map(
      (r) =>
        `| ${r.name} | ${r.toFullMs} ms | ${r.width}x${r.height} | ${r.timeline} | ${r.rotated ? "yes" : "no"} | ${r.box} |`,
    ),
  ].join("\n");
  if (existsSync(`${OUT}/report.md`)) appendFileSync(`${OUT}/report.md`, `\n${md}\n`);
  for (const r of results) {
    expect(r.before, `${r.name}: no full layer within 30 s of joining (normal view)`).toBe("1920x1080");
    expect(r.dropped, `full screen ${r.name}: the layer dropped after entering full screen (${r.timeline})`).toBe(false);
    expect(r.width, `full screen ${r.name}: the phone did not get the full (1080p) layer`).toBe(1920);
    expect(r.layer, `full screen ${r.name}: layer`).toBe("f");
  }
  expect(results.find((r) => r.name === "rotated")?.rotated, "the upright phone should get the CSS-rotated full screen").toBe(true);
});
