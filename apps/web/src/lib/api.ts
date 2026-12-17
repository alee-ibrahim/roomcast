export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

export async function api<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init;
  const res = await fetch(path, {
    ...rest,
    credentials: "same-origin",
    headers: {
      ...(json !== undefined ? { "content-type": "application/json" } : {}),
      "x-roomcast": "1",
      ...rest.headers,
    },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  if (res.status === 204) return undefined as T;
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) {
    if (res.status === 401 && path.startsWith("/api/admin") && !location.pathname.startsWith("/admin/login")) {
      location.assign(`/admin/login?next=${encodeURIComponent(location.pathname)}`);
    }
    throw new ApiError(res.status, body.error ?? `http_${res.status}`);
  }
  return body as T;
}


export interface SenderStats {
  status?: string;
  sharing?: string | null;
  cpuPct?: number | null;
  gpuEncodePct?: number | null;
  encodeMs?: number | null;
  fps?: number | null;
  layers?: { rid: string; width: number; height: number; kbps: number }[];
  encoder?: string | null;
  display?: string | null;
  droppedFrames?: number | null;
  /** connected screens, by stable id */
  screens?: SenderScreen[];
  /** id of the screen being shared */
  screen?: string | null;
  /** the chosen screen is not connected: sharing the primary instead */
  screenFallback?: boolean;
  /** following a slideshow to another screen */
  following?: boolean;
}

export interface SenderScreen {
  id: string;
  name: string;
  number: number;
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
}

export interface UpdateWhen {
  idleMinutes: number | null;
  window: string | null;
}

export interface Machine {
  id: string;
  code: string;
  name: string;
  /** starts sharing by itself when Windows starts */
  autoStart: boolean;
  /** the room it belongs to (its link, QR, PIN) */
  roomId: string | null;
  roomCode: string | null;
  roomName: string | null;
  /** the room it shares into right now when that is not its own (tray "Share to") */
  sharingRoomCode: string | null;
  sharingRoomName: string | null;
  tokenPrefix: string;
  createdAt: string;
  lastSeenAt: string | null;
  lastIp: string | null;
  revokedAt: string | null;
  overlayEnabled: boolean;
  version: string | null;
  updateChannel: "stable" | "beta";
  updateHold: boolean;
  updatePin: string | null;
  /** Per-machine override (null = server default; 0 / "off" = rule off) */
  updateIdleMinutes: number | null;
  updateWindow: string | null;
  /** Pinned screen (stable id from stats.screens): shared on Start and auto-start; null = the tray's choice */
  screenId: string | null;
  /** Effective rules the sender gets (null = rule off) */
  updateWhen: UpdateWhen;
  updateDefaults: { idleMinutes: number; window: string };
  stats: SenderStats | null;
  statsAt: string | null;
  link: string | null;
  live: boolean;
  watching: number;
  /** what its own room shows */
  channel: { source: string | null; online: boolean; viewers: number; layers: number };
}

export interface ViewerStats {
  latencyMs?: number | null;
  rttMs?: number | null;
  /** direct (LAN) or relay (TURN, viewer off the venue network) */
  route?: "direct" | "relay" | null;
  jitterMs?: number | null;
  lossPct?: number | null;
  fps?: number | null;
  kbps?: number | null;
  jitterBufferMs?: number | null;
  reconnects?: number | null;
  startupMs?: number | null;
  width?: number | null;
  height?: number | null;
  codec?: string | null;
  layer?: string | null;
  source?: string | null;
}

export interface Viewer {
  id: string;
  roomId: string;
  channelCode?: string;
  channelName?: string;
  sessionId: string | null;
  ip: string | null;
  userAgent: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  stats: ViewerStats;
}

/** url = link = what the QR encodes (/s/<room>/<PIN> in pairing mode); base = /s/<room>; code = the PIN (null with
 * access off) */
export interface QrInfo {
  url: string;
  link: string;
  base?: string;
  code: string | null;
  /** the code rolls every minute: seconds until the next one, and how long a shown code is accepted */
  changesIn?: number | null;
  validFor?: number | null;
}

export interface ViewerSummary {
  reporting: number;
  latencyAvgMs: number | null;
  latencyP95Ms: number | null;
  rttAvgMs: number | null;
  lossAvgPct: number | null;
  kbpsAvg: number | null;
  reconnects: number;
  layers: Record<string, number>;
}

export interface MachineDetail extends Machine {
  /** its room's QR */
  qr: QrInfo | null;
  viewerList: Viewer[];
  viewerStats: ViewerSummary;
}

/** A room: owns the link, QR, PIN and viewers; machines share into it. */
export interface Room {
  id: string;
  code: string;
  name: string;
  createdAt: string;
  hasDisplayKey: boolean;
  link: string;
  qr: QrInfo;
  online: boolean;
  viewers: number;
  /** machine on screen (code) and its name */
  source: string | null;
  sourceName: string | null;
  /** machines assigned to this room or sharing into it now */
  members: { id: string; name: string; live: boolean }[];
}

export interface RoomDetail extends Room {
  viewerList: Viewer[];
  viewerStats: ViewerSummary;
}

export interface Overview {
  relayOk: boolean;
  mode: "local" | "cloud";
  accessMode: "off" | "pairing";
  enrollment: boolean;
  /** link for the tray app's first-run setup (server + enrolment key), null without ENROLL_KEY */
  enrollLink: string | null;
  machines: number;
  machinesOnline: number;
  rooms: number;
  liveShares: number;
  viewers: number;
}

export interface AuthConfig {
  local: boolean;
  oidc: boolean;
  oidcLabel: string;
  mode: "local" | "cloud";
  accessMode: "off" | "pairing";
}

export interface Me {
  email: string;
  name: string;
}
