import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { type Browser, type BrowserContext, type Page, test } from "@playwright/test";

/**
 * Synthetic publisher -> roomcast app (WHIP) -> MediaMTX -> viewers, on one machine (one clock).
 *
 * - Publisher: a Chromium page draws the measurement barcode of Date.now() on a 1080x1920 canvas at 30 fps,
 *   captureStream() -> WebRTC (H.264 preferred, VP8 fallback) -> WHIP with a seeded device token.
 * - Measuring viewers: real viewer pages (/r/<room>?diag=1) that decode the barcode from rendered frames.
 * - Load viewers: receive-only peer connections in one page; encoded frames are dropped before decoding
 *   (encoded insertable streams), so the load is on the relay, not on the test machine's CPU.
 * - Network impairment: tc netem on the loopback interface (all traffic goes over lo with host networking).
 */

const ROOM = process.env.ROOM ?? "main-hall";
const TOKEN = process.env.SEED_DEVICE_TOKEN ?? "";
const OUT = process.env.RESULTS_DIR ?? "latency-results";
const MEASURE_S = Number(process.env.MEASURE_SECONDS ?? 25);
const WARMUP_S = Number(process.env.WARMUP_SECONDS ?? 6);
const MEASURING = 3;

interface Scenario {
  name: string;
  viewers: number;
  netem?: string[];
  note: string;
}

const SCENARIOS: Scenario[] = [
  { name: "baseline", viewers: 3, note: "3 viewers, clean loopback" },
  { name: "30-viewers", viewers: 30, note: "3 measuring + 27 load viewers" },
  { name: "100-viewers", viewers: 100, note: "3 measuring + 97 load viewers" },
  { name: "netem-1pct", viewers: 30, netem: ["delay", "20ms", "5ms", "loss", "1%"], note: "30 viewers, +20±5 ms per hop, 1 % loss" },
  { name: "netem-3pct", viewers: 30, netem: ["delay", "50ms", "20ms", "loss", "3%"], note: "30 viewers, +50±20 ms per hop, 3 % loss" },
].filter((s) => !process.env.SCENARIOS || process.env.SCENARIOS.split(",").includes(s.name));

function netem(args?: string[]) {
  try {
    execFileSync("sudo", ["tc", "qdisc", "del", "dev", "lo", "root"], { stdio: "ignore" });
  } catch {
    // nothing to delete
  }
  if (args) execFileSync("sudo", ["tc", "qdisc", "add", "dev", "lo", "root", "netem", ...args], { stdio: "inherit" });
}

const quantile = (v: number[], q: number) => {
  if (!v.length) return null;
  const s = [...v].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))]!);
};

async function startPublisher(browser: Browser): Promise<{ ctx: BrowserContext; page: Page; codec: string }> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto("/");
  const codec = await page.evaluate(
    async ({ room, token }) => {
      // Same layout as src/lib/barcode.ts (kept inline: this runs in the page).
      const CELLS = 52;
      const cellsFor = (ms: number) => {
        const ts = Math.floor(ms) % 2 ** 40;
        const out = [1, 0];
        for (let i = 39; i >= 0; i--) out.push(Math.floor(ts / 2 ** i) % 2);
        let sum = 0;
        let v = ts;
        for (let i = 0; i < 5; i++) {
          sum += v % 256;
          v = Math.floor(v / 256);
        }
        sum %= 256;
        for (let i = 7; i >= 0; i--) out.push((sum >> i) & 1);
        out.push(0, 1);
        return out;
      };
      const W = 1080;
      const H = 1920;
      const canvas = document.createElement("canvas");
      canvas.width = W;
      canvas.height = H;
      canvas.style.cssText = "position:fixed;left:0;top:0;width:270px;height:480px";
      document.body.appendChild(canvas);
      const ctx = canvas.getContext("2d")!;
      let n = 0;
      const draw = () => {
        n++;
        const hue = (n * 2) % 360;
        ctx.fillStyle = `hsl(${hue} 60% 35%)`;
        ctx.fillRect(0, 0, W, H);
        ctx.fillStyle = "#fff";
        ctx.font = "bold 120px sans-serif";
        ctx.fillText(String(n), 80, 400);
        ctx.fillRect((n * 12) % W, 800, 120, 120); // moving block so the encoder has work
        const cells = cellsFor(Date.now());
        const cw = (0.5 * W) / CELLS;
        cells.forEach((c, i) => {
          ctx.fillStyle = c ? "#fff" : "#000";
          ctx.fillRect(Math.floor(i * cw), Math.floor(0.955 * H), Math.ceil(cw), Math.ceil(0.04 * H));
        });
      };
      setInterval(draw, 1000 / 30);
      draw();
      const stream = canvas.captureStream(30);
      const pc = new RTCPeerConnection();
      const tr = pc.addTransceiver(stream.getVideoTracks()[0]!, { direction: "sendonly" });
      const caps = RTCRtpSender.getCapabilities("video")?.codecs ?? [];
      const h264 = caps.filter((c) => c.mimeType === "video/H264" && /packetization-mode=1/.test(c.sdpFmtpLine ?? ""));
      const vp8 = caps.filter((c) => c.mimeType === "video/VP8");
      const chosen = h264.length ? "H264" : "VP8";
      tr.setCodecPreferences(h264.length ? h264 : vp8);
      const params = tr.sender.getParameters();
      params.encodings = [{ maxBitrate: 3_000_000, maxFramerate: 30 }];
      params.degradationPreference = "maintain-resolution";
      await tr.sender.setParameters(params).catch(() => undefined);
      await pc.setLocalDescription(await pc.createOffer());
      await new Promise<void>((r) => {
        if (pc.iceGatheringState === "complete") return r();
        const t = setTimeout(r, 2000);
        pc.addEventListener("icegatheringstatechange", () => pc.iceGatheringState === "complete" && (clearTimeout(t), r()));
      });
      const res = await fetch(`/api/ingest/${room}/laptop/whip`, {
        method: "POST",
        headers: { "content-type": "application/sdp", authorization: `Bearer ${token}` },
        body: pc.localDescription!.sdp,
      });
      if (!res.ok) throw new Error(`WHIP failed: ${res.status} ${await res.text()}`);
      await pc.setRemoteDescription({ type: "answer", sdp: await res.text() });
      (window as unknown as { __pub: RTCPeerConnection }).__pub = pc;
      return chosen;
    },
    { room: ROOM, token: TOKEN },
  );
  return { ctx, page, codec };
}

async function startLoad(browser: Browser, count: number): Promise<{ ctx: BrowserContext; page: Page } | null> {
  if (count <= 0) return null;
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`/j/${ROOM}`);
  await page.waitForURL(`**/r/${ROOM}`);
  await page.evaluate(
    async ({ room, count }) => {
      type Load = { pc: RTCPeerConnection; frames: number; ok: boolean };
      const loads: Load[] = [];
      (window as unknown as { __load: Load[] }).__load = loads;
      const one = async () => {
        const pc = new RTCPeerConnection({ encodedInsertableStreams: true } as RTCConfiguration);
        const l: Load = { pc, frames: 0, ok: false };
        loads.push(l);
        const tr = pc.addTransceiver("video", { direction: "recvonly" });
        const r = tr.receiver as RTCRtpReceiver & { createEncodedStreams?: () => { readable: ReadableStream } };
        if (r.createEncodedStreams) {
          const { readable } = r.createEncodedStreams();
          void readable.pipeTo(
            new WritableStream({
              write() {
                l.frames++; // drop the frame: never decoded
              },
            }),
          );
        }
        await pc.setLocalDescription(await pc.createOffer());
        await new Promise((res) => setTimeout(res, 300));
        const res = await fetch(`/api/rooms/${room}/whep?source=laptop`, {
          method: "POST",
          headers: { "content-type": "application/sdp" },
          body: pc.localDescription!.sdp,
        });
        if (!res.ok) return;
        await pc.setRemoteDescription({ type: "answer", sdp: await res.text() });
        l.ok = true;
      };
      for (let i = 0; i < count; i += 10) {
        await Promise.all(Array.from({ length: Math.min(10, count - i) }, () => one().catch(() => undefined)));
      }
    },
    { room: ROOM, count },
  );
  return { ctx, page };
}

async function loadStats(page: Page) {
  return page.evaluate(async () => {
    const loads = (window as unknown as { __load: { pc: RTCPeerConnection; frames: number; ok: boolean }[] }).__load ?? [];
    let lost = 0;
    let recv = 0;
    let connected = 0;
    let frames = 0;
    for (const l of loads) {
      if (l.pc.connectionState === "connected") connected++;
      frames += l.frames;
      const st = await l.pc.getStats();
      st.forEach((s: Record<string, unknown>) => {
        if (s.type === "inbound-rtp") {
          lost += Number(s.packetsLost ?? 0);
          recv += Number(s.packetsReceived ?? 0);
        }
      });
    }
    return { total: loads.length, connected, frames, lost, recv };
  });
}

interface ViewerSample {
  latencies: number[];
  startupMs: number | null;
  reconnects: number;
  fps: number | null;
  lossPct: number | null;
  freezes: number;
  framesDropped: number;
  codec: string | null;
  width: number | null;
}

async function viewerSample(page: Page): Promise<ViewerSample> {
  return page.evaluate(() => {
    const r = window.__roomcast;
    return {
      latencies: [...(r?.latencies ?? [])],
      startupMs: r?.startupMs ?? null,
      reconnects: r?.reconnects ?? 0,
      fps: r?.stats?.fps ?? null,
      lossPct: r?.stats?.lossPct ?? null,
      freezes: r?.stats?.freezes ?? 0,
      framesDropped: r?.stats?.framesDropped ?? 0,
      codec: r?.stats?.codec ?? null,
      width: r?.stats?.width ?? null,
    };
  });
}

test("latency and load", async ({ browser }) => {
  test.skip(!TOKEN, "SEED_DEVICE_TOKEN is not set");
  mkdirSync(OUT, { recursive: true });
  const results: Record<string, unknown>[] = [];
  const pub = await startPublisher(browser);
  console.log(`publisher codec: ${pub.codec}`);
  await new Promise((r) => setTimeout(r, 3000));

  for (const sc of SCENARIOS) {
    console.log(`\n=== ${sc.name}: ${sc.note}`);
    netem(sc.netem);
    const viewers: { ctx: BrowserContext; page: Page }[] = [];
    let load: { ctx: BrowserContext; page: Page } | null = null;
    try {
      for (let i = 0; i < MEASURING; i++) {
        const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
        const page = await ctx.newPage();
        await page.goto(`/r/${ROOM}?diag=1`);
        viewers.push({ ctx, page });
      }
      load = await startLoad(browser, sc.viewers - MEASURING);
      await new Promise((r) => setTimeout(r, WARMUP_S * 1000));
      // Start the measurement window: clear the viewers' latency buffers.
      await Promise.all(viewers.map((v) => v.page.evaluate(() => void (window.__roomcast && (window.__roomcast.latencies.length = 0)))));
      const before = await Promise.all(viewers.map((v) => viewerSample(v.page)));
      const loadBefore = load ? await loadStats(load.page) : null;
      await new Promise((r) => setTimeout(r, MEASURE_S * 1000));
      const after = await Promise.all(viewers.map((v) => viewerSample(v.page)));
      const loadAfter = load ? await loadStats(load.page) : null;

      const lat = after.flatMap((a) => a.latencies);
      const startups = after.map((a) => a.startupMs).filter((x): x is number => typeof x === "number");
      const dLost = loadAfter && loadBefore ? loadAfter.lost - loadBefore.lost : 0;
      const dRecv = loadAfter && loadBefore ? loadAfter.recv - loadBefore.recv : 0;
      const res = {
        scenario: sc.name,
        note: sc.note,
        viewers: sc.viewers,
        codec: after[0]?.codec ?? pub.codec,
        width: after[0]?.width ?? null,
        latencySamples: lat.length,
        latencyP50: quantile(lat, 0.5),
        latencyP95: quantile(lat, 0.95),
        latencyMax: lat.length ? Math.round(Math.max(...lat)) : null,
        startupP50: quantile(startups, 0.5),
        startupMax: startups.length ? Math.round(Math.max(...startups)) : null,
        fps: after.map((a) => a.fps).filter((x): x is number => typeof x === "number").map((x) => Math.round(x)),
        viewerLossPct: after.map((a) => a.lossPct),
        freezes: after.reduce((s, a, i) => s + a.freezes - before[i]!.freezes, 0),
        reconnects: after.reduce((s, a) => s + a.reconnects, 0),
        loadConnected: loadAfter ? `${loadAfter.connected}/${loadAfter.total}` : null,
        loadFps: loadAfter && loadBefore && loadAfter.total ? Math.round(((loadAfter.frames - loadBefore.frames) / loadAfter.total / MEASURE_S) * 10) / 10 : null,
        loadLossPct: dLost + dRecv > 0 ? Math.round((Math.max(0, dLost) / (dLost + dRecv)) * 1000) / 10 : null,
      };
      console.log(JSON.stringify(res));
      results.push(res);
    } finally {
      netem(undefined);
      for (const v of viewers) await v.ctx.close();
      if (load) await load.ctx.close();
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  await pub.ctx.close();

  writeFileSync(`${OUT}/report.json`, JSON.stringify({ publisherCodec: pub.codec, measureSeconds: MEASURE_S, results }, null, 2));
  const rows = results.map(
    (r) =>
      `| ${r.scenario} | ${r.viewers} | ${r.latencyP50 ?? "–"} | ${r.latencyP95 ?? "–"} | ${r.latencyMax ?? "–"} | ${r.startupP50 ?? "–"} | ${(r.fps as number[]).join("/") || "–"} | ${r.freezes} | ${r.reconnects} | ${r.loadConnected ?? "–"} | ${r.loadFps ?? "–"} | ${r.loadLossPct ?? "–"} |`,
  );
  const md = [
    `# roomcast latency report`,
    ``,
    `Publisher: headless Chromium canvas 1080x1920 @ 30 fps, ${pub.codec}, 3 Mbps cap → WHIP → MediaMTX → viewers. ${MEASURE_S} s per scenario.`,
    `Latency = glass-to-glass estimate from the decoded barcode (render time − draw time), same machine clock. ms.`,
    ``,
    `| scenario | viewers | p50 | p95 | max | startup p50 | fps (3 viewers) | freezes | reconnects | load connected | load fps | load loss % |`,
    `|---|---|---|---|---|---|---|---|---|---|---|---|`,
    ...rows,
    ``,
    ...results.map((r) => `- **${r.scenario}**: ${r.note}`),
    ``,
    `netem is applied to the loopback, so each impaired figure includes the delay twice (publisher → relay and relay → viewer).`,
    `CI uses a software browser encoder; the hardware-encode path of the Windows sender is covered by the manual test (docs/testing.md).`,
  ].join("\n");
  writeFileSync(`${OUT}/report.md`, md);
  console.log(`\n${md}`);
});
