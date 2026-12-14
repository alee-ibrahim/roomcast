import { describe, expect, it } from "vitest";
import { CloudflareTurn, NatAddresses, ViewerIceSource, browserUrls, parseBindingResponse } from "../src/ice.ts";

function bindingResponse(txid: Buffer, ip: string, xor = true): Buffer {
  const attr = Buffer.alloc(12);
  attr.writeUInt16BE(xor ? 0x0020 : 0x0001, 0);
  attr.writeUInt16BE(8, 2);
  attr[5] = 0x01; // IPv4
  const n = ip.split(".").reduce((a, b) => ((a << 8) | Number(b)) >>> 0, 0);
  attr.writeUInt16BE(xor ? 7882 ^ 0x2112 : 7882, 6);
  attr.writeUInt32BE(xor ? (n ^ 0x2112a442) >>> 0 : n, 8);
  const head = Buffer.alloc(20);
  head.writeUInt16BE(0x0101, 0);
  head.writeUInt16BE(attr.length, 2);
  head.writeUInt32BE(0x2112a442, 4);
  txid.copy(head, 8);
  return Buffer.concat([head, attr]);
}

describe("STUN binding response", () => {
  const txid = Buffer.from("0123456789ab");
  it("reads XOR-MAPPED-ADDRESS and MAPPED-ADDRESS", () => {
    expect(parseBindingResponse(bindingResponse(txid, "203.0.113.15"), txid)).toBe("203.0.113.15");
    expect(parseBindingResponse(bindingResponse(txid, "198.51.100.4", false), txid)).toBe("198.51.100.4");
  });
  it("ignores other transactions and junk", () => {
    expect(parseBindingResponse(bindingResponse(txid, "203.0.113.15"), Buffer.from("xxxxxxxxxxxx"))).toBeNull();
    expect(parseBindingResponse(Buffer.alloc(8), txid)).toBeNull();
  });
});

describe("Cloudflare TURN credentials", () => {
  const reply = {
    iceServers: [
      { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"] },
      { urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turn:turn.cloudflare.com:53?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp"], username: "u", credential: "c" },
    ],
  };

  it("drops port 53 URLs (browsers block them)", () => {
    expect(browserUrls(["turn:a:53?transport=udp", "stun:a:53", "turn:a:3478"])).toEqual(["turn:a:3478"]);
  });

  it("mints once and reuses the credentials for half their lifetime", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(reply), { status: 201 });
    }) as unknown as typeof fetch;
    const t = new CloudflareTurn("key-id", "api-token", 3600, fake);
    const a = await t.servers(0);
    expect(a[1]).toEqual({ urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp"], username: "u", credential: "c" });
    await t.servers(1_799_000);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://rtc.live.cloudflare.com/v1/turn/keys/key-id/credentials/generate-ice-servers");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer api-token");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ ttl: 3600 });
    await t.servers(1_800_001);
    expect(calls).toHaveLength(2);
  });

  it("an API failure leaves TURN out instead of failing the join", async () => {
    const fail = (async () => new Response("no", { status: 403 })) as unknown as typeof fetch;
    const t = new CloudflareTurn("k", "t", 3600, fail);
    const src = new ViewerIceSource(() => t.servers(), null);
    expect(await src.get()).toEqual({ iceServers: [], natIps: [] });
  });
});

describe("media NAT addresses", () => {
  it("keeps fixed addresses and adds the STUN one with auto", async () => {
    let lookups = 0;
    const n = new NatAddresses(["auto", "198.51.100.4", "not-an-ip"], "stun.example:3478", async () => {
      lookups++;
      return "203.0.113.15";
    });
    expect(n.list()).toEqual(["198.51.100.4"]);
    n.start();
    await new Promise((r) => setTimeout(r, 0));
    n.stop();
    expect(lookups).toBe(1);
    expect(n.list()).toEqual(["198.51.100.4", "203.0.113.15"]);
  });

  it("nothing configured: no ICE block in the join response", async () => {
    expect(await new ViewerIceSource(null, null).get()).toBeNull();
  });
});
