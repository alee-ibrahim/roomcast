import { type Browser, type Page, expect, test } from "@playwright/test";
import { freshPin } from "./demo-pin";

/**
 * Takeover: hall-pc is on screen in the Main Hall, then hall-laptop (same room) starts sharing. The phone must switch
 * once, to the laptop, and never flick back to the PC; the server must tell the PC it was taken over. (During a demo
 * recording the phone flipped between the two for ~6 s: LiveKit's whole-second join times and a replaced session's
 * second entry made "the latest sharer" unstable.)
 *
 * Runs on the latency stack (real LiveKit): SEED_DEVICE_TOKEN = hall-pc, SEED_DEVICE_TOKEN_2 = hall-laptop.
 */
const CHANNEL = "hall-pc";
const PC = process.env.SEED_DEVICE_TOKEN ?? "";
const LAPTOP = process.env.SEED_DEVICE_TOKEN_2 ?? "";

/** A browser WHIP publisher (one solid colour, so the two sources look different). */
async function publisher(browser: Browser, token: string, colour: string): Promise<Page> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto("/");
  await page.evaluate(
    async ({ token, colour }) => {
      const canvas = document.createElement("canvas");
      canvas.width = 1280;
      canvas.height = 720;
      document.body.appendChild(canvas);
      const g = canvas.getContext("2d")!;
      let n = 0;
      setInterval(() => {
        g.fillStyle = colour;
        g.fillRect(0, 0, 1280, 720);
        g.fillStyle = "#fff";
        g.font = "64px sans-serif";
        g.fillText(String(n++), 40, 100);
      }, 1000 / 30);
      const pc = new RTCPeerConnection();
      pc.addTransceiver(canvas.captureStream(30).getVideoTracks()[0]!, { direction: "sendonly" });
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
    { token, colour },
  );
  await page.waitForFunction(() => (window as unknown as { __pub: RTCPeerConnection }).__pub.connectionState === "connected", null, {
    timeout: 20_000,
  });
  return page;
}

/** The viewer's subscription log ("<ms> subscribed src-…", "<ms> dropped …"). */
const events = (viewer: Page) =>
  viewer.evaluate(() => ((window as unknown as { __roomcast?: { events?: string[] } }).__roomcast?.events ?? []).slice());

test("a takeover switches the phone once, to the latest sharer, and tells the other device", async ({ browser, request }) => {
  test.skip(!PC || !LAPTOP, "SEED_DEVICE_TOKEN / SEED_DEVICE_TOKEN_2 are not set");
  test.setTimeout(120_000);

  const pc = await publisher(browser, PC, "#1d4ed8");
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const viewer = await ctx.newPage();
  await viewer.goto(`/s/${CHANNEL}/${await freshPin(CHANNEL)}`);
  await viewer.waitForFunction(() => [...document.querySelectorAll("video")].some((v) => v.videoWidth > 0 && !v.paused), null, {
    timeout: 30_000,
  });
  await expect.poll(async () => (await events(viewer)).some((e) => e.endsWith("subscribed src-hall-pc")), { timeout: 15_000 }).toBe(true);
  const before = (await events(viewer)).length;

  const laptop = await publisher(browser, LAPTOP, "#b91c1c");
  // Watch the phone for 12 s after the takeover.
  await viewer.waitForTimeout(12_000);
  const after = (await events(viewer)).slice(before).filter((e) => / subscribed src-/.test(e));
  console.log(`subscriptions after the takeover: ${JSON.stringify(after)}`);
  expect(after.some((e) => e.endsWith("src-hall-laptop")), "the phone switched to the laptop").toBe(true);
  expect(after.filter((e) => e.endsWith("src-hall-pc")), "the phone never went back to the PC").toEqual([]);
  expect(after.length, "one clean switch").toBe(1);

  // The PC is told who took over (its tray stops sharing and says so).
  const res = await request.post("/api/device/config", {
    headers: { authorization: `Bearer ${PC}`, "x-roomcast-sender-version": "0.1.21" },
    data: {},
  });
  expect(res.ok()).toBe(true);
  const cfg = (await res.json()) as { displacedBy?: { machine: string } | null; isLive: boolean };
  expect(cfg.isLive).toBe(false);
  expect(cfg.displacedBy?.machine).toBe("Main Hall laptop");

  await ctx.close();
  await laptop.context().close();
  await pc.context().close();
});
