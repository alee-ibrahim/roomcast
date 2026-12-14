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
  /** LiveKit server as the app reaches it (HTTP API + WHIP), e.g. http://livekit:7880 */
  LIVEKIT_URL: z.url().default("http://livekit:7880"),
  /** LiveKit signalling URL for browsers; default: PUBLIC_URL with ws(s):// and the /lk prefix (reverse proxy) */
  LIVEKIT_PUBLIC_URL: z.string().optional(),
  LIVEKIT_API_KEY: z.string().min(3),
  LIVEKIT_API_SECRET: z.string().min(32),
  /** Lets tray apps register themselves (setting enroll_key in their config) instead of an admin adding each one. */
  ENROLL_KEY: z.string().min(16).optional(),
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
  /** local (venue LAN server, the default) or cloud (public VPS). Informational (shown in the admin). */
  ROOMCAST_MODE: z.enum(["local", "cloud"]).default("local"),
  /**
   * Who may watch. pairing (default): a 6-character code per channel (in the QR, on the screen); a viewer enters it
   * once and keeps watching until disconnected. off: anyone who can reach the server.
   */
  ACCESS_MODE: z.enum(["off", "pairing"]).default("pairing"),
  /** Always-on machines get a new pairing code daily at this time (server local time, "HH:MM"), or "off". */
  PAIRING_ROTATE_AT: z.string().regex(/^(off|([01][0-9]|2[0-3]):[0-5][0-9])$/).default("04:00"),
  /** Always-on machines apply a staged sender update after this many minutes without viewers (0 = never). */
  UPDATE_IDLE_MINUTES: z.coerce.number().int().min(0).max(1440).default(10),
  /** ...or inside this nightly window, machine local time ("HH:MM-HH:MM", or "off"). */
  UPDATE_WINDOW: z.string().regex(/^(off|([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-4]):[0-5][0-9])$/).default("03:00-05:00"),
  /** Trust X-Forwarded-For (behind a reverse proxy / tunnel). */
  TRUST_PROXY: z.stringbool().default(true),
  /** Fake relay state (no LiveKit) for demos and UI screenshots. */
  DEMO_MEDIA: z.stringbool().default(false),
  WEB_DIST: z.string().optional(),
});

export type Config = z.infer<typeof schema> & {
  adminEmails: string[];
  adminGroups: string[];
  livekitPublicUrl: string;
  localLogin: boolean;
  oidc: boolean;
  secureCookies: boolean;
  pairing: boolean;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.parse(env);
  const publicUrl = parsed.PUBLIC_URL.replace(/\/+$/, "");
  return {
    ...parsed,
    PUBLIC_URL: publicUrl,
    adminEmails: list(parsed.OIDC_ADMIN_EMAILS).map((e) => e.toLowerCase()),
    adminGroups: list(parsed.OIDC_ADMIN_GROUPS),
    livekitPublicUrl: (parsed.LIVEKIT_PUBLIC_URL ?? `${publicUrl.replace(/^http/, "ws")}/lk`).replace(/\/+$/, ""),
    localLogin: Boolean(parsed.ADMIN_EMAIL && parsed.ADMIN_PASSWORD),
    oidc: Boolean(parsed.OIDC_ISSUER && parsed.OIDC_CLIENT_ID),
    secureCookies: parsed.PUBLIC_URL.startsWith("https://"),
    pairing: parsed.ACCESS_MODE === "pairing",
  };
}
