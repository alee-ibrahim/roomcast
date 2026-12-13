export type Source = "laptop" | "pc";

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

export type SourceMode = "auto" | Source;

export interface SourceState {
  online: boolean;
  layers: number;
}

export interface Room {
  id: string;
  slug: string;
  name: string;
  liveSource: SourceMode;
  effectiveSource: Source;
  reason: string | null;
  autoIdleMinutes: number;
  epoch: number;
  lastActiveAt: string | null;
  overlayEnabled: boolean;
  hasDisplayKey: boolean;
  sources: Record<Source, SourceState>;
  viewers: number;
}

export interface SenderStats {
  status?: string;
  cpuPct?: number | null;
  gpuEncodePct?: number | null;
  encodeMs?: number | null;
  fps?: number | null;
  layers?: { rid: string; width: number; height: number; kbps: number }[];
  encoder?: string | null;
  display?: string | null;
  displayActive?: boolean;
  droppedFrames?: number | null;
}

export interface Device {
  id: string;
  roomId: string;
  roomSlug?: string;
  roomName?: string;
  source: Source;
  name: string;
  tokenPrefix: string;
  createdAt: string;
  lastSeenAt: string | null;
  lastIp: string | null;
  revokedAt: string | null;
  version: string | null;
  updateChannel: "stable" | "beta";
  updateHold: boolean;
  updatePin: string | null;
  stats: SenderStats | null;
  statsAt: string | null;
  contentChangedAt: string | null;
}

export interface ViewerStats {
  latencyMs?: number | null;
  rttMs?: number | null;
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
  roomSlug?: string;
  roomName?: string;
  sessionId: string | null;
  ip: string | null;
  userAgent: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  stats: ViewerStats;
}

export interface RoomDetail extends Room {
  qr: { url: string; rotating: boolean; expiresIn: number | null };
  devices: Device[];
  viewerList: Viewer[];
  stats: {
    reporting: number;
    latencyAvgMs: number | null;
    latencyP95Ms: number | null;
    rttAvgMs: number | null;
    lossAvgPct: number | null;
    kbpsAvg: number | null;
    fpsAvg: number | null;
    reconnects: number;
    layers: Record<string, number>;
  };
}

export interface Overview {
  relayOk: boolean;
  mode: "local" | "cloud";
  qrRotation: boolean;
  rooms: number;
  liveRooms: number;
  viewers: number;
  devices: number;
  devicesOnline: number;
}

export interface AuthConfig {
  local: boolean;
  oidc: boolean;
  oidcLabel: string;
  mode: "local" | "cloud";
  qrRotation: boolean;
}

export interface Me {
  email: string;
  name: string;
}
