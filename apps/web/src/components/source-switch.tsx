import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LaptopIcon, MonitorIcon, SparklesIcon } from "lucide-react";
import { toast } from "sonner";
import { Dot } from "@/components/status";
import { Button } from "@/components/ui/button";
import { api, type Room, type SourceMode } from "@/lib/api";
import { cn } from "@/lib/utils";

const OPTIONS: { value: SourceMode; label: string; icon: typeof LaptopIcon }[] = [
  { value: "auto", label: "Auto", icon: SparklesIcon },
  { value: "laptop", label: "Laptop", icon: LaptopIcon },
  { value: "pc", label: "PC", icon: MonitorIcon },
];

/** Auto (default) or a manual override of what every phone in the room shows. */
export function SourceSwitch({ room, className }: { room: Room; className?: string }) {
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: (liveSource: SourceMode) => api<Room>(`/api/admin/rooms/${room.id}`, { method: "PATCH", json: { liveSource } }),
    onSuccess: (r) => {
      toast.success(r.liveSource === "auto" ? `${r.name}: automatic source` : `${r.name}: phones show the ${r.liveSource === "pc" ? "media PC" : "laptop"}`);
      void qc.invalidateQueries({ queryKey: ["rooms"] });
      void qc.invalidateQueries({ queryKey: ["room", room.id] });
    },
    onError: () => toast.error("Could not change the source"),
  });
  const selected = m.isPending && m.variables ? m.variables : room.liveSource;
  return (
    <div role="radiogroup" aria-label="Live source" className={cn("grid grid-cols-3 gap-1 rounded-lg bg-muted p-1", className)}>
      {OPTIONS.map((o) => {
        const active = selected === o.value;
        return (
          <Button
            key={o.value}
            role="radio"
            aria-checked={active}
            variant={active ? "default" : "ghost"}
            size="sm"
            className="h-9 w-full min-w-0 justify-center px-1.5"
            disabled={m.isPending}
            onClick={() => !active && m.mutate(o.value)}
          >
            <o.icon />
            <span className="truncate">{o.label}</span>
            {o.value !== "auto" && <Dot on={room.sources[o.value].online} />}
          </Button>
        );
      })}
    </div>
  );
}
