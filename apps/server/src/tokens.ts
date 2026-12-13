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
// Signed JWTs (HS256): admin session, viewer session, OIDC state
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

export class Signer {
  readonly #admin: Uint8Array;
  readonly #viewer: Uint8Array;
  readonly #state: Uint8Array;

  constructor(secret: string) {
    this.#admin = deriveKey(secret, "admin");
    this.#viewer = deriveKey(secret, "viewer");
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
  signState(c: Record<string, string>) {
    return this.#sign(c, this.#state, "oidc-state", 600);
  }
  verifyState(t: string | undefined) {
    return this.#verify<Record<string, string>>(t, this.#state, "oidc-state");
  }
}
