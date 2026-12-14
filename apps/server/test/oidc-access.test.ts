import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { decideOidcAdmin } from "../src/oidc-access.ts";

const base = {
  DATABASE_URL: "postgres://x",
  PUBLIC_URL: "https://roomcast.example.org",
  SESSION_SECRET: "s".repeat(40),
  LIVEKIT_API_KEY: "key",
  LIVEKIT_API_SECRET: "l".repeat(40),
};

describe("admin sign-in config", () => {
  it("merges OIDC_ALLOWED_GROUPS with OIDC_ADMIN_GROUPS", () => {
    const cfg = loadConfig({ ...base, OIDC_ADMIN_GROUPS: "a, b", OIDC_ALLOWED_GROUPS: "b,c" });
    expect(cfg.adminGroups).toEqual(["a", "b", "c"]);
  });

  it("LOCAL_LOGIN: auto follows the credentials, off disables, on requires them", () => {
    const creds = { ADMIN_EMAIL: "admin@example.org", ADMIN_PASSWORD: "pw" };
    expect(loadConfig({ ...base, ...creds }).localLogin).toBe(true);
    expect(loadConfig(base).localLogin).toBe(false);
    expect(loadConfig({ ...base, ...creds, LOCAL_LOGIN: "off" }).localLogin).toBe(false);
    expect(loadConfig({ ...base, ...creds, LOCAL_LOGIN: "on" }).localLogin).toBe(true);
    expect(() => loadConfig({ ...base, LOCAL_LOGIN: "on" })).toThrow(/LOCAL_LOGIN=on/);
    expect(() => loadConfig({ ...base, LOCAL_LOGIN: "maybe" })).toThrow();
  });
});

describe("decideOidcAdmin", () => {
  const cfg = { adminEmails: ["boss@example.org"], adminGroups: ["g-admins"], OIDC_GROUPS_CLAIM: "groups" };

  it("allows a member of an allowed group and keeps the display name", () => {
    expect(decideOidcAdmin(cfg, { preferred_username: "Ann@Example.org", name: "Ann Lee", groups: ["x", "g-admins"] })).toEqual({
      ok: true,
      email: "ann@example.org",
      name: "Ann Lee",
    });
  });

  it("allows an allow-listed email without groups", () => {
    expect(decideOidcAdmin(cfg, { email: "boss@example.org" }).ok).toBe(true);
  });

  it("refuses users outside the allowed groups", () => {
    expect(decideOidcAdmin(cfg, { email: "eve@example.org", groups: ["other"] })).toEqual({
      ok: false,
      email: "eve@example.org",
      reason: "forbidden",
    });
    expect(decideOidcAdmin(cfg, { email: "eve@example.org" })).toMatchObject({ ok: false, reason: "forbidden" });
  });

  it("refuses Entra group overage with its own reason", () => {
    const overage = { email: "ann@example.org", _claim_names: { groups: "src1" }, _claim_sources: { src1: {} } };
    expect(decideOidcAdmin(cfg, overage)).toMatchObject({ ok: false, reason: "groups_overage" });
    expect(decideOidcAdmin(cfg, { email: "ann@example.org", hasgroups: true })).toMatchObject({
      ok: false,
      reason: "groups_overage",
    });
  });

  it("refuses everyone when nothing is allow-listed", () => {
    const none = { adminEmails: [], adminGroups: [], OIDC_GROUPS_CLAIM: "groups" };
    expect(decideOidcAdmin(none, { email: "a@example.org", groups: ["g-admins"] }).ok).toBe(false);
  });
});
