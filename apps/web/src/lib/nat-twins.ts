/**
 * Media NAT addresses (server MEDIA_NAT_IPS): LiveKit advertises only its private LAN address. For every private UDP
 * host candidate it sends, the viewer adds a copy with each public address the media server's traffic leaves from.
 * The copy itself never connects (no inbound port there), but it makes the phone's TURN relay create a permission
 * for that address, so LiveKit's own connectivity checks (sent out to the phone's relay address) get through and ICE
 * connects over the relay. On the LAN the private candidate still wins, as before.
 */

const PRIVATE_V4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;
const V4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

let natIps: string[] = [];
let installed = false;

/** Copies of one candidate line ("candidate:..." or "a=candidate:...") with the NAT addresses, or none. */
export function natTwins(line: string, ips: string[] = natIps): string[] {
  // <foundation> <component> <transport> <priority> <address> <port> typ <type> ...
  const parts = line.split(" ");
  if (parts.length < 8 || parts[6] !== "typ" || parts[7] !== "host") return [];
  if (parts[2]!.toLowerCase() !== "udp" || !PRIVATE_V4.test(parts[4]!)) return [];
  return ips
    .filter((ip) => ip !== parts[4])
    .map((ip) => {
      const p = [...parts];
      p[4] = ip;
      return p.join(" ");
    });
}

/** Adds the twin lines after each candidate line of an SDP. */
export function sdpWithNatTwins(sdp: string, ips: string[] = natIps): string {
  if (!ips.length) return sdp;
  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  const out: string[] = [];
  for (const l of sdp.split(eol)) {
    out.push(l);
    if (l.startsWith("a=candidate:")) out.push(...natTwins(l, ips));
  }
  return out.join(eol);
}

/** Sets the addresses; the first non-empty list patches RTCPeerConnection (once, for the page's lifetime). */
export function setMediaNatIps(ips: string[] | undefined) {
  natIps = (ips ?? []).filter((ip) => V4.test(ip));
  if (installed || !natIps.length || typeof RTCPeerConnection === "undefined") return;
  installed = true;
  const proto = RTCPeerConnection.prototype;
  const addIceCandidate = proto.addIceCandidate as (this: RTCPeerConnection, c?: RTCIceCandidateInit) => Promise<void>;
  const setRemoteDescription = proto.setRemoteDescription as (this: RTCPeerConnection, d: RTCSessionDescriptionInit) => Promise<void>;
  proto.addIceCandidate = async function (this: RTCPeerConnection, c?: RTCIceCandidateInit | RTCIceCandidate | null) {
    await addIceCandidate.call(this, c ?? undefined);
    const init: RTCIceCandidateInit | undefined = c ? ("toJSON" in c ? c.toJSON() : c) : undefined;
    for (const twin of init?.candidate ? natTwins(init.candidate) : []) {
      await addIceCandidate.call(this, { ...init, candidate: twin }).catch(() => undefined);
    }
  } as typeof proto.addIceCandidate;
  proto.setRemoteDescription = function (this: RTCPeerConnection, d?: RTCSessionDescriptionInit) {
    const desc = d?.sdp ? { type: d.type, sdp: sdpWithNatTwins(d.sdp) } : d;
    return setRemoteDescription.call(this, desc as RTCSessionDescriptionInit);
  } as typeof proto.setRemoteDescription;
}
