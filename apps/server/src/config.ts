import { z } from "zod";

const list = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

const schema = z.object({
  PORT: z.coerce.number().int().default(8080),
  DATABASE_URL: z.string().min(1),
  /** Public base URL of the app, used in QR codes and OIDC redirects, e.g. https://roomcast.example.org */
  PUBLIC_URL: z.url(),
  /** Signs admin and viewer cookies and internal media tokens. At least 32 characters. */
  SESSION_SECRET: z.string().min(32),
  /** MediaMTX WebRTC HTTP listener (WHIP/WHEP), reachable from the app only. */
  MEDIAMTX_URL: z.url().default("http://mediamtx:8889"),
  /** MediaMTX control API. */
  MEDIAMTX_API_URL: z.url().default("http://mediamtx:9997"),
  MEDIAMTX_API_USER: z.string().default("roomcast"),
  MEDIAMTX_API_PASSWORD: z.string().min(16),
  /** Shared secret in the auth hook URL MediaMTX calls (authHTTPAddress=.../internal/mediamtx/auth?key=...). */
  MEDIAMTX_HOOK_KEY: z.string().min(16),
  /** JSON array of RTCIceServer objects given to viewers, e.g. a TURN server. */
  ICE_SERVERS: z.string().default("[]"),
  ADMIN_EMAIL: z.string().optional(),
  ADMIN_PASSWORD: z.string().optional(),
  OIDC_ISSUER: z.string().optional(),
  OIDC_CLIENT_ID: z.string().optional(),
  OIDC_CLIENT_SECRET: z.string().optional(),
  OIDC_LABEL: z.string().default("Sign in with SSO"),
  OIDC_SCOPES: z.string().default("openid email profile"),
  OIDC_ADMIN_EMAILS: z.string().optional(),
  OIDC_ADMIN_GROUPS: z.string().optional(),
  OIDC_GROUPS_CLAIM: z.string().default("groups"),
  /** local (venue LAN server, the default) or cloud (public VPS). Only changes defaults. */
  ROOMCAST_MODE: z.enum(["local", "cloud"]).default("local"),
  /** Rolling (time-window HMAC) QR codes. Default: off in local mode, on in cloud mode. */
  QR_ROTATION: z.stringbool().optional(),
  VIEWER_MAX_HOURS: z.coerce.number().positive().default(4),
  QR_WINDOW_SECONDS: z.coerce.number().int().min(10).max(300).default(30),
  /** Trust X-Forwarded-For (behind a reverse proxy / tunnel). */
  TRUST_PROXY: z.stringbool().default(true),
  /** Fake relay state (no MediaMTX) for demos and UI screenshots. */
  DEMO_MEDIA: z.stringbool().default(false),
  WEB_DIST: z.string().optional(),
});

export type Config = z.infer<typeof schema> & {
  adminEmails: string[];
  adminGroups: string[];
  iceServers: unknown[];
  localLogin: boolean;
  oidc: boolean;
  secureCookies: boolean;
  qrRotation: boolean;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.parse(env);
  let iceServers: unknown[] = [];
  try {
    const v: unknown = JSON.parse(parsed.ICE_SERVERS);
    if (Array.isArray(v)) iceServers = v;
  } catch {
    throw new Error("ICE_SERVERS must be a JSON array");
  }
  return {
    ...parsed,
    PUBLIC_URL: parsed.PUBLIC_URL.replace(/\/+$/, ""),
    adminEmails: list(parsed.OIDC_ADMIN_EMAILS).map((e) => e.toLowerCase()),
    adminGroups: list(parsed.OIDC_ADMIN_GROUPS),
    iceServers,
    localLogin: Boolean(parsed.ADMIN_EMAIL && parsed.ADMIN_PASSWORD),
    oidc: Boolean(parsed.OIDC_ISSUER && parsed.OIDC_CLIENT_ID),
    secureCookies: parsed.PUBLIC_URL.startsWith("https://"),
    qrRotation: parsed.QR_ROTATION ?? parsed.ROOMCAST_MODE === "cloud",
  };
}
