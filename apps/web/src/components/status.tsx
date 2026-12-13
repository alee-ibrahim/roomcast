import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/** Status colours that mean something: green = live/online, amber = attention, grey = off. */
export const TONE = {
  live: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  warn: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  off: "bg-muted text-muted-foreground",
  bad: "bg-destructive/10 text-destructive",
} as const;

export function Dot({ on, className }: { on: boolean; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn("inline-block size-2 shrink-0 rounded-full", on ? "bg-emerald-500" : "bg-muted-foreground/40", className)}
    />
  );
}

export function StatusBadge({ tone, children, className }: { tone: keyof typeof TONE; children: React.ReactNode; className?: string }) {
  return (
    <Badge variant="secondary" className={cn(TONE[tone], className)}>
      {children}
    </Badge>
  );
}
