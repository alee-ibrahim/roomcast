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

export interface SourceState {
  online: boolean;
  viewers: number;
}

export interface Room {
  id: string;
  slug: string;
  name: string;
  liveSource: Source;
  effectiveSource: Source;
  failover: boolean;
  open: boolean;
  epoch: number;
  sessionStartedAt: string;
  overlayEnabled: boolean;
  hasDisplayKey: boolean;
  sources: Record<Source, SourceState>;
  viewers: number;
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
  source?: string | null;
}

export interface ViewerSession {
  id: string;
  roomId: string;
  roomSlug?: string;
  roomName?: string;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string | null;
  ip: string | null;
  userAgent: string | null;
  stats: ViewerStats | null;
  statsAt: string | null;
}

export interface RoomDetail extends Room {
  qr: { url: string; rotating: boolean; expiresIn: number | null };
  devices: Device[];
  sessions: ViewerSession[];
  stats: {
    reporting: number;
    latencyAvgMs: number | null;
    latencyP95Ms: number | null;
    rttAvgMs: number | null;
    lossAvgPct: number | null;
    kbpsAvg: number | null;
    fpsAvg: number | null;
    reconnects: number;
  };
}

export interface Overview {
  relayOk: boolean;
  mode: "local" | "cloud";
  qrRotation: boolean;
  rooms: number;
  liveRooms: number;
  viewers: number;
  sessions: number;
  devices: number;
  devicesOnline: number;
}

export interface AuthConfig {
  local: boolean;
  oidc: boolean;
  oidcLabel: string;
  mode: "local" | "cloud";
}

export interface Me {
  email: string;
  name: string;
}
