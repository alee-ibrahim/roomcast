export function timeAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

export function timeLeft(iso: string, now = Date.now()): string {
  const m = Math.max(0, Math.round((new Date(iso).getTime() - now) / 60000));
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function deviceKind(ua: string | null | undefined): string {
  if (!ua) return "Unknown";
  if (/iPhone|iPad/.test(ua)) return "iPhone / iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows";
  return "Browser";
}

export const sourceLabel = (s: string) => (s === "pc" ? "Media PC" : "Laptop");

export const ms = (v: number | null | undefined) => (typeof v === "number" ? `${Math.round(v)} ms` : "–");
export const pct = (v: number | null | undefined) => (typeof v === "number" ? `${v.toFixed(1)} %` : "–");
export const kbps = (v: number | null | undefined) =>
  typeof v === "number" ? (v >= 1000 ? `${(v / 1000).toFixed(1)} Mbps` : `${Math.round(v)} kbps`) : "–";

/** Simulcast layer the SFU sends a viewer: f/h/q -> readable. */
export const layerLabel = (l: string | null | undefined) =>
  l === "f" ? "High" : l === "h" ? "Medium" : l === "q" ? "Low" : "–";
