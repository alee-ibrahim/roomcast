import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";

/** Seconds until `deadline` (a local Date.now() time), updated every second. */
export function useSecondsLeft(deadline: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (deadline === null) return;
    const t = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(t);
  }, [deadline]);
  return deadline === null ? null : Math.max(0, Math.ceil((deadline - now) / 1000));
}

/**
 * Small ring that empties until the rolling code expires (every minute), with the seconds left. `deadline` is a local
 * Date.now() time (the server's changesIn added to the time it was fetched).
 */
export function PinCountdown({ deadline, period = 60, className }: { deadline: number; period?: number; className?: string }) {
  const left = useSecondsLeft(deadline) ?? 0;
  const frac = Math.min(1, left / period);
  const r = 15;
  const c = 2 * Math.PI * r;
  return (
    <span
      className={cn("relative inline-flex size-9 shrink-0 items-center justify-center", className)}
      role="timer"
      aria-label={`Code expires in ${left} seconds`}
    >
      <svg viewBox="0 0 36 36" className="absolute inset-0 -rotate-90">
        <circle cx="18" cy="18" r={r} fill="none" strokeWidth="3" className="stroke-current opacity-15" />
        <circle
          cx="18"
          cy="18"
          r={r}
          fill="none"
          strokeWidth="3"
          strokeLinecap="round"
          className="stroke-current transition-[stroke-dashoffset] duration-1000 ease-linear"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - frac)}
        />
      </svg>
      <span className="text-[11px] font-medium tabular-nums">{left}</span>
    </span>
  );
}

/** "Expires in 42 s" for a rolling code (a new code takes its place). */
export function ExpiresIn({ deadline, className }: { deadline: number; className?: string }) {
  const left = useSecondsLeft(deadline) ?? 0;
  return <span className={cn("tabular-nums", className)}>{left > 0 ? `Expires in ${left} s` : "New code…"}</span>;
}
