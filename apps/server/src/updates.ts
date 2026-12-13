/**
 * When a sender may apply a staged update. Presenter machines apply whenever they are not live. Always-on machines
 * are always live, so they also apply once nobody has watched for `idleMinutes`, or inside the nightly `window`
 * (machine local time), whichever comes first. Per-machine values override the server defaults.
 */

/** "HH:MM-HH:MM" (end may be 24:00; a window may cross midnight). */
export const WINDOW_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-4]):[0-5][0-9]$/;

export interface UpdateWhen {
  /** Apply after this many minutes without viewers; null = never by viewer count. */
  idleMinutes: number | null;
  /** Nightly window "HH:MM-HH:MM", or null = none. */
  window: string | null;
}

export function parseIdleMinutes(v: number | null): number | null {
  return v === null || v <= 0 ? null : v;
}

export function parseWindow(v: string | null): string | null {
  return v && v !== "off" && WINDOW_RE.test(v) ? v : null;
}

export function updateWhen(
  defaults: { idleMinutes: number; window: string },
  m: { update_idle_minutes: number | null; update_window: string | null },
): UpdateWhen {
  return {
    idleMinutes: parseIdleMinutes(m.update_idle_minutes ?? defaults.idleMinutes),
    window: parseWindow(m.update_window ?? defaults.window),
  };
}
