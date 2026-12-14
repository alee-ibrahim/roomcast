import type { Config } from "./config.ts";

export type OidcDecision =
  | { ok: true; email: string; name: string }
  | { ok: false; email: string; reason: "forbidden" | "groups_overage" };

/**
 * Decides whether an OIDC user may manage roomcast: their email is in OIDC_ADMIN_EMAILS, or one of the groups in the
 * groups claim is in OIDC_ADMIN_GROUPS / OIDC_ALLOWED_GROUPS.
 *
 * Entra ID leaves the groups out of the token when a user is in too many groups ("overage": `_claim_names.groups`
 * or `hasgroups` instead of the list). We do not call Microsoft Graph; such users are refused with a reason that
 * tells the operator to send only the groups assigned to the application.
 */
export function decideOidcAdmin(
  cfg: Pick<Config, "adminEmails" | "adminGroups" | "OIDC_GROUPS_CLAIM">,
  claims: Record<string, unknown>,
): OidcDecision {
  const email = String(claims.email ?? claims.preferred_username ?? claims.upn ?? "").toLowerCase();
  const name = String(claims.name || email);
  if (email !== "" && cfg.adminEmails.includes(email)) return { ok: true, email, name };

  const raw = claims[cfg.OIDC_GROUPS_CLAIM];
  const groups = Array.isArray(raw) ? raw.map(String) : typeof raw === "string" && raw ? [raw] : [];
  if (groups.some((g) => cfg.adminGroups.includes(g))) return { ok: true, email, name };

  const claimNames = claims._claim_names;
  const overage =
    !Array.isArray(raw) &&
    ((typeof claimNames === "object" && claimNames !== null && cfg.OIDC_GROUPS_CLAIM in claimNames) ||
      claims.hasgroups === true ||
      claims.hasgroups === "true");
  if (overage && cfg.adminGroups.length) return { ok: false, email, reason: "groups_overage" };
  return { ok: false, email, reason: "forbidden" };
}
