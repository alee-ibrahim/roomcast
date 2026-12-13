import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Signer, qrSecondsLeft, qrToken, verifyQrToken } from "../src/tokens.ts";

const secret = randomBytes(32);
const W = 30;

describe("rolling QR token", () => {
  const now = 1_800_000_000_000;

  it("accepts the current window", () => {
    expect(verifyQrToken(qrToken(secret, "hall", 1, now, W), secret, "hall", 1, now, W)).toBe(true);
  });

  it("accepts the previous window but not older ones", () => {
    const t = qrToken(secret, "hall", 1, now, W);
    expect(verifyQrToken(t, secret, "hall", 1, now + W * 1000, W)).toBe(true);
    expect(verifyQrToken(t, secret, "hall", 1, now + 2 * W * 1000, W)).toBe(false);
  });

  it("rejects future windows, other rooms, other epochs and other secrets", () => {
    const t = qrToken(secret, "hall", 1, now + W * 1000, W);
    expect(verifyQrToken(t, secret, "hall", 1, now, W)).toBe(false);
    const ok = qrToken(secret, "hall", 1, now, W);
    expect(verifyQrToken(ok, secret, "room-a", 1, now, W)).toBe(false);
    expect(verifyQrToken(ok, secret, "hall", 2, now, W)).toBe(false);
    expect(verifyQrToken(ok, randomBytes(32), "hall", 1, now, W)).toBe(false);
  });

  it("rejects malformed tokens", () => {
    for (const t of ["", "abc", "123.", ".abc", "1.2.3", `${"9".repeat(13)}.${"a".repeat(22)}`]) {
      expect(verifyQrToken(t, secret, "hall", 1, now, W)).toBe(false);
    }
  });

  it("reports seconds left in the window", () => {
    const start = Math.floor(now / 1000 / W) * W * 1000;
    expect(qrSecondsLeft(start, W)).toBe(W);
    expect(qrSecondsLeft(start + 29_500, W)).toBe(1);
  });
});

describe("Signer", () => {
  const signer = new Signer("x".repeat(40));

  it("round-trips each token kind and keeps audiences apart", async () => {
    const v = await signer.signViewer({ sid: "s", room: "r", epoch: 3 }, 60);
    expect((await signer.verifyViewer(v))?.epoch).toBe(3);
    expect(await signer.verifyAdmin(v)).toBeNull();
    expect(await signer.verifyMedia(v)).toBeNull();
    const m = await signer.signMedia({ act: "read", path: "hall/pc", ref: "s", until: 1 });
    expect((await signer.verifyMedia(m))?.path).toBe("hall/pc");
  });

  it("rejects tokens from another secret", async () => {
    const other = new Signer("y".repeat(40));
    const t = await other.signAdmin({ sub: "a", email: "a@b", name: "A" }, 60);
    expect(await signer.verifyAdmin(t)).toBeNull();
  });
});
