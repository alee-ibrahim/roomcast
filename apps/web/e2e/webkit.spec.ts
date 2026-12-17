import { freshPin } from "./demo-pin";
import { chromium, expect, type Page, test } from "@playwright/test";

/**
 * The viewer plays in WebKit (Safari; every iPhone browser is WebKit). A Chromium page publishes a simulcast H.264
 * canvas over WHIP like the Windows sender; the real viewer page opens in WebKit and must show the picture.
 *
 * Regression test for viewers on Apple devices stuck on "Connecting…": with LiveKit's single peer connection mode,
 * WebKit moved the connection to a new ICE/DTLS transport when the source was subscribed and DTLS never completed.
 * See RoomPlayer in src/lib/player.ts.
 */

const CHANNEL = process.env.CHANNEL ?? "hall-pc";
const TOKEN = process.env.SEED_DEVICE_TOKEN ?? "";
// (pairing code: freshPin(CHANNEL), computed right before each link is opened; it rolls every minute)

async function startPublisher(baseURL: string): Promise<{ page: Page; close: () => Promise<void> }> {
  const browser = await chromium.launch({ args: ["--disable-features=WebRtcHideLocalIpsWithMdns"] });
  const page = await (await browser.newContext({ baseURL })).newPage();
  await page.goto("/");
  await page.evaluate(
    async ({ token }) => {
      const canvas = document.createElement("canvas");
      canvas.width = 1920;
      canvas.height = 1080;
      const ctx = canvas.getContext("2d")!;
      let n = 0;
      setInterval(() => {
        ctx.fillStyle = `hsl(${(n += 3) % 360} 60% 40%)`;
        ctx.fillRect(0, 0, 1920, 1080);
        ctx.fillStyle = "#fff";
        ctx.font = "120px sans-serif";
        ctx.fillText(`frame ${n}`, 120, 300);
      }, 1000 / 30);
      const video = canvas.captureStream(30).getVideoTracks()[0]!;
      const pc = new RTCPeerConnection();
      const tr = pc.addTransceiver(video, {
        direction: "sendonly",
        sendEncodings: [
          { rid: "h", scaleResolutionDownBy: 1.5, maxBitrate: 2_400_000, maxFramerate: 30 },
          { rid: "f", maxBitrate: 6_000_000, maxFramerate: 30 },
        ],
      });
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
  return { page, close: () => browser.close() };
}

test("WebKit viewer plays the shared screen", async ({ browser, baseURL }) => {
  test.skip(!TOKEN, "SEED_DEVICE_TOKEN is not set");
  const pub = await startPublisher(baseURL!);
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
    const viewer = await ctx.newPage();
    viewer.on("console", (m) => {
      if (m.type() === "error" || m.type() === "warning") console.log(`[viewer.${m.type()}] ${m.text()}`);
    });
    await viewer.goto(`/s/${CHANNEL}/${await freshPin(CHANNEL)}?diag=1`);
    const playing = () =>
      viewer.evaluate(() => {
        const v = [...document.querySelectorAll("video")].find((e) => e.videoWidth > 0 && !e.paused);
        return v ? { width: v.videoWidth, height: v.videoHeight, time: v.currentTime } : null;
      });
    try {
      await viewer.waitForFunction(() => [...document.querySelectorAll("video")].some((e) => e.videoWidth > 0 && !e.paused), null, {
        timeout: 30_000,
      });
    } catch (e) {
      const events = await viewer.evaluate(() => (window as unknown as { __roomcast?: { events?: string[] } }).__roomcast?.events ?? []);
      console.log(`viewer events: ${events.join(" | ")}`);
      console.log(`viewer text: ${(await viewer.locator("body").innerText()).slice(0, 300)}`);
      throw e;
    }
    const first = await playing();
    await viewer.waitForTimeout(3000);
    const later = await playing();
    console.log(`WebKit viewer: ${JSON.stringify({ first, later })}`);
    expect(first?.width ?? 0).toBeGreaterThan(0);
    // Still playing: the picture moves on (not a single frozen frame).
    expect((later?.time ?? 0) - (first?.time ?? 0)).toBeGreaterThan(1);
    await ctx.close();
  } finally {
    await pub.close();
  }
});
