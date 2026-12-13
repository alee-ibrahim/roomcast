/** NTP-style clock sync against /api/time: keeps the sample with the lowest round trip. */
export async function syncClock(samples = 5): Promise<{ offsetMs: number; rttMs: number }> {
  let best = { offsetMs: 0, rttMs: Number.POSITIVE_INFINITY };
  for (let i = 0; i < samples; i++) {
    try {
      const t0 = Date.now();
      const res = await fetch("/api/time", { cache: "no-store" });
      const t1 = Date.now();
      const { now } = (await res.json()) as { now: number };
      const rtt = t1 - t0;
      if (rtt < best.rttMs) best = { offsetMs: now - (t0 + t1) / 2, rttMs: rtt };
    } catch {
      // ignore a failed sample
    }
  }
  return Number.isFinite(best.rttMs) ? best : { offsetMs: 0, rttMs: 0 };
}
