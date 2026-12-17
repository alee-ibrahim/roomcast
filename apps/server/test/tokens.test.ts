import { describe, expect, it } from "vitest";
import { PAIRING_RE, normalizePairingCode } from "../src/channels.ts";
import { newPairingSecret, rawCode } from "../src/pairing.ts";
import { RateLimiter } from "../src/context.ts";
import { Signer } from "../src/tokens.ts";

describe("pairing rate limit", () => {
  it("blocks only after the limit of recorded (wrong) tries", () => {
    const l = new RateLimiter(2, 60_000);
    expect(l.blocked("ip")).toBe(false);
    l.allow("ip");
    expect(l.blocked("ip")).toBe(false);
    l.allow("ip");
    expect(l.blocked("ip")).toBe(true);
    expect(l.blocked("other")).toBe(false);
  });
});

describe("pairing codes", () => {
  it("are 4 characters from the unambiguous alphabet", () => {
    for (let i = 0; i < 200; i++) {
      const c = rawCode(newPairingSecret(), i);
      expect(c).toMatch(PAIRING_RE);
      expect(c).not.toMatch(/[01ILO]/);
    }
  });

  it("accept lower case, spaces and dashes; reject characters codes never use", () => {
    expect(normalizePairingCode(" k7m-2 ")).toBe("K7M2");
    expect(normalizePairingCode("hoi1")).toBe(null); // O/I/1 are not in codes
    expect(normalizePairingCode("abc")).toBe(null);
  });
});

describe("Signer", () => {
  const signer = new Signer("x".repeat(40));

  it("round-trips each token kind and keeps audiences apart", async () => {
    const v = await signer.signViewer({ sid: "s", room: "r", epoch: 3 }, 60);
    expect((await signer.verifyViewer(v))?.epoch).toBe(3);
    expect(await signer.verifyAdmin(v)).toBeNull();
    const st = await signer.signState({ state: "x" });
    expect(await signer.verifyViewer(st)).toBeNull();
  });

  it("rejects tokens from another secret", async () => {
    const other = new Signer("y".repeat(40));
    const t = await other.signAdmin({ sub: "a", email: "a@b", name: "A" }, 60);
    expect(await signer.verifyAdmin(t)).toBeNull();
  });
});
