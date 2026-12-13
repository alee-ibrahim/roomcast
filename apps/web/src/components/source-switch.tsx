import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LaptopIcon, MonitorIcon } from "lucide-react";
import { toast } from "sonner";
import { Dot } from "@/components/status";
import { Button } from "@/components/ui/button";
import { api, type Room, type Source } from "@/lib/api";
import { cn } from "@/lib/utils";

const OPTIONS: { value: Source; label: string; icon: typeof LaptopIcon }[] = [
  { value: "laptop", label: "Laptop", icon: LaptopIcon },
  { value: "pc", label: "Media PC", icon: MonitorIcon },
];

/** Segmented Laptop / Media PC switch: what every phone in the room shows. */
export function SourceSwitch({ room, className }: { room: Room; className?: string }) {
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: (liveSource: Source) => api<Room>(`/api/admin/rooms/${room.id}`, { method: "PATCH", json: { liveSource } }),
    onSuccess: (r) => {
      toast.success(`${r.name}: phones now show the ${r.liveSource === "pc" ? "media PC" : "laptop"}`);
      void qc.invalidateQueries({ queryKey: ["rooms"] });
      void qc.invalidateQueries({ queryKey: ["room", room.id] });
    },
    onError: () => toast.error("Could not switch the source"),
  });
  const selected = m.isPending && m.variables ? m.variables : room.liveSource;
  return (
    <div role="radiogroup" aria-label="Live source" className={cn("grid grid-cols-2 gap-1 rounded-lg bg-muted p-1", className)}>
      {OPTIONS.map((o) => {
        const active = selected === o.value;
        const online = room.sources[o.value].online;
        return (
          <Button
            key={o.value}
            role="radio"
            aria-checked={active}
            variant={active ? "default" : "ghost"}
            size="sm"
            className="h-9 w-full justify-center"
            disabled={m.isPending}
            onClick={() => !active && m.mutate(o.value)}
          >
            <o.icon />
            <span className="truncate">{o.label}</span>
            <Dot on={online} className={active ? "ring-1 ring-primary-foreground/60" : undefined} />
          </Button>
        );
      })}
    </div>
  );
}
