import { Hono } from "hono";
import { z } from "zod";
import type { Deps } from "../context.ts";
import { safeEqual } from "../tokens.ts";

const hookBody = z.object({
  user: z.string().optional().default(""),
  password: z.string().optional().default(""),
  token: z.string().optional().default(""),
  action: z.string(),
  path: z.string().optional().default(""),
  protocol: z.string().optional().default(""),
});

/**
 * MediaMTX HTTP auth hook (authMethod: http). Not public: MediaMTX calls it on the internal network with
 * ?key=MEDIAMTX_HOOK_KEY. Publish/read need the short-lived internal token the app minted for exactly that path;
 * api/metrics need the API credentials. Everything else (RTSP, RTMP, HLS, SRT, playback, pprof) is refused.
 */
export function hookRoutes(deps: Deps) {
  const { cfg, signer } = deps;
  const app = new Hono();

  app.post("/internal/mediamtx/auth", async (c) => {
    if (!safeEqual(c.req.query("key") ?? "", cfg.MEDIAMTX_HOOK_KEY)) return c.body(null, 403);
    const parsed = hookBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.body(null, 400);
    const b = parsed.data;

    if (b.action === "api" || b.action === "metrics") {
      const ok = safeEqual(b.user, cfg.MEDIAMTX_API_USER) && safeEqual(b.password, cfg.MEDIAMTX_API_PASSWORD);
      return c.body(null, ok ? 200 : 401);
    }

    if ((b.action === "publish" || b.action === "read") && b.protocol === "webrtc") {
      const claims = await signer.verifyMedia(b.token || b.password);
      if (!claims || claims.act !== b.action || claims.path !== b.path) return c.body(null, 401);
      return c.json({ expireAt: new Date(claims.until * 1000).toISOString() });
    }

    return c.body(null, 401);
  });

  return app;
}
