import { Hono, type Context, type MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import * as oidc from "openid-client";
import { z } from "zod";
import { type AppEnv, type Deps, RateLimiter, audit, clientIp } from "../context.ts";
import { decideOidcAdmin } from "../oidc-access.ts";
import { safeEqual } from "../tokens.ts";

const ADMIN_COOKIE = "rc_admin";
const STATE_COOKIE = "rc_oidc";
const ADMIN_TTL = 12 * 3600;

export function requireAdmin(deps: Deps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const claims = await deps.signer.verifyAdmin(getCookie(c, ADMIN_COOKIE));
    if (!claims) return c.json({ error: "unauthorized" }, 401);
    // CSRF: state-changing admin requests must come from our own front end (custom header; SameSite=Lax cookie).
    if (c.req.method !== "GET" && c.req.header("x-roomcast") !== "1") return c.json({ error: "csrf" }, 403);
    c.set("admin", claims);
    await next();
  };
}

export function authRoutes(deps: Deps) {
  const { cfg, signer, db } = deps;
  const app = new Hono<AppEnv>();
  const loginLimiter = new RateLimiter(10, 60_000);
  let oidcConfig: Promise<oidc.Configuration> | undefined;
  const getOidc = () => {
    oidcConfig ??= oidc
      .discovery(new URL(cfg.OIDC_ISSUER!), cfg.OIDC_CLIENT_ID!, cfg.OIDC_CLIENT_SECRET)
      .catch((err: unknown) => {
        oidcConfig = undefined;
        throw err;
      });
    return oidcConfig;
  };

  const issue = async (c: Context, email: string, name: string, sub: string) => {
    const token = await signer.signAdmin({ sub, email, name }, ADMIN_TTL);
    setCookie(c, ADMIN_COOKIE, token, {
      httpOnly: true,
      secure: cfg.secureCookies,
      sameSite: "Lax",
      path: "/",
      maxAge: ADMIN_TTL,
    });
    await audit(db, email, "admin.login", null);
  };

  app.get("/config", (c) =>
    c.json({ local: cfg.localLogin, oidc: cfg.oidc, oidcLabel: cfg.OIDC_LABEL, mode: cfg.ROOMCAST_MODE, accessMode: cfg.ACCESS_MODE }),
  );

  app.get("/me", async (c) => {
    const claims = await signer.verifyAdmin(getCookie(c, ADMIN_COOKIE));
    if (!claims) return c.json({ error: "unauthorized" }, 401);
    return c.json({ email: claims.email, name: claims.name });
  });

  app.post("/login", async (c) => {
    if (!cfg.localLogin) return c.json({ error: "local_login_disabled" }, 404);
    if (!loginLimiter.allow(clientIp(c, cfg.TRUST_PROXY))) return c.json({ error: "rate_limited" }, 429);
    const body = z.object({ email: z.string(), password: z.string() }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid" }, 400);
    const okEmail = safeEqual(body.data.email.trim().toLowerCase(), cfg.ADMIN_EMAIL!.trim().toLowerCase());
    const okPass = safeEqual(body.data.password, cfg.ADMIN_PASSWORD!);
    if (!okEmail || !okPass) return c.json({ error: "invalid_credentials" }, 401);
    await issue(c, cfg.ADMIN_EMAIL!.toLowerCase(), "Administrator", "local:admin");
    return c.json({ ok: true });
  });

  app.post("/logout", (c) => {
    deleteCookie(c, ADMIN_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  app.get("/oidc/start", async (c) => {
    if (!cfg.oidc) return c.text("SSO is not configured", 404);
    const config = await getOidc();
    const verifier = oidc.randomPKCECodeVerifier();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    setCookie(c, STATE_COOKIE, await signer.signState({ verifier, state, nonce }), {
      httpOnly: true,
      secure: cfg.secureCookies,
      sameSite: "Lax",
      path: "/api/auth/oidc",
      maxAge: 600,
    });
    const url = oidc.buildAuthorizationUrl(config, {
      redirect_uri: `${cfg.PUBLIC_URL}/api/auth/oidc/callback`,
      scope: cfg.OIDC_SCOPES,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
      state,
      nonce,
      // "Use a different account" after a refusal.
      ...(c.req.query("prompt") === "select_account" ? { prompt: "select_account" } : {}),
    });
    return c.redirect(url.href, 302);
  });

  app.get("/oidc/callback", async (c) => {
    if (!cfg.oidc) return c.text("SSO is not configured", 404);
    const st = await signer.verifyState(getCookie(c, STATE_COOKIE));
    deleteCookie(c, STATE_COOKIE, { path: "/api/auth/oidc" });
    if (!st) return c.redirect("/admin/login?error=expired", 302);
    try {
      const config = await getOidc();
      const current = new URL(c.req.url);
      const callbackUrl = new URL(`${cfg.PUBLIC_URL}/api/auth/oidc/callback${current.search}`);
      const tokens = await oidc.authorizationCodeGrant(config, callbackUrl, {
        pkceCodeVerifier: st.verifier,
        expectedState: st.state,
        expectedNonce: st.nonce,
      });
      const claims: Record<string, unknown> = tokens.claims() ?? {};
      const decision = decideOidcAdmin(cfg, claims);
      if (!decision.ok) {
        await audit(db, decision.email || "unknown", "admin.login_denied", null, { reason: decision.reason });
        if (decision.reason === "groups_overage") {
          console.warn("OIDC: groups claim missing (overage); send only groups assigned to the application");
        }
        return c.redirect(`/admin/login?error=${decision.reason}`, 302);
      }
      await issue(c, decision.email, decision.name, `oidc:${String(claims.sub)}`);
      return c.redirect("/admin", 302);
    } catch (err) {
      console.error("OIDC callback failed", err);
      return c.redirect("/admin/login?error=sso", 302);
    }
  });

  return app;
}
