import { describe, expect, it } from "vitest";
import { natTwins, sdpWithNatTwins } from "./nat-twins";

const HOST = "candidate:1 1 udp 2130706431 172.19.7.213 7882 typ host generation 0";

describe("media NAT twins", () => {
  it("copies a private UDP host candidate with each NAT address", () => {
    expect(natTwins(HOST, ["203.0.113.7", "198.51.100.2"])).toEqual([
      "candidate:1 1 udp 2130706431 203.0.113.7 7882 typ host generation 0",
      "candidate:1 1 udp 2130706431 198.51.100.2 7882 typ host generation 0",
    ]);
  });

  it("leaves public, TCP, relay and non-candidate lines alone", () => {
    const ips = ["203.0.113.7"];
    expect(natTwins("candidate:1 1 udp 2130706431 198.51.100.9 7882 typ host", ips)).toEqual([]);
    expect(natTwins("candidate:2 1 tcp 1671430143 172.19.7.213 7881 typ host tcptype passive", ips)).toEqual([]);
    expect(natTwins("candidate:3 1 udp 8265727 172.19.7.213 3478 typ relay raddr 0.0.0.0 rport 0", ips)).toEqual([]);
    expect(natTwins("a=mid:0", ips)).toEqual([]);
  });

  it("adds twins right after the SDP candidate lines, keeping CRLF", () => {
    const sdp = ["v=0", `a=${HOST}`, "a=end-of-candidates", ""].join("\r\n");
    expect(sdpWithNatTwins(sdp, ["203.0.113.7"])).toBe(
      ["v=0", `a=${HOST}`, "a=candidate:1 1 udp 2130706431 203.0.113.7 7882 typ host generation 0", "a=end-of-candidates", ""].join("\r\n"),
    );
    expect(sdpWithNatTwins(sdp, [])).toBe(sdp);
  });
});
