import { ChevronRightIcon, UsersIcon } from "lucide-react";
import { Link } from "react-router";
import { SourceSwitch } from "@/components/source-switch";
import { Dot, StatusBadge } from "@/components/status";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { Room } from "@/lib/api";
import { sourceLabel } from "@/lib/format";

export function roomStatus(r: Room): { tone: "live" | "warn" | "off"; label: string } {
  const playing = r.sources[r.effectiveSource].online;
  if (playing && r.liveSource !== "auto" && r.effectiveSource !== r.liveSource) return { tone: "warn", label: "Fallback" };
  if (playing) return { tone: "live", label: "Live" };
  return { tone: "off", label: "Offline" };
}

export function RoomCard({ room }: { room: Room }) {
  const st = roomStatus(room);
  return (
    <Card size="sm" className="gap-3 py-3">
      <CardHeader className="px-3">
        <CardTitle className="truncate text-sm">
          <Link to={`/admin/rooms/${room.id}`} className="hover:underline">
            {room.name}
          </Link>
        </CardTitle>
        <CardDescription className="flex items-center gap-1 text-xs">
          <UsersIcon className="size-3" /> {room.viewers} watching · {sourceLabel(room.effectiveSource).toLowerCase()}
          {room.liveSource === "auto" ? " (auto)" : ""}
        </CardDescription>
        <CardAction>
          <StatusBadge tone={st.tone}>{st.label}</StatusBadge>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-2 px-3">
        <SourceSwitch room={room} />
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span className="flex items-center gap-3">
            <span className="flex items-center gap-1.5">
              <Dot on={room.sources.laptop.online} /> Laptop
            </span>
            <span className="flex items-center gap-1.5">
              <Dot on={room.sources.pc.online} /> Media PC
            </span>
          </span>
          <Link to={`/admin/rooms/${room.id}`} className="flex min-h-11 items-center gap-0.5 font-medium text-foreground md:min-h-0">
            Details <ChevronRightIcon className="size-3.5" />
          </Link>
        </div>
      </CardContent>
    </Card>
  );
}
