import { isIPv4 } from "node:net";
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
  /**
   * Email/password admin sign-in. auto (default): on when ADMIN_EMAIL and ADMIN_PASSWORD are set. off: disabled even
   * if they are set (SSO only). on: required (startup fails without them). Break-glass for an SSO-only server: set
   * LOCAL_LOGIN=on (or remove it) with ADMIN_EMAIL/ADMIN_PASSWORD and restart.
   */
  LOCAL_LOGIN: z.enum(["auto", "on", "off"]).default("auto"),
  OIDC_ISSUER: z.string().optional(),
  OIDC_CLIENT_ID: z.string().optional(),
  OIDC_CLIENT_SECRET: z.string().optional(),
  OIDC_LABEL: z.string().default("Sign in with SSO"),
  OIDC_SCOPES: z.string().default("openid email profile"),
  OIDC_ADMIN_EMAILS: z.string().optional(),
  /** Group IDs (from the groups claim) whose members may sign in. OIDC_ALLOWED_GROUPS is an alias; both are merged. */
  OIDC_ADMIN_GROUPS: z.string().optional(),
  OIDC_ALLOWED_GROUPS: z.string().optional(),
  OIDC_GROUPS_CLAIM: z.string().default("groups"),
  /** local (venue LAN server, the default) or cloud (public VPS). Informational (shown in the admin). */
  ROOMCAST_MODE: z.enum(["local", "cloud"]).default("local"),
  /**
   * Who may watch. pairing (default): a 4-character code (PIN) per channel (in the QR, on the screen); a viewer enters it
   * once and keeps watching until disconnected. off: anyone who can reach the server.
   */
  ACCESS_MODE: z.enum(["off", "pairing"]).default("pairing"),
  /** Always-on machines get a new pairing code daily at this time (server local time, "HH:MM"), or "off". */
  PAIRING_ROTATE_AT: z.string().regex(/^(off|([01][0-9]|2[0-3]):[0-5][0-9])$/).default("04:00"),
  /** Always-on machines apply a staged sender update after this many minutes without viewers (0 = never). */
  UPDATE_IDLE_MINUTES: z.coerce.number().int().min(0).max(1440).default(10),
  /** ...or inside this nightly window, machine local time ("HH:MM-HH:MM", or "off"). */
  UPDATE_WINDOW: z.string().regex(/^(off|([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-4]):[0-5][0-9])$/).default("03:00-05:00"),
  /**
   * TURN for viewers off the venue network (phones on mobile data): none (default), cloudflare (short-lived
   * credentials from a Cloudflare Realtime TURN key) or static (TURN_URLS + TURN_USERNAME/TURN_CREDENTIAL).
   */
  TURN_PROVIDER: z.enum(["none", "cloudflare", "static"]).default("none"),
  CLOUDFLARE_TURN_KEY_ID: z.string().optional(),
  CLOUDFLARE_TURN_KEY_API_TOKEN: z.string().optional(),
  /** Lifetime of minted TURN credentials; a viewer gets fresh ones on every (re)join. */
  TURN_TTL_SECONDS: z.coerce.number().int().min(600).max(7 * 86400).default(86400),
  TURN_URLS: z.string().optional(),
  TURN_USERNAME: z.string().optional(),
  TURN_CREDENTIAL: z.string().optional(),
  /**
   * Public IPv4 address(es) the media server's traffic leaves from, when LiveKit advertises only a private address
   * and viewers off the LAN come in through TURN (docs/deploy.md). Comma list; `auto` = look it up over STUN.
   */
  MEDIA_NAT_IPS: z.string().optional(),
  STUN_SERVER: z.string().default("stun.cloudflare.com:3478"),
  /** Viewer joins per client address per minute. Behind a tunnel a whole venue can share one address. */
  JOIN_RATE_LIMIT: z.coerce.number().int().min(1).default(60),
  /** Wrong pairing codes per channel per minute (all addresses together) before its code entry locks for 60 s. */
  PAIR_CHANNEL_LIMIT: z.coerce.number().int().min(1).default(30),
  /** Wrong PINs on the start page per minute across all addresses before it pauses for 60 s (see docs/deploy.md). */
  PAIR_GLOBAL_LIMIT: z.coerce.number().int().min(1).default(30),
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
  turnUrls: string[];
  mediaNatIps: string[];
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.parse(env);
  if (parsed.TURN_PROVIDER === "cloudflare" && !(parsed.CLOUDFLARE_TURN_KEY_ID && parsed.CLOUDFLARE_TURN_KEY_API_TOKEN)) {
    throw new Error("TURN_PROVIDER=cloudflare needs CLOUDFLARE_TURN_KEY_ID and CLOUDFLARE_TURN_KEY_API_TOKEN");
  }
  const turnUrls = list(parsed.TURN_URLS);
  if (parsed.TURN_PROVIDER === "static" && !turnUrls.length) throw new Error("TURN_PROVIDER=static needs TURN_URLS");
  const mediaNatIps = list(parsed.MEDIA_NAT_IPS);
  const badNat = mediaNatIps.filter((s) => s !== "auto" && !isIPv4(s));
  if (badNat.length) throw new Error(`MEDIA_NAT_IPS: not an IPv4 address: ${badNat.join(", ")}`);
  const hasLocalCreds = Boolean(parsed.ADMIN_EMAIL && parsed.ADMIN_PASSWORD);
  if (parsed.LOCAL_LOGIN === "on" && !hasLocalCreds) throw new Error("LOCAL_LOGIN=on needs ADMIN_EMAIL and ADMIN_PASSWORD");
  const publicUrl = parsed.PUBLIC_URL.replace(/\/+$/, "");
  return {
    ...parsed,
    PUBLIC_URL: publicUrl,
    adminEmails: list(parsed.OIDC_ADMIN_EMAILS).map((e) => e.toLowerCase()),
    adminGroups: [...new Set([...list(parsed.OIDC_ADMIN_GROUPS), ...list(parsed.OIDC_ALLOWED_GROUPS)])],
    livekitPublicUrl: (parsed.LIVEKIT_PUBLIC_URL ?? `${publicUrl.replace(/^http/, "ws")}/lk`).replace(/\/+$/, ""),
    localLogin: parsed.LOCAL_LOGIN !== "off" && hasLocalCreds,
    oidc: Boolean(parsed.OIDC_ISSUER && parsed.OIDC_CLIENT_ID),
    secureCookies: parsed.PUBLIC_URL.startsWith("https://"),
    pairing: parsed.ACCESS_MODE === "pairing",
    turnUrls,
    mediaNatIps,
  };
}
