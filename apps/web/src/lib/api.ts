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

export type Mode = "presenter" | "auto";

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
  mode: Mode;
  publishInto: string | null;
  publishIntoCode: string | null;
  publishIntoName: string | null;
  tokenPrefix: string;
  createdAt: string;
  lastSeenAt: string | null;
  lastIp: string | null;
  revokedAt: string | null;
  overlayEnabled: boolean;
  hasDisplayKey: boolean;
  version: string | null;
  updateChannel: "stable" | "beta";
  updateHold: boolean;
  updatePin: string | null;
  /** Per-machine override (null = server default; 0 / "off" = rule off) */
  updateIdleMinutes: number | null;
  updateWindow: string | null;
  /** Screen an always-on machine shares (stable id from stats.screens); null = the sender's config */
  screenId: string | null;
  /** Effective rules the sender gets (null = rule off) */
  updateWhen: UpdateWhen;
  updateDefaults: { idleMinutes: number; window: string };
  stats: SenderStats | null;
  statsAt: string | null;
  link: string;
  live: boolean;
  watching: number;
  channel: { source: string | null; online: boolean; takeover: boolean; viewers: number; layers: number };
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
  machineId: string;
  channelCode?: string;
  channelName?: string;
  sessionId: string | null;
  ip: string | null;
  userAgent: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  stats: ViewerStats;
}

export interface MachineDetail extends Machine {
  /** url = link = what the QR encodes and what people get (/s/<slug>/<code> in pairing mode); base = /s/<slug>;
   * code = the pairing code, null with access off */
  /** base: the link without the PIN (/s/<slug>); code: the PIN (null with access off) */
  qr: { url: string; link: string; base?: string; code: string | null };
  takers: { id: string; name: string; code: string; live: boolean }[];
  viewerList: Viewer[];
  viewerStats: {
    reporting: number;
    latencyAvgMs: number | null;
    latencyP95Ms: number | null;
    rttAvgMs: number | null;
    lossAvgPct: number | null;
    kbpsAvg: number | null;
    reconnects: number;
    layers: Record<string, number>;
  };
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
