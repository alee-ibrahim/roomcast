import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";

/** Derives an independent key per purpose from SESSION_SECRET. */
export function deriveKey(secret: string, purpose: string): Uint8Array {
  return new Uint8Array(createHmac("sha256", secret).update(`roomcast:${purpose}`).digest());
}

export function randomToken(prefix: string, bytes = 32): string {
  return `${prefix}${randomBytes(bytes).toString("base64url")}`;
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

// ---------------------------------------------------------------------------------------------------------------
// Rolling QR: t = "<window>.<mac>", mac = base64url(HMAC-SHA256(qr_secret, "<slug>.<epoch>.<window>"))[0..16]
// ---------------------------------------------------------------------------------------------------------------

export function qrWindow(nowMs: number, windowSeconds: number): number {
  return Math.floor(nowMs / 1000 / windowSeconds);
}

export function qrMac(secret: Buffer, slug: string, epoch: number, window: number): string {
  return createHmac("sha256", secret).update(`${slug}.${epoch}.${window}`).digest().subarray(0, 16).toString("base64url");
}

export function qrToken(secret: Buffer, slug: string, epoch: number, nowMs: number, windowSeconds: number): string {
  const w = qrWindow(nowMs, windowSeconds);
  return `${w}.${qrMac(secret, slug, epoch, w)}`;
}

/** Accepts the current and the previous window only. */
export function verifyQrToken(
  token: string,
  secret: Buffer,
  slug: string,
  epoch: number,
  nowMs: number,
  windowSeconds: number,
): boolean {
  const m = /^(\d{1,12})\.([A-Za-z0-9_-]{22})$/.exec(token);
  if (!m) return false;
  const w = Number(m[1]);
  const current = qrWindow(nowMs, windowSeconds);
  if (w !== current && w !== current - 1) return false;
  return safeEqual(m[2]!, qrMac(secret, slug, epoch, w));
}

/** Seconds until the QR shown now stops being accepted for new scans. */
export function qrSecondsLeft(nowMs: number, windowSeconds: number): number {
  const w = qrWindow(nowMs, windowSeconds);
  return Math.max(1, Math.round(((w + 1) * windowSeconds * 1000 - nowMs) / 1000));
}

// ---------------------------------------------------------------------------------------------------------------
// Signed JWTs (HS256): admin session, viewer session, internal media token
// ---------------------------------------------------------------------------------------------------------------

export interface AdminClaims {
  sub: string;
  email: string;
  name: string;
}

export interface ViewerClaims {
  sid: string;
  room: string;
  epoch: number;
}

export interface MediaClaims {
  act: "publish" | "read";
  path: string;
  /** viewer session id (read) or device id (publish) */
  ref: string;
  /** unix seconds when the relay must close the session */
  until: number;
}

export class Signer {
  readonly #admin: Uint8Array;
  readonly #viewer: Uint8Array;
  readonly #media: Uint8Array;
  readonly #state: Uint8Array;

  constructor(secret: string) {
    this.#admin = deriveKey(secret, "admin");
    this.#viewer = deriveKey(secret, "viewer");
    this.#media = deriveKey(secret, "media");
    this.#state = deriveKey(secret, "oidc-state");
  }

  #sign(payload: Record<string, unknown>, key: Uint8Array, aud: string, expSeconds: number): Promise<string> {
    return new SignJWT(payload)
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt()
      .setAudience(aud)
      .setExpirationTime(Math.floor(Date.now() / 1000) + Math.max(1, Math.floor(expSeconds)))
      .sign(key);
  }

  async #verify<T>(token: string | undefined, key: Uint8Array, aud: string): Promise<T | null> {
    if (!token) return null;
    try {
      const { payload } = await jwtVerify(token, key, { audience: aud, algorithms: ["HS256"] });
      return payload as T;
    } catch {
      return null;
    }
  }

  signAdmin(c: AdminClaims, expSeconds: number) {
    return this.#sign({ ...c }, this.#admin, "admin", expSeconds);
  }
  verifyAdmin(t: string | undefined) {
    return this.#verify<AdminClaims>(t, this.#admin, "admin");
  }
  signViewer(c: ViewerClaims, expSeconds: number) {
    return this.#sign({ ...c }, this.#viewer, "viewer", expSeconds);
  }
  verifyViewer(t: string | undefined) {
    return this.#verify<ViewerClaims>(t, this.#viewer, "viewer");
  }
  signMedia(c: MediaClaims) {
    return this.#sign({ ...c }, this.#media, "mediamtx", 60);
  }
  verifyMedia(t: string | undefined) {
    return this.#verify<MediaClaims>(t, this.#media, "mediamtx");
  }
  signState(c: Record<string, string>) {
    return this.#sign(c, this.#state, "oidc-state", 600);
  }
  verifyState(t: string | undefined) {
    return this.#verify<Record<string, string>>(t, this.#state, "oidc-state");
  }
}
