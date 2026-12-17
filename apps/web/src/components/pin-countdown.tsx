import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";

/**
 * Small ring that empties until the rolling code changes (every minute), with the seconds left. `deadline` is a local
 * Date.now() time (the server's changesIn added to the time it was fetched).
 */
export function PinCountdown({ deadline, period = 60, className }: { deadline: number; period?: number; className?: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);
  const left = Math.max(0, Math.ceil((deadline - now) / 1000));
  const frac = Math.min(1, left / period);
  const r = 15;
  const c = 2 * Math.PI * r;
  return (
    <span
      className={cn("relative inline-flex size-9 shrink-0 items-center justify-center", className)}
      role="timer"
      aria-label={`New code in ${left} seconds`}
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
